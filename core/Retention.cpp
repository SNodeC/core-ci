#include "Scheduler.h"

#include <sstream>

namespace coreci {
    namespace {
        Text capability(Text term) {
            term.erase(0, term.find_first_not_of(" \t"));
            return term.empty() || term.front() == '!' ? "" : term.substr(0, term.find_first_of(" \t<>=~"));
        }
        template <class F>
        void requirements(const Json& list, F visit) {
            for (const auto& value : list) {
                std::istringstream input(value.get<Text>());
                Text term;
                while (std::getline(input, term, '|')) {
                    auto name = capability(term);
                    if (!name.empty()) {
                        visit(name);
                    }
                }
            }
        }
        const Item& owner(const State& s, Id out) {
            return s.get<Item>(s.get<Request>(s.get<Output>(out).request_id).item_id);
        }
    } // namespace
    void State::indexRuntime(const Inventory& bin, bool add) {
        const auto target = owner(*this, bin.output_id).target_id;
        requirements(bin.runtime_dependencies, [&](const Text& name) {
            auto key = std::pair{target, name};
            if (add) {
                runtimeConsumers[key].insert(bin.output_id);
            } else if (auto it = runtimeConsumers.find(key); it != runtimeConsumers.end()) {
                it->second.erase(bin.output_id);
                if (it->second.empty()) {
                    runtimeConsumers.erase(it);
                }
            }
        });
    }
    void State::indexOutput(const Output& o, bool add) {
        const auto& req = get<Request>(o.request_id);
        const auto& i = get<Item>(req.item_id);
        const auto& release = get<Release>(i.release_id);
        auto& group = ranks[{release.package_id, i.target_id}];
        auto rank = std::tuple{Version::parse(release.version).value(), req.revision, o.id};
        // Only a group's previous and new top two can gain or lose age eligibility.
        auto top = [&](bool protectedNow) {
            unsigned count = 0;
            for (auto it = group.rbegin(); it != group.rend() && count < 2; ++it, ++count) {
                auto id = std::get<2>(*it);
                auto key = std::pair{get<Output>(id).published_at, id};
                if (protectedNow) {
                    ages.erase(key);
                } else {
                    ages.insert(key);
                }
            }
        };
        top(false);
        if (add) {
            group.insert(rank);
            ages.emplace(o.published_at, o.id);
        } else {
            group.erase(rank);
            ages.erase({o.published_at, o.id});
        }
        top(true);
        if (auto found = inventories.find(o.id); found != inventories.end()) {
            for (auto bin : found->second) {
                indexRuntime(get<Inventory>(bin), add);
            }
        }
    }
    Json retirements(const Changes& s, Time now, const Json& planned, const std::set<Id>& protect) {
        std::set<Id> candidates;
        const auto& state = s.base;
        const auto end = state.ages.lower_bound({now - retentionWindow, 0});
        for (auto it = state.ages.begin(); it != end; ++it) {
            if (!protect.contains(it->second)) {
                candidates.insert(it->second);
            }
        }
        std::set<std::pair<Text, Text>> needed;
        for (const auto& item : planned) {
            for (const auto& bin : item.at("inventory")) {
                requirements(bin.at("runtime_dependencies"), [&](const auto& name) {
                    needed.emplace(item.at("target").at("id"), name);
                });
            }
        }
        std::multimap<Id, Id> depends;
        std::vector<Id> keep;
        for (auto id : candidates) {
            const auto& item = owner(state, id);
            const auto& target = s.get<Target>(item.target_id);
            auto supplied = [&](const Text& name) {
                if (needed.contains({target.name, name})) {
                    keep.push_back(id);
                }
                if (auto consumers = state.runtimeConsumers.find({target.id, name}); consumers != state.runtimeConsumers.end()) {
                    for (auto consumer : consumers->second) {
                        if (candidates.contains(consumer)) {
                            depends.emplace(consumer, id);
                        } else {
                            keep.push_back(id);
                        }
                    }
                }
            };
            for (auto sid : state.inventories.at(id)) {
                const auto& bin = s.get<Inventory>(sid);
                supplied(bin.name);
                for (const auto& value : bin.provides) {
                    supplied(capability(value.get<Text>()));
                }
            }
        }
        while (!keep.empty()) {
            auto id = keep.back();
            keep.pop_back();
            if (candidates.erase(id)) {
                auto [first, last] = depends.equal_range(id);
                for (auto it = first; it != last; ++it) {
                    keep.push_back(it->second);
                }
            }
        }
        Json result = Json::array();
        for (auto id : candidates) {
            const auto& req = s.get<Request>(s.get<Output>(id).request_id);
            auto paths = Json::array();
            for (auto bid : state.inventories.at(id)) {
                paths.push_back(s.get<Inventory>(bid).path);
            }
            result.push_back({{"item", req.item_id}, {"revision", req.revision}, {"paths", paths}});
        }
        return result;
    }
} // namespace coreci
