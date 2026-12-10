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
        Text releaseKey(const State& state, const Release& release) {
            return state.get<Package>(release.package_id).name + "/" + release.version;
        }
        Text buildKey(const State& state, const Node& node) {
            return releaseKey(state, state.get<Release>(node.item.release_id)) + "/" + state.get<Target>(node.item.target_id).name;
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

    TimelineWindow timelineWindow(const State& state, const Text& scope, const Text& window, Time now) {
        TimelineWindow result;
        result.all = window == "all" && scope == "overview";
        const bool active = window.empty() || window == "active";
        Time since = active ? now - retentionWindow : std::numeric_limits<Time>::min();
        if (!active && window != "all") {
            const auto parsed = std::from_chars(window.data(), window.data() + window.size(), since);
            if (parsed.ec != std::errc{} || parsed.ptr != window.data() + window.size()) {
                throw std::invalid_argument("invalid Timeline window");
            }
        }
        if (scope == "overview" || scope == "publication") {
            result.writerSince = since;
        }
        Changes facts(state);
        const bool windowed = scope == "overview" || scope == "publication" || scope.starts_with("repository/");
        result.windowedTrack = scope == "overview" || scope.starts_with("repository/");
        auto& releases = result.releases;
        auto& seen = result.items;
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
        std::map<Id, std::set<Id>> children;
        for (const auto& [id, selection] : state.rows<Selection>()) {
            if (selection.producer_id) {
                children[*selection.producer_id].insert(selection.item_id);
            }
        }
        for (const auto& [id, request] : state.rows<Request>()) {
            for (const auto& binding : request.bound) {
                if (std::ranges::find(request.node->dependencies, binding.producer) != request.node->dependencies.end()) {
                    children[binding.producer->item.id].insert(request.item_id);
                }
            }
        }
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
            for (const auto* change : n.history) {
                first = std::min(first, change->at);
                last = std::max(last, change->at);
                const auto ack = state.rows<StateAcknowledgement>().find(change->id);
                if (ack != state.rows<StateAcknowledgement>().end() && ack->second.acknowledged_at) {
                    last = std::max(last, *ack->second.acknowledged_at);
                }
            }
            for (auto child : children[n.item.id]) {
                if (seen.insert(child).second) {
                    queue.push_back(state.byId.at(child));
                }
            }
        }
        std::vector<Id> inspect(seen.begin(), seen.end());
        while (!inspect.empty() && !result.all) {
            const auto* node = state.byId.at(inspect.back());
            inspect.pop_back();
            for (const auto* fact : node->history) {
                if (fact->disposition == "blocked" && fact->blocker_id && !seen.contains(*fact->blocker_id) &&
                    result.blockerHistory.insert(*fact->blocker_id).second) {
                    inspect.push_back(*fact->blocker_id);
                }
            }
        }
        result.first = first;
        result.last = last;
        for (const auto& [id, a] : state.rows<Attempt>()) {
            if ((a.document->request && seen.contains(a.document->request->item_id)) ||
                (a.dispatched_at <= last && a.completed_at.value_or(now) >= first)) {
                result.attempts.insert(id);
                if (a.document->publication) {
                    for (auto* build : a.document->publication->plan) {
                        result.attempts.insert(build->id);
                    }
                }
            }
        }
        return result;
    }
} // namespace coreci
