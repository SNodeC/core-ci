#include "Scheduler.h"

namespace coreci {
    Json namedTimings(const State& state, Id attempt) {
        Json timings = Json::object();
        const auto& times = state.rows<Timing>();
        for (auto it = times.lower_bound({attempt, {}}); it != times.end() && it->first.first == attempt; ++it) {
            timings[it->second.name] = it->second.seconds;
        }
        return timings;
    }
    Json Waves::publicationCause(Id actor, Id build) const {
        const auto& fact = state.get<Attempt>(actor).cause;
        Json result = fact.value_or(Json());
        if (fact && fact->contains("publication")) {
            result = fact->at("publication").value(std::to_string(build), Json());
        } else if (fact && fact->contains("attempt") && state.rows<Attempt>().at(fact->at("attempt")).document->publication) {
            result = publicationCause(fact->at("attempt"), build);
        }
        return result;
    }
    Json Waves::outputCause(Id id) const {
        const auto& output = state.rows<Output>().at(id);
        Json result{{"attempt", output.artifact_attempt_id}};
        if (!output.availability.empty()) {
            const auto* first = output.availability.front();
            if (first->attempt_id) {
                result = publicationCause(*first->attempt_id, output.artifact_attempt_id);
            }
        }
        return result;
    }
    std::vector<Id> Waves::predecessors(const Json& fact) const {
        std::set<Id> found;
        if (!fact.is_null()) {
            if (fact.is_array()) {
                for (const auto& entry : fact) {
                    const auto nested = predecessors(entry);
                    found.insert(nested.begin(), nested.end());
                }
            } else {
                if (fact.contains("publication")) {
                    for (const auto& entry : fact.at("publication")) {
                        const auto nested = predecessors(entry);
                        found.insert(nested.begin(), nested.end());
                    }
                }
                if (fact.contains("publication_attempt")) {
                    found.insert(fact.at("publication_attempt").get<Id>());
                }
                if (fact.contains("outputs")) {
                    for (Id output : fact.at("outputs")) {
                        const auto& source = state.rows<Output>().at(output);
                        const auto* change = source.availability.empty() ? nullptr : source.availability.front();
                        found.insert(change && change->attempt_id ? *change->attempt_id : source.artifact_attempt_id);
                    }
                }
                if (fact.contains("attempt")) {
                    found.insert(fact.at("attempt").get<Id>());
                }
            }
        }
        return {found.begin(), found.end()};
    }
    std::set<Id> Waves::cause(const Json& fact) const {
        std::set<Id> result;
        if (!fact.is_null()) {
            const auto merge = [&](const Json& entry) {
                const auto roots = cause(entry);
                result.insert(roots.begin(), roots.end());
            };
            if (fact.is_array()) {
                for (const auto& entry : fact) {
                    merge(entry);
                }
            } else {
                if (fact.contains("event")) {
                    result.insert(fact.at("event").get<Id>());
                }
                if (fact.contains("events")) {
                    for (Id id : fact.at("events")) {
                        result.insert(id);
                    }
                }
                if (fact.contains("attempt")) {
                    merge(state.get<Attempt>(fact.at("attempt").get<Id>()).cause.value_or(Json()));
                }
                if (fact.contains("outputs")) {
                    for (Id id : fact.at("outputs")) {
                        merge(outputCause(id));
                    }
                }
                if (fact.contains("publication")) {
                    for (const auto& entry : fact.at("publication")) {
                        merge(entry);
                    }
                }
                if (fact.contains("publication_attempt")) {
                    merge(publicationCause(fact.at("publication_attempt"), fact.at("build_attempt")));
                }
            }
        }
        return result;
    }
    Waves::Waves(const State& state)
        : state(state) {
        for (const auto& [id, event] : state.rows<WaveEvent>()) {
            events[id].last = event.at;
            if (event.repeated_attempt_id) {
                const auto& document = *state.rows<Attempt>().at(*event.repeated_attempt_id).document;
                if (document.request) {
                    events[id].items.insert(document.request->item_id);
                } else if (document.publication) {
                    for (const auto* build : document.publication->plan) {
                        events[id].items.insert(build->document->request->item_id);
                    }
                }
            }
        }
        std::map<Id, unsigned> counts;
        for (const auto& [id, a] : state.rows<Attempt>()) {
            auto& roots = attempts[id];
            roots = cause(a.cause);
            parents[id] = predecessors(a.cause.value_or(Json()));
            const auto* request = a.document->request;
            if (request) {
                tries[id] = ++counts[request->item_id];
            }
            for (Id root : roots) {
                auto& wave = events.at(root);
                wave.attempts.insert(id);
                wave.last = std::max(wave.last.value_or(a.dispatched_at), a.completed_at.value_or(a.dispatched_at));
                wave.running |= !a.settled;
                if (a.final_pass) {
                    passes[*a.final_pass].insert(root);
                    wave.running |= *a.final_pass > state.pass() || !state.get<Pass>(*a.final_pass).scanned;
                }
                if (request) {
                    wave.items.insert(request->item_id);
                }
            }
        }
        for (const auto& [id, row] : state.rows<ItemStateChange>()) {
            auto& roots = itemStates[id];
            roots = !row.cause && row.attempt_id ? attempts.at(*row.attempt_id) : cause(row.cause);
            for (Id root : roots) {
                auto& wave = events.at(root);
                wave.items.insert(row.item_id);
                wave.stateChanges.insert(id);
                wave.last = std::max(wave.last.value_or(row.at), row.at);
            }
        }
        for (const auto& [id, row] : state.rows<AvailabilityChange>()) {
            const auto& output = state.get<Output>(row.output_id);
            const auto roots = row.attempt_id ? cause(row.available ? publicationCause(*row.attempt_id, output.artifact_attempt_id)
                                                                    : state.get<Attempt>(*row.attempt_id).cause.value_or(Json()))
                                              : cause(outputCause(output.id));
            for (Id root : roots) {
                events.at(root).last = std::max(events.at(root).last.value_or(row.at), row.at);
            }
        }
        for (const auto& node : state.nodes) {
            const auto& item = node->item;
            Json pending = Json::array();
            const bool enrolled = item.state == ItemState::Enrolled && item.disposition != Disposition::Unsupported;
            const bool built = item.state == ItemState::Built && item.disposition != Disposition::PublicationFailed;
            if (item.pending_event_id && (enrolled || built || item.state == ItemState::Processing)) {
                pending.push_back(Json{{"event", *item.pending_event_id}});
            }
            if (item.pending_cause && ((enrolled && !item.pending_event_id) || built || item.state == ItemState::Published)) {
                pending.push_back(*item.pending_cause);
            }
            for (Id root : cause(pending)) {
                events.at(root).running = true;
                events.at(root).items.insert(item.id);
            }
        }
        for (const auto& [id, p] : state.rows<Publication>()) {
            if (p.pending_event_id) {
                events.at(*p.pending_event_id).running = true;
            }
        }
    }
    Json Waves::directory(const State& state) const {
        Json result{
            {"waves", Json::object()}, {"tries", Json::array()}, {"publication_ids", Json::array()}, {"output_waves", Json::object()}};
        for (const auto& [id, wave] : events) {
            const auto& event = state.get<WaveEvent>(id);
            std::set<Id> repositories;
            const auto repository = [&](Id release) {
                return state.get<Package>(state.get<Release>(release).package_id).repository_id;
            };
            for (Id item : wave.items) {
                repositories.insert(repository(state.get<Item>(item).release_id));
            }
            if (event.release_id) {
                repositories.insert(repository(*event.release_id));
            }
            for (const auto& [key, registration] : state.rows<WaveRegistration>()) {
                if (registration.event_id == id) {
                    repositories.insert(registration.repository_id);
                }
            }
            Json row{{"id", id},
                     {"kind", label(event.kind)},
                     {"running", wave.running},
                     {"last", wave.last ? Json(*wave.last) : Json(nullptr)},
                     {"items", wave.items},
                     {"repositories", repositories},
                     {"attempts", wave.attempts}};
            if (wave.running) {
                row["state_changes"] = wave.stateChanges;
            }
            row["at"] = event.at ? Json(*event.at) : Json(nullptr);
            row["release_id"] = event.release_id ? Json(*event.release_id) : Json(nullptr);
            row["started_by"] = event.started_by ? Json(*event.started_by) : Json(nullptr);
            row["repeated_attempt_id"] = event.repeated_attempt_id ? Json(*event.repeated_attempt_id) : Json(nullptr);
            row["catalog_commit"] = event.catalog_commit ? Json(*event.catalog_commit) : Json(nullptr);
            const auto* publication =
                event.publication_document_id ? state.rows<Document>().at(*event.publication_document_id).publication : nullptr;
            row["publication_id"] = publication ? Json(publication->id) : Json(nullptr);
            result["waves"][std::to_string(id)] = std::move(row);
        }
        for (const auto& [id, a] : state.rows<Attempt>()) {
            const auto number = a.document->request ? tries.at(id) : a.number;
            const auto found = parents.find(id);
            result["tries"].push_back({{"id", id},
                                       {"item_id", a.document->request ? Json(a.document->request->item_id) : Json(nullptr)},
                                       {"number", number},
                                       {"document_id", a.document_id},
                                       {"kind", label(a.document->kind)},
                                       {"waves", attempts.at(id)},
                                       {"event_id", a.cause && a.cause->contains("event") ? a.cause->at("event") : Json(nullptr)},
                                       {"parents", found == parents.end() ? std::vector<Id>{} : found->second}});
        }
        result["retained_points"] = Json::array();
        for (const auto* point : state.retained) {
            result["retained_points"].push_back(point->id);
        }
        for (const auto& [id, output] : state.rows<Output>()) {
            result["output_waves"][std::to_string(id)] = cause(outputCause(id));
        }
        for (const auto& [id, p] : state.rows<Publication>()) {
            result["publication_ids"].push_back(id);
        }
        return result;
    }
} // namespace coreci
