#include "Scheduler.h"

#include <charconv>
#include <deque>

namespace coreci {
    Json namedTimings(const State& state, Id attempt) {
        Json timings = Json::object();
        const auto& times = state.rows<Timing>();
        for (auto it = times.lower_bound({attempt, {}}); it != times.end() && it->first.first == attempt; ++it) {
            timings[it->second.name] = it->second.seconds;
        }
        return timings;
    }
    namespace {
        template <class T>
        Json nullable(const std::optional<T>& value) {
            return value ? Json(*value) : Json(nullptr);
        }
        Text releaseKey(const State& state, const Release& release) {
            return state.get<Package>(release.package_id).name + "/" + release.version;
        }
        Text buildKey(const State& state, const Node& node) {
            return releaseKey(state, state.get<Release>(node.item.release_id)) + "/" + state.get<Target>(node.item.target_id).name;
        }
        Json attemptFacts(const State& state, const Options& options, const Attempt& a) {
            Json row{{"id", a.id},
                     {"number", a.number},
                     {"dispatched_at", a.dispatched_at},
                     {"claimed_at", nullable(a.claimed_at)},
                     {"completed_at", nullable(a.completed_at)},
                     {"outcome", a.outcome ? label(*a.outcome) : label(a.run_state)},
                     {"reason", a.reason},
                     {"run",
                      a.run_id ? Json("https://github.com/" + options.workflowRepository + "/actions/runs/" + std::to_string(*a.run_id))
                               : Json(nullptr)}};
            auto timings = namedTimings(state, a.id);
            if (!timings.empty()) {
                row["timings"] = std::move(timings);
            }
            for (auto action : {Action::Retry, Action::Acknowledge}) {
                const auto at = state.rows<AttemptAction>().find({a.id, action});
                if (at != state.rows<AttemptAction>().end()) {
                    row[label(action)] = {{"acted_at", nullable(at->second.acted_at)}, {"acted_by", nullable(at->second.acted_by)}};
                }
            }
            return row;
        }
        std::set<const Node*> producers(const Changes& facts, const Node& node) {
            std::set<const Node*> result;
            for (const auto binding : pendingProducers(facts, node)) {
                result.insert(binding.producer);
            }
            for (const auto* request : node.requests) {
                for (auto binding : request->bound) {
                    if (std::ranges::find(node.dependencies, binding.producer) != node.dependencies.end()) {
                        result.insert(binding.producer);
                    }
                }
            }
            return result;
        }
        Json transition(const State& state, const ItemStateChange& change) {
            return {{"id", change.id},
                    {"at", change.at},
                    {"state", change.state},
                    {"disposition", change.disposition},
                    {"reason", change.reason},
                    {"attempt", nullable(change.attempt_id)},
                    {"blocker", change.blocker_id ? Json(buildKey(state, *state.byId.at(*change.blocker_id))) : Json(nullptr)}};
        }
        Json writerTransition(const State& state, const WriterStateChange& change) {
            const auto& doc = state.rows<Document>().at(change.document_id);
            return {{"id", change.id},
                    {"at", change.at},
                    {"kind", label(doc.kind)},
                    {"number", doc.publication ? doc.publication->id : doc.restore->id},
                    {"state", change.state},
                    {"reason", change.reason}};
        }
        Json buildFacts(const Changes& facts, const Options& options, const Node& node) {
            const auto& state = facts.base;
            const auto& item = node.item;
            const auto& target = state.get<Target>(item.target_id);
            const auto& release = state.get<Release>(item.release_id);
            Json row{{"id", buildKey(state, node)},
                     {"release", releaseKey(state, release)},
                     {"target", target.name},
                     {"distribution", target.name},
                     {"architecture", target.name},
                     {"enrolled_at", nullable(item.enrolled_at)},
                     {"state",
                      node.waiting                            ? "waiting"
                      : item.disposition == Disposition::None ? label(item.state)
                                                              : label(item.disposition)},
                     {"reason", item.reason},
                     {"revision", item.selected_revision},
                     {"published_at", nullptr},
                     {"attempts", Json::array()},
                     {"outputs", Json::array()},
                     {"pending", Json::array()}};
            if (target.environment) {
                const auto& env = *target.environment;
                row["distribution"] = env.value("distribution_label", env.value("distribution", target.name));
                row["architecture"] = env.value("arch", target.name);
            }
            for (const auto binding : pendingProducers(facts, node)) {
                row["pending"].push_back(
                    {{"producer", buildKey(state, *binding.producer)},
                     {"revision", binding.output ? binding.output->request->revision : binding.producer->item.selected_revision},
                     {"output", binding.output ? Json(binding.output->id) : Json(nullptr)}});
            }
            for (const auto* request : node.requests) {
                Json bindings = Json::array();
                for (const auto binding : request->bound) {
                    bindings.push_back({{"producer", buildKey(state, *binding.producer)},
                                        {"output", binding.output->id},
                                        {"direct", std::ranges::find(node.dependencies, binding.producer) != node.dependencies.end()}});
                }
                for (const auto* attempt : request->document->attempts) {
                    auto detail = attemptFacts(state, options, *attempt);
                    detail["revision"] = request->revision;
                    detail["bound"] = bindings;
                    row["attempts"].push_back(std::move(detail));
                }
                if (const auto* output = request->output) {
                    Json intervals = Json::array();
                    for (auto* change : output->availability) {
                        intervals.push_back({{"id", change->id},
                                             {"at", change->at},
                                             {"available", change->available},
                                             {"publication", nullable(change->publication_id)},
                                             {"restore", nullable(change->restore_id)}});
                    }
                    row["outputs"].push_back({{"id", output->id},
                                              {"revision", request->revision},
                                              {"published_at", output->published_at},
                                              {"effective", output->effective},
                                              {"changes", std::move(intervals)}});
                    if (item.selected_revision == request->revision) {
                        row["published_at"] = output->published_at;
                    }
                }
            }
            return row;
        }
        Json writerFacts(const State& state, const Options& options, const Stored<Attempt>& a) {
            auto row = attemptFacts(state, options, a);
            const auto& publication = *a.document->publication;
            row["number"] = publication.id;
            row["commit"] = nullable(publication.resulting_commit);
            row["attempt"] = a.number;
            row["settled_at"] = nullable(publication.settled_at);
            row["plan"] = Json::array();
            std::uint32_t position = 0;
            for (auto* build : publication.plan) {
                const auto& plan = state.get<PlanItem>({publication.id, position++});
                row["plan"].push_back({{"item", buildKey(state, *build->document->request->node)},
                                       {"attempt", build->id},
                                       {"result", plan.result ? Json(label(*plan.result)) : Json(nullptr)},
                                       {"failure", nullable(plan.failure)},
                                       {"reason", nullable(plan.reason)}});
            }
            return row;
        }
        Json occupancy(const State& state, const Stored<Attempt>& a) {
            Json row{{"id", a.id}, {"start", a.dispatched_at}, {"end", nullable(a.completed_at)}, {"kind", label(a.document->kind)}};
            if (a.document->request) {
                row["item"] = buildKey(state, *a.document->request->node);
            }
            return row;
        }
        bool recent(const Node& n, Time since, bool active) {
            bool include = active && n.item.state != ItemState::Published && n.item.disposition != Disposition::Unsupported;
            for (auto* request : n.requests) {
                include |= request->output && request->output->published_at >= since;
                if (!active) {
                    for (auto* a : request->document->attempts) {
                        include |= a->completed_at.value_or(a->dispatched_at) >= since;
                    }
                }
            }
            return include || (!active && n.item.enrolled_at && *n.item.enrolled_at >= since);
        }
    } // namespace

