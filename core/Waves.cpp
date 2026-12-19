#include "Model.h"
#include "Rows.h"
#include "Scheduler.h"

#include <algorithm>
#include <map>
#include <memory>
#include <nlohmann/json.hpp>
#include <optional>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace coreci {
    Json namedTimings(const State& state, Id attempt) {
        Json timings = Json::object();
        const auto& times = state.rows<Timing>();
        for (auto it = times.lower_bound({attempt, {}}); it != times.end() && it->first.first == attempt; ++it) {
            timings[it->second.name] = it->second.seconds;
        }
        return timings;
    }
    Origins publicationOrigin(const State& state, Id publisher, Id build) {
        const auto& actor = state.rows<Attempt>().at(publisher);
        Origins result{actor.event_id, {}};
        const bool first = actor.document->publication->itemsByAttempt.at(build)->first_publication == true;
        if (first) {
            result.parents.insert(build);
        }
        if (!result.event) {
            for (Id parent : actor.parents) {
                const auto& source = state.rows<Attempt>().at(parent);
                if (source.document->publication && source.document->publication->itemsByAttempt.contains(build)) {
                    const auto origin = publicationOrigin(state, parent, build);
                    if (origin.event) {
                        if (!result.event) {
                            result.event = origin.event;
                        } else if (result.event != origin.event) {
                            result.parents.insert(parent);
                        }
                    }
                    result.parents.insert(origin.parents.begin(), origin.parents.end());
                } else if (!source.document->publication && !first) {
                    result.parents.insert(parent);
                }
            }
        }
        return result;
    }
    std::set<Id> Waves::cause(const Origins& origin) const {
        std::set<Id> result;
        if (origin.event) {
            result.insert(*origin.event);
        }
        for (Id id : origin.parents) {
            const auto& roots = attempts.at(id);
            result.insert(roots.begin(), roots.end());
        }
        return result;
    }
    std::set<Id> Waves::outputCause(Id id) const {
        const auto& output = state.rows<Output>().at(id);
        const auto* first = output.availability.empty() ? nullptr : output.availability.front();
        const auto* publisher = first && first->available && first->publication_id && first->attempt_id
                                    ? state.rows<Attempt>().at(*first->attempt_id).document->publication
                                    : nullptr;
        const auto slot =
            publisher ? publisher->itemsByAttempt.find(output.artifact_attempt_id) : std::map<Id, const PlanItem*>::const_iterator{};
        const auto result = publisher && slot != publisher->itemsByAttempt.end() && slot->second->first_publication == true
                                ? cause(publicationOrigin(state, *first->attempt_id, output.artifact_attempt_id))
                                : attempts.at(output.artifact_attempt_id);
        return result;
    }
    Waves::Waves(const State& state)
        : state(state) {
        const Changes committed(state);
        for (const auto& [id, event] : state.rows<WaveEvent>()) {
            events[id].last = event.at;
            const auto* document = event.repeated_attempt_id   ? state.rows<Attempt>().at(*event.repeated_attempt_id).document
                                   : event.restore_document_id ? &state.rows<Document>().at(*event.restore_document_id)
                                                               : nullptr;
            if (document && document->restore &&
                (document->restore->status == RestoreStatus::Waiting || document->restore->status == RestoreStatus::Active)) {
                events[id].running = true;
            }
            if (document && document->request) {
                events[id].items.insert(document->request->item_id);
            } else if (document && document->publication) {
                for (const auto* build : document->publication->plan) {
                    events[id].items.insert(build->document->request->item_id);
                }
            }
        }
        std::map<Id, unsigned> counts;
        for (const auto& [id, a] : state.rows<Attempt>()) {
            auto& roots = attempts[id];
            roots = cause(Origins{a.event_id, a.event_id ? std::set<Id>{} : a.parents});
            if (a.document->publication) {
                const auto* publication = a.document->publication;
                const auto& slots = state.rows<PlanItem>();
                for (auto it = slots.lower_bound({publication->id, 0}); it != slots.end() && it->first.first == publication->id; ++it) {
                    if (it->second.first_publication == true) {
                        const auto& inherited = attempts.at(it->second.attempt_id);
                        roots.insert(inherited.begin(), inherited.end());
                    }
                }
            }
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
            roots = cause(Origins{row.event_id, committed.parents<StateParent>(id)});
            for (Id root : roots) {
                auto& wave = events.at(root);
                wave.items.insert(row.item_id);
                wave.stateChanges.insert(id);
                wave.last = std::max(wave.last.value_or(row.at), row.at);
            }
        }
        for (const auto& [id, row] : state.rows<AvailabilityChange>()) {
            const auto& output = state.get<Output>(row.output_id);
            const auto roots = row.attempt_id ? (row.available && state.rows<Attempt>().at(*row.attempt_id).document->publication
                                                     ? cause(publicationOrigin(state, *row.attempt_id, output.artifact_attempt_id))
                                                     : attempts.at(*row.attempt_id))
                                              : outputCause(output.id);
            for (Id root : roots) {
                events.at(root).last = std::max(events.at(root).last.value_or(row.at), row.at);
                events.at(root).items.insert(state.get<Request>(output.request_id).item_id);
            }
        }
        for (const auto& node : state.nodes) {
            const auto& item = node->item;
            const bool enrolled = item.state == ItemState::Enrolled && item.disposition != Disposition::Unsupported;
            const bool built = item.state == ItemState::Built;
            auto origin = committed.pending(item.id);
            if (!(enrolled || built || item.state == ItemState::Processing)) {
                origin.event.reset();
            }
            if (!((enrolled && !item.pending_event_id) || built || item.state == ItemState::Published)) {
                origin.parents.clear();
            }
            for (Id root : cause(origin)) {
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
            const auto* restored = event.restore_document_id ? state.rows<Document>().at(*event.restore_document_id).restore : nullptr;
            const auto* point = restored ? &state.get<Point>(restored->point_id) : nullptr;
            row["restored_to_publication_id"] = point && point->publication_id ? Json(*point->publication_id) : Json(nullptr);
            if (restored) {
                row["restore_status"] = label(restored->status);
            }
            row["restored_to_point"] = point ? Json(point->name) : Json(nullptr);
            result["waves"][std::to_string(id)] = std::move(row);
        }
        for (const auto& [id, a] : state.rows<Attempt>()) {
            const auto number = a.document->request ? tries.at(id) : a.number;
            Json publishers = Json::array();
            if (a.document->publication) {
                for (const auto* build : a.document->publication->plan) {
                    publishers.push_back(build->id);
                }
            }
            result["tries"].push_back({{"id", id},
                                       {"item_id", a.document->request ? Json(a.document->request->item_id) : Json(nullptr)},
                                       {"number", number},
                                       {"document_id", a.document_id},
                                       {"kind", label(a.document->kind)},
                                       {"waves", attempts.at(id)},
                                       {"event_id", a.event_id ? Json(*a.event_id) : Json(nullptr)},
                                       {"parents", a.parents},
                                       {"publishes", publishers}});
            auto& summary = result["tries"].back();
            if (a.outcome) {
                summary["outcome"] = label(*a.outcome);
            }
            if (const auto* publication = a.document->publication) {
                summary["publication_id"] = publication->id;
                summary["dispatched_at"] = a.dispatched_at;
                summary["publication_status"] = label(publication->status);
            }
        }
        if (state.lastWriter) {
            const auto& doc = *state.lastWriter->document;
            const auto id = doc.publication ? std::optional{doc.publication->id} : state.get<Point>(doc.restore->point_id).publication_id;
            result["current_publication"] = id ? Json(*id) : Json(nullptr);
        }
        result["retained_points"] = Json::array();
        for (const auto* point : state.retained) {
            result["retained_points"].push_back(point->id);
        }
        for (const auto& [id, output] : state.rows<Output>()) {
            result["output_waves"][std::to_string(id)] = outputCause(id);
        }
        for (const auto& [id, p] : state.rows<Publication>()) {
            result["publication_ids"].push_back(id);
        }
        return result;
    }
} // namespace coreci
