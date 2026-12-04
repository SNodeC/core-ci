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
    void compileTerms(Stored<Artifact>& split) {
        for (const auto& value : split.runtime_dependencies) {
            split.declaredDependencies.push_back(value.get_ref<const Text&>());
        }
        requirements(split.runtime_dependencies, [&](const Text& name) {
            split.needs.push_back(name);
        });
        split.supplies.push_back(split.name);
        for (const auto& value : split.provides) {
            split.declaredProvides.push_back(value.get_ref<const Text&>());
            split.supplies.push_back(capability(value.get<Text>()));
        }
    }
    void State::indexRuntime(const Stored<Inventory>& bin, bool add) {
        const auto target = owner(*this, bin.output_id).target_id;
        for (const auto& name : bin.split->needs) {
            auto key = std::pair{target, name};
            if (add) {
                runtimeConsumers[key].insert(bin.output_id);
            } else if (auto it = runtimeConsumers.find(key); it != runtimeConsumers.end()) {
                it->second.erase(bin.output_id);
                if (it->second.empty()) {
                    runtimeConsumers.erase(it);
                }
            }
        }
    }
    void State::indexOutput(const Node& node, const Output& o, Id revision, bool add) {
        auto& group = ranks[{node.package.id, node.item.target_id}];
        auto rank = std::tuple{node.version, revision, o.id};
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
        for (const auto* bin : rows<Output>().at(o.id).inventory) {
            indexRuntime(*bin, add);
        }
    }
    Retirements retirements(const Changes& s, Time now, const Plan& planned, const std::set<Id>& protect) {
        std::set<Id> candidates;
        const auto& state = s.base;
        const auto end = state.ages.lower_bound({now - retentionWindow, 0});
        for (auto it = state.ages.begin(); it != end; ++it) {
            if (!protect.contains(it->second)) {
                candidates.insert(it->second);
            }
        }
        std::set<std::pair<Id, Text>> needed;
        for (const auto* attempt : planned) {
            const auto target = s.get<Item>(attempt->document->request->item_id).target_id;
            for (const auto* split : attempt->artifacts) {
                for (const auto& name : split->needs) {
                    needed.emplace(target, name);
                }
            }
        }
        std::multimap<Id, Id> depends;
        std::vector<Id> keep;
        for (auto id : candidates) {
            const auto& item = owner(state, id);
            const auto& target = s.get<Target>(item.target_id);
            auto supplied = [&](const Text& name) {
                if (needed.contains({target.id, name})) {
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
            for (const auto* bin : state.rows<Output>().at(id).inventory) {
                for (const auto& name : bin->split->supplies) {
                    supplied(name);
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
        Retirements result;
        for (auto id : candidates) {
            result.push_back(&state.rows<Output>().at(id));
        }
        return result;
    }
} // namespace coreci