    Json timelineRelease(const State& state, const Release& release) {
        const auto& pkg = state.get<Package>(release.package_id);
        return {{"id", releaseKey(state, release)},
                {"repository", state.get<Repository>(pkg.repository_id).name},
                {"commit", release.source_commit},
                {"admitted_at", nullable(release.admitted_at)},
                {"admitted_by", nullable(release.admitted_by)}};
    }
    Json timelinePage(const State& state, const Options& options, const Text& scope, const Text& window, Time now) {
        const bool active = window.empty() || window == "active";
        Time since = active ? now - retentionWindow : std::numeric_limits<Time>::min();
        if (!active && window != "all") {
            const auto parsed = std::from_chars(window.data(), window.data() + window.size(), since);
            if (parsed.ec != std::errc{} || parsed.ptr != window.data() + window.size()) {
                throw std::invalid_argument("invalid Timeline window");
            }
        }
        Changes facts(state);
        const bool windowed = scope == "overview" || scope == "publication" || scope.starts_with("repository/");
        std::set<Id> releases, seen;
        std::deque<const Node*> queue;
        for (const auto& [id, r] : state.rows<Release>()) {
            const auto& package = state.get<Package>(r.package_id);
            const auto& repo = state.rows<Repository>().at(package.repository_id);
            const bool latest = active && facts.highestRelease(package.id) == Version::parse(r.version);
            if ((scope == "overview" || scope == "publication" || scope == "repository/" + repo.name) &&
                (latest || window == "all" || (!active && r.admitted_at && *r.admitted_at >= since))) {
                releases.insert(id);
            } else if (scope == "release/" + releaseKey(state, r)) {
                releases.insert(id);
            }
        }
        for (const auto& node : state.nodes) {
            const auto& repo = state.get<Repository>(node->package.repository_id);
            if (windowed && (scope == "overview" || scope == "publication" || scope == "repository/" + repo.name) &&
                recent(*node, since, active)) {
                releases.insert(node->item.release_id);
            }
        }
        for (const auto& node : state.nodes) {
            if (releases.contains(node->item.release_id) || scope == "build/" + buildKey(state, *node)) {
                queue.push_back(node.get());
                seen.insert(node->item.id);
            }
        }
        Json result{{"releases", Json::array()},
                    {"builds", Json::array()},
                    {"links", Json::array()},
                    {"publications", Json::array()},
                    {"other", Json::array()},
                    {"slots", options.slots},
                    {"generated_at", now}};
        std::map<Id, std::set<const Node*>> parents;
        Time first = now, last = std::numeric_limits<Time>::min();
        while (!queue.empty()) {
            const Node& n = *queue.front();
            queue.pop_front();
            releases.insert(n.item.release_id);
            if (n.item.enrolled_at) {
                first = std::min(first, *n.item.enrolled_at);
            }
            const auto& release = state.get<Release>(n.item.release_id);
            if (release.admitted_at) {
                first = std::min(first, *release.admitted_at);
            }
            for (auto* request : n.requests) {
                for (auto* a : request->document->attempts) {
                    first = std::min(first, a->dispatched_at);
                    last = std::max(last, a->completed_at.value_or(now));
                }
                if (auto* out = request->output) {
                    last = std::max(last, out->published_at);
                    for (auto* transition : out->availability) {
                        last = std::max(last, transition->at);
                    }
                }
                for (auto* a : request->document->attempts) {
                    for (auto action : {Action::Retry, Action::Acknowledge}) {
                        const auto found = state.rows<AttemptAction>().find({a->id, action});
                        if (found != state.rows<AttemptAction>().end() && found->second.acted_at) {
                            last = std::max(last, *found->second.acted_at);
                        }
                    }
                }
            }
            if (n.item.state != ItemState::Published && n.item.state != ItemState::Failed) {
                last = now;
            }
            auto build = buildFacts(facts, options, n);
            build["changes"] = Json::array();
            for (const auto* change : n.history) {
                build["changes"].push_back(transition(state, *change));
                first = std::min(first, change->at);
                last = std::max(last, change->at);
            }
            result["builds"].push_back(std::move(build));
            for (auto* child : n.dependents) {
                auto [entry, added] = parents.try_emplace(child->item.id);
                if (added) {
                    entry->second = producers(facts, *child);
                }
                if (entry->second.contains(&n)) {
                    result["links"].push_back({{"producer", buildKey(state, n)}, {"consumer", buildKey(state, *child)}});
                    if (seen.insert(child->item.id).second) {
                        queue.push_back(child);
                    }
                }
            }
        }
        for (Id id : releases) {
            result["releases"].push_back(timelineRelease(state, state.get<Release>(id)));
        }
        for (const auto& [id, a] : state.rows<Attempt>()) {
            if (a.dispatched_at <= last && a.completed_at.value_or(now) >= first) {
                if (a.document->publication) {
                    result["publications"].push_back(writerFacts(state, options, a));
                } else if (!a.document->request || !seen.contains(a.document->request->item_id)) {
                    result["other"].push_back(occupancy(state, a));
                }
            }
        }
        auto& history = result["writer_changes"] = Json::array();
        for (const auto& [id, change] : state.rows<WriterStateChange>()) {
            if ((change.at >= first && change.at <= last) || ((scope == "overview" || scope == "publication") && change.at >= since)) {
                history.push_back(writerTransition(state, change));
            }
        }
        return result;
    }

