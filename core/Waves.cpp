#include "Model.h"
#include "Rows.h"
#include "Scheduler.h"

#include <algorithm>
#include <iterator>
#include <map>
#include <memory>
#include <nlohmann/json.hpp>
#include <optional>
#include <ranges>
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
        const bool first = actor.document->publication->itemsByAttempt.at(build)->first_publication == true;
        return entryOrigin(state, {actor.event_id, actor.parents}, build, first);
    }

    Origins entryOrigin(const State& state, const Origins& actor, Id build, bool first) {
        Origins result{actor.event, {}};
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
    const WaveChange* WaveRoots::change(Id event, Id atAttempt) const {
        const auto& rows = state.rows<WaveChange>();
        auto it = std::make_reverse_iterator(rows.upper_bound({event, ~Id{}}));
        while (it != rows.rend() && it->second.event_id == event && it->second.next_attempt > atAttempt) {
            ++it;
        }

        return it != rows.rend() && it->second.event_id == event ? &it->second : nullptr;
    }

    const std::set<Id>& WaveRoots::roots(Id id) const {
        auto [it, fresh] = attempts.try_emplace(id);
        if (fresh) {
            const auto& a = state.rows<Attempt>().at(id);
            auto& assigned = it->second;
            if (const auto* publication = a.document->publication; publication && !publication->plan.empty()) {
                for (const auto* entry : publication->plan) {
                    assigned.merge(cause(publicationOrigin(state, id, entry->id), entry->document->request->item_id));
                }
            } else {
                assigned = cause({a.event_id, a.event_id ? std::set<Id>{} : a.parents});
            }
            std::erase_if(assigned, [&](Id root) {
                const auto* control = change(root, id);
                return control && control->dispatch != WaveDispatch::Active;
            });
        }

        return it->second;
    }

    WaveDispatch WaveRoots::policy(const Origins& origin, Id item) const {
        auto result = WaveDispatch::Active;
        if (!state.rows<WaveChange>().empty()) {
            const auto owners = cause(origin, item);
            if (!owners.empty()) {
                result = WaveDispatch::Canceled;
                for (Id id : owners) {
                    const auto* row = change(id);
                    result = std::min(result, row ? row->dispatch : WaveDispatch::Active);
                }
            }
        }

        return result;
    }

    bool WaveRoots::allows(const Stored<Attempt>& a) const {
        bool allowed = true;
        if (!state.rows<WaveChange>().empty()) {
            allowed = policy({{}, {a.id}}) == WaveDispatch::Active;
            if (allowed && a.document->publication) {
                allowed = std::ranges::all_of(a.document->publication->plan, [&](const auto* entry) {
                    return policy(publicationOrigin(state, a.id, entry->id)) == WaveDispatch::Active;
                });
            }
        }

        return allowed;
    }

    std::set<Id> WaveRoots::cause(const Origins& origin, Id item) const {
        std::set<Id> result;
        if (origin.event) {
            result.insert(*origin.event);
        }
        for (Id id : origin.parents) {
            const auto at = state.rows<Attempt>().find(id);
            const auto* pub = at == state.rows<Attempt>().end() ? nullptr : at->second.document->publication;
            const auto member = item && pub ? std::ranges::find_if(pub->plan,
                                                                   [&](const auto* b) {
                                                                       return b->document->request->item_id == item;
                                                                   })
                                            : Plan::const_iterator{};
            if (item && pub && member != pub->plan.end()) {
                result.merge(slot(id, (*member)->id));
            } else {
                const auto& owners = roots(id);
                result.insert(owners.begin(), owners.end());
            }
        }
        return result;
    }
    std::set<Id> WaveRoots::slot(Id publisher, Id build) const {
        auto owners = cause(publicationOrigin(state, publisher, build));
        const auto& assigned = roots(publisher);
        std::erase_if(owners, [&](Id id) {
            return !assigned.contains(id);
        });

        return owners;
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
                                ? this->slot(*first->attempt_id, output.artifact_attempt_id)
                                : attempts.at(output.artifact_attempt_id);
        return result;
    }
    Origins Changes::outstanding(const Item& item) const {
        auto origin = pending(item.id);
        const bool enrolled = item.state == ItemState::Enrolled && item.disposition != Disposition::Unsupported;
        const bool built = item.state == ItemState::Built;
        if (!(enrolled || built || item.state == ItemState::Processing)) {
            origin.event.reset();
        }
        if (!((enrolled && !item.pending_event_id) || built || item.state == ItemState::Published)) {
            origin.parents.clear();
        }

        return origin;
    }

    void Changes::finality(Time at, bool loading) {
        const auto touch = [&](Id id) -> Work& {
            const auto prior = base.rows<WaveEvent>().find(id);

            return work.try_emplace(id, prior == base.rows<WaveEvent>().end() ? Work{} : prior->second.work).first->second;
        };
        auto visit = [&]<class R>(const Edits<R>& edits, auto account) {
            if (loading) {
                for (const auto& [id, row] : base.rows<R>()) {
                    account(row, 1);
                }
            } else {
                for (const auto& [id, edit] : edits) {
                    if (const auto old = base.rows<R>().find(id); old != base.rows<R>().end()) {
                        account(old->second, -1);
                    }
                    account(*edit.row, 1);
                }
            }
        };

        for (const auto& [id, edit] : delta<WaveEvent>()) {
            touch(id);
        }
        for (const auto& [key, edit] : delta<WaveChange>()) {
            touch(key.first);
        }
        visit(delta<Attempt>(), [&](const Attempt& a, int sign) {
            const bool scan = a.final_pass && (*a.final_pass > base.pass() || !base.get<Pass>(*a.final_pass).scanned);
            if (!a.settled || scan) {
                for (Id root : waves.roots(a.id)) {
                    touch(root).executing += sign;
                    if (scan && sign > 0 && (loading || !base.rows<Attempt>().contains(a.id) || !base.get<Attempt>(a.id).final_pass)) {
                        scans.emplace_back(*a.final_pass, root);
                    }
                }
            }
        });
        if (!delta<Pass>().empty()) {
            for (auto [pass, root] : base.finalScans) {
                if (const auto* row = find<Pass>(pass); row && row->scanned) {
                    --touch(root).executing;
                }
            }
        }

        const Changes committed(base);
        auto items = delta<Item>() | std::views::keys;
        std::set<Id> changed(items.begin(), items.end());
        for (const auto& [key, edit] : delta<PendingParent>()) {
            changed.insert(key.first);
        }
        const auto accountItem = [&](const Changes& view, const Item& item, int sign) {
            for (Id root : waves.cause(view.outstanding(item), item.id)) {
                touch(root).pending += sign;
            }
        };
        if (loading) {
            for (const auto& node : base.nodes) {
                accountItem(*this, node->item, 1);
            }
        }
        for (Id id : changed) {
            if (const auto* old = committed.find<Item>(id)) {
                accountItem(committed, *old, -1);
            }
            accountItem(*this, get<Item>(id), 1);
        }
        visit(delta<Publication>(), [&](const Publication& p, int sign) {
            if (p.pending_event_id) {
                touch(*p.pending_event_id).pending += sign;
            }
        });
        visit(delta<Restore>(), [&](const Restore& r, int sign) {
            if (r.status == RestoreStatus::Waiting || r.status == RestoreStatus::Active) {
                const auto doc = base.rows<Document>().find(r.document_id);
                const auto* event = doc == base.rows<Document>().end() ? find<WaveEvent>(*actor.event) : doc->second.restoreEvent;
                if (event) {
                    touch(event->id).executing += sign;
                }
            }
        });

        if (!loading) {
            for (const auto& [id, total] : work) {
                auto event = get<WaveEvent>(id);
                const auto prior = base.rows<WaveEvent>().find(id);
                const auto* old = waves.change(id);
                const auto* change = find<WaveChange>({id, old ? old->sequence + 1 : 1});
                if (!event.settled_at && !total.running(change ? change : old) &&
                    (prior == base.rows<WaveEvent>().end() || prior->second.work.running(old))) {
                    event.settled_at = at;
                    put(event);
                }
            }
        }
    }

    Waves::Waves(const State& state)
        : WaveRoots(state) {
        const Changes committed(state);
        for (const auto& [id, event] : state.rows<WaveEvent>()) {
            const auto* control = change(id);
            events[id].running = event.work.running(control);
            events[id].last = control ? std::optional{std::max(event.at.value_or(control->changed_at), control->changed_at)} : event.at;
            const auto* document = event.repeated_attempt_id   ? state.rows<Attempt>().at(*event.repeated_attempt_id).document
                                   : event.restore_document_id ? &state.rows<Document>().at(*event.restore_document_id)
                                                               : nullptr;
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
            const auto& roots = this->roots(id);
            const auto* request = a.document->request;
            if (request) {
                tries[id] = ++counts[request->item_id];
            }
            for (Id root : roots) {
                auto& wave = events.at(root);
                wave.attempts.insert(id);
                wave.last = std::max(wave.last.value_or(a.dispatched_at), a.completed_at.value_or(a.dispatched_at));
                if (a.final_pass) {
                    passes[*a.final_pass].insert(root);
                }
                if (request) {
                    wave.items.insert(request->item_id);
                }
            }
        }
        for (const auto& [id, row] : state.rows<ItemStateChange>()) {
            auto& roots = itemStates[id];
            roots = cause(Origins{row.event_id, committed.parents<StateParent>(id)}, row.item_id);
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
                                                     ? slot(*row.attempt_id, output.artifact_attempt_id)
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
            auto origin = committed.outstanding(item);
            for (Id root : cause(origin, item.id)) {
                const auto* control = change(root);
                if (control && control->dispatch == WaveDispatch::Paused && (enrolled || built) &&
                    policy(origin, item.id) != WaveDispatch::Active) {
                    ++events.at(root).held;
                }
                events.at(root).items.insert(item.id);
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
            if (const auto* control = change(id)) {
                row["dispatch"] = label(control->dispatch);
                row["changed_by"] = control->changed_by;
                row["changed_at"] = control->changed_at;
                row["sequence"] = control->sequence;
                row["held"] = wave.held;
            }
            if (wave.running) {
                row["state_changes"] = wave.stateChanges;
            }
            row["settled_at"] = event.settled_at ? Json(*event.settled_at) : Json(nullptr);
            row["requested_action"] = event.requested_action ? Json(label(*event.requested_action)) : Json(nullptr);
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
                row["restore_id"] = restored->id;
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
            if (const auto* publication = a.document->publication) {
                summary["publication_id"] = publication->id;
                summary["dispatched_at"] = a.dispatched_at;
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
