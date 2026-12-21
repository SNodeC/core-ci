#include "Model.h"
#include "Rows.h"
#include "Scheduler.h"

#include <algorithm>
#include <functional>
#include <map>
#include <nlohmann/json.hpp>
#include <ranges>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace coreci {
    namespace {
        std::string_view capability(std::string_view term) {
            const auto first = term.find_first_not_of(" \t");
            term.remove_prefix(std::min(first, term.size()));
            return term.empty() || term.front() == '!' ? "" : term.substr(0, term.find_first_of(" \t<>=~"));
        }
        template <class F>
        void requirements(const Stored<Artifact>& split, F visit) {
            for (auto alternatives : split.declaredDependencies) {
                for (auto term : alternatives | std::views::split('|')) {
                    auto name = capability(std::string_view(term.begin(), term.end()));
                    if (!name.empty()) {
                        visit(name);
                    }
                }
            }
        }
    } // namespace
    void compileTerms(Stored<Artifact>& split) {
        for (const auto& value : split.runtime_dependencies) {
            split.declaredDependencies.push_back(value.get_ref<const Text&>());
        }
        for (const auto& value : split.provides) {
            split.declaredProvides.push_back(value.get_ref<const Text&>());
        }
    }
    void State::indexRuntime(const Stored<Inventory>& bin, bool add) {
        const auto target = rows<Output>().at(bin.output_id).request->node->item.target_id;
        requirements(*bin.split, [&](std::string_view name) {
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
    void State::indexOutput(Node& node, const Output& o, Id revision, bool add) {
        auto top = [&](bool protect) {
            unsigned count = 0;
            ranked(node, [&](const Node&, const Output& out) {
                const auto key = std::pair{out.published_at, out.id};
                if (protect) {
                    ages.erase(key);
                } else {
                    ages.insert(key);
                }
                return ++count < 2;
            });
        };
        top(false);
        if (add) {
            node.outputs.emplace(revision, &object<Output>(o.id));
            if (!get<Release>(node.item.release_id).check_number) {
                ages.emplace(o.published_at, o.id);
            }
        } else {
            node.outputs.erase(revision);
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
        std::set<std::pair<Id, std::string_view>> needed;
        for (const auto* attempt : planned) {
            const auto target = attempt->document->request->node->item.target_id;
            for (const auto* split : attempt->artifacts) {
                requirements(*split, [&](std::string_view name) {
                    needed.emplace(target, name);
                });
            }
        }
        std::multimap<Id, Id> depends;
        std::vector<Id> keep;
        for (auto id : candidates) {
            const auto& output = state.rows<Output>().at(id);
            const auto& item = output.request->node->item;
            const auto& target = s.get<Target>(item.target_id);
            auto supplied = [&](std::string_view name) {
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
            for (const auto* bin : output.inventory) {
                supplied(bin->split->name);
                for (const auto name : bin->split->declaredProvides) {
                    supplied(capability(name));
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