    bool dashboardAttemptChanged(uint64_t columns) {
        static const auto visible = [] {
            uint64_t mask{};
            Attempt::bind([&](unsigned i, std::string_view column, auto) {
                if (column == "number" || column == "settled" || column == "outcome" || column == "reason" ||
                    column == "claimed_at" || column == "completed_at" || column == "run_id" || column == "run_state") {
                    mask |= uint64_t{1} << i;
                }
            });
            return mask;
        }();
        return (columns & visible) != 0;
    }
    void timelinePatch(Json& patch, const State& state, const Changes& changes, const Options& options) {
        Changes facts(state);
        std::set<Id> builds, writers;
        for (const auto id : changes.delta<WriterStateChange>() | std::views::keys) {
            patch["timeline_order"].push_back(id);
            patch["timeline_writer_changes"][std::to_string(id)] = writerTransition(state, state.get<WriterStateChange>(id));
        }
        for (const auto id : changes.delta<ItemStateChange>() | std::views::keys) {
            const auto& change = state.get<ItemStateChange>(id);
            patch["timeline_order"].push_back(id);
            patch["timeline_changes"][buildKey(state, *state.byId.at(change.item_id))][std::to_string(id)] = transition(state, change);
        }
        for (const auto& [id, edit] : changes.delta<Item>()) {
            builds.insert(id);
        }
        for (const auto& [id, wait] : changes.waits) {
            builds.insert(id);
        }
        for (const auto& [link, added] : changes.links) {
            builds.insert(link.first);
        }
        for (const auto& [id, edit] : changes.delta<AvailabilityChange>()) {
            builds.insert(state.rows<Output>().at(edit.row->output_id).request->item_id);
        }
        for (const auto& [key, edit] : changes.delta<AttemptAction>()) {
            const auto& a = state.rows<Attempt>().at(key.first);
            if (a.document->request) {
                builds.insert(a.document->request->item_id);
            } else if (a.document->publication) {
                writers.insert(a.id);
            }
        }
        for (const auto& [id, edit] : changes.delta<Attempt>()) {
            const auto& a = state.rows<Attempt>().at(id);
            if (dashboardAttemptChanged(edit.columns)) {
                if (a.document->request) {
                    const auto& node = *a.document->request->node;
                    builds.insert(node.item.id);
                    if (a.settled && a.outcome == Outcome::Built && a.claimed_at && a.completed_at) {
                        const auto& target = state.get<Target>(node.item.target_id);
                        patch["last_build_seconds"][node.package.name + "/" + target.name] =
                            state.lastBuildDuration.at({node.package.id, target.id}).second;
                    }
                }
                if (a.document->publication) {
                    writers.insert(id);
                } else if (!a.document->request) {
                    patch["timeline_slots"][std::to_string(id)] = occupancy(state, a);
                }
            }
        }
        for (Id id : builds) {
            auto* n = state.byId.at(id);
            auto history = buildFacts(facts, options, *n);
            history["parents"] = Json::array();
            for (const auto* parent : producers(facts, *n)) {
                history["parents"].push_back(buildKey(state, *parent));
            }
            patch["items"][std::to_string(id)]["timeline"] = std::move(history);
        }
        for (Id id : writers) {
            patch["timeline_publications"][std::to_string(id)] = writerFacts(state, options, state.rows<Attempt>().at(id));
        }
    }
} // namespace coreci
