#include "Check.h"
#include "Rows.h"
#include "core/Model.h"
#include "core/Scheduler.h"
#include "core/Version.h"
#include "persistence/StateSql.h"

#include <algorithm>
#include <compare>
#include <cstddef>
#include <iostream>
#include <map>
#include <memory>
#include <nlohmann/json.hpp>
#include <optional>
#include <ranges>
#include <set>
#include <string>
#include <string_view>
#include <tuple>
#include <type_traits>
#include <unordered_map>
#include <utility>
#include <vector>

using namespace coreci;

namespace {
    struct Scenario {
        Options options;
        Scheduler scheduler;
        State state;
        Json* changedRows{};
        std::map<Id, Text> immutablePieces;
        void verifyWaves() {
            const Waves waves(state);
            // Independent, deliberately exhaustive oracle over the installed relations.
            std::set<Id> open;
            const Changes view(state);
            for (const auto& [id, attempt] : state.rows<Attempt>()) {
                if (!attempt.settled ||
                    (attempt.final_pass && (*attempt.final_pass > state.pass() || !state.get<Pass>(*attempt.final_pass).scanned))) {
                    const auto& roots = waves.roots(id);
                    open.insert(roots.begin(), roots.end());
                }
            }
            for (const auto& [id, item] : state.rows<Item>()) {
                const bool enrolled = item.state == ItemState::Enrolled && item.disposition != Disposition::Unsupported;
                auto causes = view.pending(id);
                if (!enrolled && item.state != ItemState::Built && item.state != ItemState::Processing) {
                    causes.event.reset();
                }
                if ((!enrolled || item.pending_event_id) && item.state != ItemState::Built && item.state != ItemState::Published) {
                    causes.parents.clear();
                }
                for (Id root : waves.cause(causes, id)) {
                    const auto* change = waves.change(root);
                    if (!change || change->dispatch != WaveDispatch::Canceled) {
                        open.insert(root);
                    }
                }
            }
            for (const auto& [id, p] : state.rows<Publication>()) {
                if (p.pending_event_id && waves.policy({p.pending_event_id, {}}) != WaveDispatch::Canceled) {
                    open.insert(*p.pending_event_id);
                }
            }
            for (const auto& [id, wave] : waves.events) {
                const auto& event = state.get<WaveEvent>(id);
                if (event.restore_document_id) {
                    const auto status = state.rows<Document>().at(*event.restore_document_id).restore->status;
                    if (status == RestoreStatus::Waiting || status == RestoreStatus::Active) {
                        open.insert(id);
                    }
                }

                CHECK_EQ(wave.running, open.contains(id));
                CHECK_EQ(event.settled_at.has_value(), !wave.running);
                if (auto old = immutablePieces.find(id); old != immutablePieces.end()) {
                    CHECK(!wave.running);
                    CHECK_EQ(persistence::rowSnapshot(state, waves, id).dump(), old->second);
                } else if (!wave.running) {
                    immutablePieces[id] = persistence::rowSnapshot(state, waves, id).dump();
                }
            }
        }
        Time now = 123456;
        Json declarations = Json::object(), tags = Json::array();
        Json target{{"id", "native"},
                    {"distribution", "fixture"},
                    {"release", "1"},
                    {"codename", "stable"},
                    {"arch", "amd64"},
                    {"runner", "host"},
                    {"family", "deb"},
                    {"runner_prefix", "b"}};
        Scenario(unsigned slots, Time batch)
            : options()
            , scheduler([&] {
                options.slots = slots;
                options.batch = batch;
                return options;
            }()) {
            Changes initial(state);
            initial.put(Control{controlName, 27, "fixture"});
            initial.recovered = true;
            initial.apply(state);
        }

        template <class F>
        Result apply(F action) {
            Changes change(state);
            auto result = action(change);
            if (result.code < 400) {
                change.finish(now);
                change.apply(state);
                verifyWaves();
                if (changedRows && change.changed()) {
                    const auto delta = persistence::rowChanges(change);
                    for (const auto& [table, records] : delta.items()) {
                        for (const auto& record : records) {
                            (*changedRows)[table].push_back(record);
                        }
                    }
                }
            }
            return result;
        }
        // Recompute prerequisites independently from the declarations and item rows.
        // Only the system under test consumes the stored edge and adjacency indexes.
        void verifyGraph() const {
            for (const auto& [key, edge] : state.rows<AttemptParent>()) {
                const auto& child = state.rows<Attempt>().at(edge.attempt_id);
                const auto& parent = state.rows<Attempt>().at(edge.parent_attempt_id);
                CHECK(child.parents.contains(parent.id) && parent.children.contains(child.id));
                CHECK(!(child.document->request && parent.document->publication));
                CHECK(!(child.document->publication && parent.document->request));
            }
            std::map<Id, std::vector<std::vector<Id>>> alternatives;
            std::set<Id> effective, active, expected, supported;
            std::map<Id, Id> newestBindable;
            std::set<std::pair<Id, Id>> declaredEdges, forward, reverse;
            const auto present = [&](Id oid) {
                return state.get<Output>(oid).effective == 1 && !state.rows<Mark>().contains(oid);
            };
            for (const auto& output : (state.rows<Output>() | std::views::values)) {
                if (present(output.id) && std::ranges::all_of((state.rows<Binding>() | std::views::values), [&](const Binding& binding) {
                        return binding.request_id != output.request_id || present(binding.output_id);
                    })) {
                    const auto& request = state.get<Request>(output.request_id);
                    effective.insert(request.item_id);
                    auto& best = newestBindable[request.item_id];
                    if (!best || request.revision > state.get<Request>(state.get<Output>(best).request_id).revision) {
                        best = output.id;
                    }
                }
            }
            for (const auto& item : (state.rows<Item>() | std::views::values)) {
                const auto& rel = state.get<Release>(item.release_id);
                const auto& declaration = rel.declaration.value();
                const Id id = item.id;
                if (item.state == ItemState::Processing || item.state == ItemState::Built || item.disposition == Disposition::Queued) {
                    active.insert(id);
                }
                const auto family = target.at("family").get<std::string>();
                const bool openwrt = family == "apk" || family == "ipk";
                const auto& hooks = declaration.at("build");
                const bool hasHook = openwrt ? hooks.contains("openwrt") && hooks.contains("openwrt_register") : hooks.contains(family);
                if (Version::parse(rel.version)->satisfies(declaration.at("releases")) && hasHook) {
                    supported.insert(id);
                }
                CHECK(label(item.disposition) != "waiting");
                for (const auto& dependency : declaration.at("depends_on")) {
                    auto& choices = alternatives[id].emplace_back();
                    for (const auto& other : (state.rows<Item>() | std::views::values)) {
                        const auto& release = state.get<Release>(other.release_id);
                        if (!release.check_number && state.get<Package>(release.package_id).name == dependency.at("package").get<Text>() &&
                            item.target_id == other.target_id && Version::parse(release.version)->satisfies(dependency.at("version"))) {
                            declaredEdges.emplace(id, other.id);
                            if (other.eligible <= state.pass()) {
                                choices.push_back(other.id);
                            }
                        }
                    }
                }
            }
            for (const auto& node : state.nodes) {
                Id newest{}, revision{};
                for (const auto& [id, output] : state.rows<Output>()) {
                    const auto& request = state.get<Request>(output.request_id);
                    if (present(id) && request.item_id == node->item.id && request.revision > revision) {
                        newest = id;
                        revision = request.revision;
                    }
                }
                CHECK_EQ(node->newest ? node->newest->id : 0, newest);
                if (node->item.attempt_id) {
                    const auto doc = state.get<Attempt>(*node->item.attempt_id).document_id;
                    std::map<unsigned, Id> frozen;
                    for (const auto& [key, b] : state.rows<Binding>()) {
                        if (b.request_id == doc) {
                            frozen.emplace(b.position, b.output_id);
                        }
                    }
                    CHECK(node->current);
                    CHECK_EQ(node->current->bound.size(), frozen.size());
                    for (const auto& [position, id] : frozen) {
                        CHECK_EQ(node->current->bound.at(position).output, &state.get<Output>(id));
                    }
                }
                for (const auto* dependency : node->dependencies) {
                    forward.emplace(node->item.id, dependency->item.id);
                }
                for (const auto* dependent : node->dependents) {
                    reverse.emplace(dependent->item.id, node->item.id);
                }
            }
            CHECK_EQ(declaredEdges, forward);
            CHECK_EQ(declaredEdges, reverse);
            auto highest = [&](const auto& choices, const auto& includes) {
                std::optional<Version> best;
                for (Id child : choices) {
                    if (includes(child)) {
                        const auto release = state.get<Item>(child).release_id;
                        best = std::max(best, Version::parse(state.get<Release>(release).version));
                    }
                }
                return best;
            };
            std::size_t previous;
            do {
                previous = expected.size();
                for (const auto& item : (state.rows<Item>() | std::views::values)) {
                    const Id id = item.id;
                    if (item.state == ItemState::Enrolled && !active.contains(id) && item.eligible <= state.pass() &&
                        item.reason != "cycle" && supported.contains(id)) {
                        for (const auto& choices : alternatives[id]) {
                            const auto published = highest(choices, [&](Id child) {
                                return effective.contains(child);
                            });
                            if (highest(choices, [&](Id child) {
                                    return active.contains(child) || expected.contains(child);
                                }) > published) {
                                expected.insert(id);
                            }
                        }
                    }
                }
            } while (expected.size() != previous);
            CHECK_EQ(expected, waiting());
            for (const auto& item : (state.rows<Item>() | std::views::values)) {
                const Id id = item.id;
                if (item.state == ItemState::Enrolled && !expected.contains(id) && supported.contains(id) &&
                    item.eligible <= state.pass() && std::ranges::all_of(alternatives[id], [&](const auto& choices) {
                        return std::ranges::any_of(choices, [&](Id child) {
                            return effective.contains(child);
                        });
                    })) {
                    std::map<Id, std::set<Id>> closure;
                    const auto include = [&](Id output) {
                        const auto& producer = state.get<Request>(state.get<Output>(output).request_id);
                        const auto& release = state.get<Release>(state.get<Item>(producer.item_id).release_id);
                        closure[release.package_id].insert(output);
                    };
                    for (const auto& choices : alternatives[id]) {
                        const auto version = highest(choices, [&](Id child) {
                            return effective.contains(child);
                        });
                        for (const Id child : choices) {
                            if (effective.contains(child) && state.byId.at(child)->version == version) {
                                const Id output = newestBindable.at(child);
                                include(output);
                                for (const auto& binding : state.rows<Binding>() | std::views::values) {
                                    if (binding.request_id == state.get<Output>(output).request_id) {
                                        include(binding.output_id);
                                    }
                                }
                            }
                        }
                    }
                    const bool conflict = std::ranges::any_of(closure | std::views::values, [](const auto& ids) {
                        return ids.size() > 1;
                    });
                    if (conflict) {
                        CHECK_EQ(item.reason, "closure conflict");
                        CHECK_EQ(item.disposition, Disposition::Blocked);
                    } else {
                        CHECK_EQ(item.disposition, Disposition::Queued);
                        CHECK(state.paused() ||
                              std::ranges::count_if(state.rows<Attempt>() | std::views::values, reserved) == options.slots);
                    }
                }
            }
        }
        std::set<Id> waiting() const {
            std::set<Id> result;
            for (const auto& node : state.nodes) {
                if (node->waiting) {
                    result.insert(node->item.id);
                }
            }
            return result;
        }
        void turn() {
            bool changed = true;
            unsigned scans = 0;
            while (changed && scans++ < state.nodes.size() + 10) {
                Changes change(state);
                CHECK_EQ(scheduler.turn(change, now).code, 200);
                change.finish(now);
                changed = change.changed();
                change.apply(state);
                if (changed) {
                    verifyWaves();
                }
                const auto occupied = std::ranges::count_if(state.rows<Attempt>() | std::views::values, reserved);
                CHECK_EQ(state.slots, static_cast<std::size_t>(occupied));
                CHECK(state.slots <= options.slots);
                CHECK(std::ranges::count_if(state.rows<Attempt>() | std::views::values, [&](const auto& a) {
                          return reserved(a) && state.get<Document>(a.document_id).kind != Kind::Build;
                      }) <= 1);
            }
            CHECK(!changed);
            Changes idle(state);
            CHECK_EQ(scheduler.turn(idle, now).code, 200);
            CHECK(!idle.changed());
            CHECK(persistence::statements(idle).empty());
            verifyGraph();
        }
        void add(const std::string& name, const std::vector<std::string>& deps) {
            Json requiresPackages = Json::array();
            for (const auto& dep : deps) {
                requiresPackages.push_back({{"package", dep}, {"version", ">=1"}});
            }
            const auto repo = "example/" + name;
            declarations[repo] = {{"package", name},
                                  {"branch", "main"},
                                  {"ci_commit", std::string(40, 'a')},
                                  {"tree", std::string(40, 'b')},
                                  {"releases", ">=1"},
                                  {"targets", {"native"}},
                                  {"depends_on", requiresPackages},
                                  {"build", {{"deb", "ci/build.sh"}}}};
            tags.push_back({{"repo", repo}, {"tag", "v1.0.0"}, {"commit", std::string(40, 'a')}});
        }
        void load(char commit = 'a') {
            CHECK_EQ(apply([&](Changes& tx) {
                         return scheduler.declarations(tx, {Text(40, commit), {{"native", target}}, declarations, tags});
                     }).code,
                     200);
            turn();
            Changes reload(state);
            CHECK_EQ(scheduler.declarations(reload, {Text(40, commit), {{"native", target}}, declarations, tags}).code, 200);
            CHECK(!reload.changed());
            CHECK(!reload.graphChanged);
        }
        Json op(Id aid) const {
            const auto& d = state.get<Document>(state.get<Attempt>(aid).document_id);
            return {{"id", d.id}, {"operation", d.operation}, {"kind", label(d.kind)}, {"body", d.body}};
        }
        Json owner(Id aid) const {
            return {{"attempt", state.get<Attempt>(aid).number}, {"run_id", aid + 100}, {"run_attempt", 1}};
        }
        Json claim(Id aid) {
            const auto doc = op(aid);
            auto result = apply([&](Changes& tx) {
                return scheduler.claim(tx, doc.at("kind"), doc.at("operation"), owner(aid), now++);
            });
            CHECK_EQ(result.code, 200);
            const auto grant = Json::parse(result.text);
            CHECK_EQ(grant.at("document"), doc.at("body"));
            CHECK_EQ(grant.at("document_sha256"), sha256(grant.at("document")));
            turn();
            return Json::parse(grant.at("document").get<std::string>());
        }
        void report(Id aid, Json fields) {
            fields.update(owner(aid));
            fields["status"] = "finished";
            const auto doc = op(aid);
            CHECK_EQ(apply([&](Changes& tx) {
                         return scheduler.report(tx, doc.at("kind"), doc.at("operation"), Report(fields), now++);
                     }).code,
                     200);
            const auto& a = state.rows<Attempt>().at(aid);
            CHECK(!reserved(a));
            CHECK(a.completed_at.has_value());
            Changes late(state);
            CHECK_EQ(scheduler.observed(late, aid, {{"id", *a.run_id}, {"status", "completed"}, {"conclusion", "success"}}, now).code, 200);
            CHECK(!late.durable());
            if (const auto* request = a.document->request) {
                CHECK(a.settled);
                const auto& item = state.get<Item>(request->item_id);
                const auto& admitted = state.get<Release>(item.release_id);
                CHECK_EQ(item.state,
                         a.outcome != Outcome::Built  ? ItemState::Failed
                         : admitted.verification_only ? ItemState::Passed
                         : admitted.check_number      ? ItemState::Archived
                                                      : ItemState::Built);
            }
            turn();
            CHECK_EQ(apply([&](Changes& tx) {
                         return scheduler.report(tx, doc.at("kind"), doc.at("operation"), Report(fields), now++);
                     }).code,
                     200);
            turn();
        }
        void complete(Id aid) {
            apply([&](Changes& tx) {
                return scheduler.observed(tx, aid, {{"id", aid + 100}, {"status", "completed"}, {"conclusion", "success"}}, now++);
            });
            turn();
        }
        void build(Id aid) {
            const auto input = claim(aid);
            const auto name = input.at("package").get<std::string>();
            const Json split{{"name", name},
                             {"file", name + "_" + input.at("revision").dump() + ".deb"},
                             {"arch", "amd64"},
                             {"version", input.at("version").get<std::string>() + "-" + input.at("revision").dump() + "~stable"},
                             {"sha256", std::string(64, 'a')},
                             {"runtime_dependencies", Json::array()},
                             {"provides", Json::array()}};
            Json result{
                {"outcome", "built"}, {"artifact_id", aid}, {"artifact_digest", std::string(64, 'a')}, {"inventory", Json::array({split})}};
            if (input.at("contract") == "Y-check-1") {
                result["verification"] = "Y-check-1";
            }
            report(aid, result);
            complete(aid);
        }
        Json publicationResult(const Json& plan, const Text& package = {}, const Text& failure = {}) {
            Json results = Json::array();
            for (const auto& item : plan.at("items")) {
                auto split = item.at("inventory").front();
                split["path"] = "apt/fixture/pool/main/" + item.at("package").get<Text>() + "/" + item.at("target").at("id").get<Text>() +
                                "/" + split.at("file").get<Text>();
                split.erase("file");
                split["served_sha256"] = split.at("sha256");
                if (item.at("package") == package) {
                    results.push_back({{"request", item.at("request")},
                                       {"outcome", "failed"},
                                       {"failure", failure},
                                       {"reason", failure},
                                       {"inventory", Json::array()}});
                } else {
                    results.push_back({{"request", item.at("request")}, {"outcome", "published"}, {"inventory", Json::array({split})}});
                }
            }

            return Json(
                {{"outcome", "published"},
                 {"commit", std::string(40, 'c')},
                 {"result", {{"publication", plan.at("publication")}, {"items", results}, {"retirements", plan.at("retirements")}}}});
        }

        void publish(Id aid, const std::string& package = {}, const std::string& failure = {}, bool completeRun = true) {
            const auto plan = claim(aid);
            report(aid, publicationResult(plan, package, failure));
            if (completeRun) {
                complete(aid);
            }
        }

        void drain() {
            for (unsigned round = 0; round < 12 && !state.open.empty(); ++round) {
                const auto open = state.open;
                for (Id id : open) {
                    if (state.rows<Attempt>().at(id).document->request) {
                        build(id);
                    } else {
                        publish(id);
                    }
                }
                now += options.batch + 1;
                turn();
            }
        }
    };

    void automaticRebuilds(bool reenableDuringConflict) {
        Scenario s(8, 0);
        s.add("sdk", {});
        s.add("auth", {"sdk"});
        s.add("app", {"sdk", "auth"});
        s.add("client", {"sdk"});
        s.add("peer", {"sdk"});
        s.load();

        const auto toggle = [&](const Text& consumer, bool enabled) {
            const Json body{{"repo", "example/" + consumer}, {"provider", "example/sdk"}, {"enabled", enabled}};
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.action(tx, "automatic-rebuild", body, "owner");
                      }).code,
                     200);
            s.turn();

            Changes repeated(s.state);
            CHECK_EQ(s.scheduler.action(repeated, "automatic-rebuild", body, "owner").code, 200);
            CHECK(!repeated.changed());
        };

        const auto item = [&](const Text& name) -> const Node& {
            return **std::ranges::find_if(s.state.nodes, [&](const auto& n) {
                return n->package.name == name;
            });
        };

        for (const auto* name : {"auth", "app", "client"}) {
            toggle(name, false);
        }
        s.drain();
        CHECK_EQ(s.state.rows<Output>().size(), 5U);

        for (const auto* tag : {"v2.0.0", "v3.0.0"}) {
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.admit(tx, "example/sdk", tag, Text(40, 'b'));
                      }).code,
                     200);
            s.turn();
            s.drain();
            for (const auto* name : {"auth", "app", "client"}) {
                CHECK_EQ(item(name).item.state, ItemState::Published);
                CHECK_EQ(item(name).requests.size(), 1U);
            }
        }
        CHECK_EQ(item("peer").requests.size(), 3U);

        if (reenableDuringConflict) {
            // The old auth still requires sdk v1. A later auth publication must not reopen the sdk wave.
            toggle("app", true);
            CHECK(s.state.open.empty());
        }

        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.action(tx, "rebuild", {{"item", "auth/1.0.0/native"}}, "owner");
                  }).code,
                 200);
        s.turn();
        s.drain();
        CHECK_EQ(item("auth").requests.size(), 2U);
        const auto sdk = item("auth").current->bound.front().output;
        CHECK_EQ(sdk->request->node->version, *Version::parse("3.0.0"));

        // The enabled auth publication triggers app even when the direct sdk trigger remains disabled.
        CHECK_EQ(item("app").item.state, ItemState::Published);
        CHECK(s.state.open.empty());
        CHECK_EQ(item("app").requests.size(), 2U);
        CHECK_EQ(item("app").current->bound.size(), 2U);
        CHECK(std::ranges::find(item("app").current->bound, sdk, &Bound::output) != item("app").current->bound.end());
        const auto& app = s.state.rows<Attempt>().at(*item("app").item.attempt_id);
        CHECK_EQ(app.parents, (std::set<Id>{*item("auth").item.attempt_id}));

        const auto waves = s.state.rows<WaveEvent>().size();
        toggle("auth", true);
        toggle("app", true);
        CHECK_EQ(s.state.rows<WaveEvent>().size(), waves);
        CHECK(s.state.open.empty());

        auto& next = s.declarations["example/client"];
        next["tree"] = Text(40, 'c');
        next["depends_on"] = Json::array();
        s.load();

        toggle("client", true);
        s.drain();
        CHECK_EQ(s.state.rows<WaveEvent>().size(), waves + 1);
        CHECK_EQ(item("client").requests.size(), 2U);
        CHECK_EQ(item("client").current->bound.front().producer->version, *Version::parse("3.0.0"));

        const auto& attempt = s.state.rows<Attempt>().at(*item("client").item.attempt_id);
        CHECK(attempt.parents.empty());
        const auto& event = s.state.get<WaveEvent>(attempt.event_id.value());
        CHECK_EQ(event.kind, WaveKind::AutomaticRebuildEnabled);
        CHECK_EQ(event.started_by, "owner");
    }

    void automaticRebuildTargets() {
        Scenario s(4, 0);
        s.add("sdk", {});
        s.add("tools", {});
        s.add("client", {"sdk", "tools"});
        for (auto& declaration : s.declarations) {
            declaration["targets"].push_back("other");
        }
        auto other = s.target;
        other["id"] = "other";

        const auto action = [&](const Text& operation, const Json& body) {
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.action(tx, operation, body, "owner");
                      }).code,
                     200);
            s.turn();
        };

        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.declarations(tx,
                                                      {Text(40, 'a'), {{"native", s.target}, {"other", other}}, s.declarations, s.tags});
                  }).code,
                 200);
        s.turn();
        s.drain();

        Json setting{{"repo", "example/client"}, {"provider", "example/sdk"}, {"enabled", false}};
        action("automatic-rebuild", setting);
        Json tools{{"repo", "example/client"}, {"provider", "example/tools"}, {"enabled", false}};
        action("automatic-rebuild", tools);
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.admit(tx, "example/sdk", "v2.0.0", Text(40, 'd'));
                  }).code,
                 200);
        s.turn();
        s.drain();
        CHECK_EQ(s.state.rows<Request>().size(), 8U);

        const auto waves = s.state.rows<WaveEvent>().size();
        // Rechecking unchanged tools cannot trigger a rebuild for the disabled sdk.
        tools["enabled"] = true;
        action("automatic-rebuild", tools);
        CHECK_EQ(s.state.rows<WaveEvent>().size(), waves);
        CHECK(s.state.open.empty());

        // Rechecking sdk catches up both targets even with tools disabled.
        tools["enabled"] = false;
        action("automatic-rebuild", tools);
        action("dispatch-paused", {{"paused", true}});
        setting["enabled"] = true;
        action("automatic-rebuild", setting);
        CHECK_EQ(s.state.rows<WaveEvent>().size(), waves + 1);
        setting["enabled"] = false;
        action("automatic-rebuild", setting);
        const Id event = s.state.rows<WaveEvent>().rbegin()->first;
        CHECK_EQ(std::ranges::count_if(s.state.nodes,
                                       [&](const auto& node) {
                                           return node->item.disposition == Disposition::Queued && node->item.pending_event_id == event;
                                       }),
                 2);

        action("dispatch-paused", {{"paused", false}});
        s.drain();
        CHECK_EQ(s.state.rows<Output>().size(), 10U);
        CHECK_EQ(Waves(s.state).events.at(event).items.size(), 2U);
    }

    void providerRebuilds() {
        Scenario s(8, 0);
        s.add("sdk", {});
        s.add("tools", {});
        s.add("app", {"sdk", "tools"});
        s.add("client", {"sdk"});
        s.add("peer", {"sdk"});
        s.load();
        s.drain();

        const auto action = [&](const Text& operation, const Json& body) {
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.action(tx, operation, body, "owner");
                      }).code,
                     200);
            s.turn();
            s.drain();
        };

        const auto requests = [&](const Text& name) {
            const auto node = std::ranges::find_if(s.state.nodes, [&](const auto& n) {
                return n->package.name == name;
            });

            return (*node)->requests.size();
        };

        Json gate{{"provider", "example/sdk"}, {"enabled", false}};
        Json edge{{"repo", "example/client"}, {"provider", "example/sdk"}, {"enabled", false}};
        action("automatic-rebuild", edge);
        action("downstream-rebuilds", gate);
        action("downstream-rebuilds", gate);
        s.declarations["example/sdk"]["tree"] = Text(40, 'c');
        s.load();
        action("rebuild", {{"item", "sdk/1.0.0/native"}});
        action("rebuild", {{"item", "sdk/1.0.0/native"}});
        CHECK_EQ(requests("sdk"), 3U);
        CHECK_EQ(requests("client"), 1U);
        CHECK_EQ(requests("peer"), 1U);
        CHECK_EQ(requests("app"), 1U);

        const auto waves = s.state.rows<WaveEvent>().size();
        edge["enabled"] = true;
        action("automatic-rebuild", edge);
        CHECK_EQ(requests("client"), 1U);
        CHECK_EQ(s.state.rows<WaveEvent>().size(), waves);
        edge["enabled"] = false;
        action("automatic-rebuild", edge);

        // Independent inputs can still trigger, and explicit builds still resolve the paused provider.
        action("rebuild", {{"item", "tools/1.0.0/native"}});
        CHECK_EQ(requests("app"), 2U);
        action("rebuild", {{"item", "app/1.0.0/native"}});
        CHECK_EQ(requests("app"), 3U);
        const auto before = s.state.rows<WaveEvent>().size();
        gate["enabled"] = true;
        action("downstream-rebuilds", gate);
        action("downstream-rebuilds", gate);
        CHECK_EQ(requests("app"), 3U);
        CHECK_EQ(requests("client"), 1U);
        CHECK_EQ(requests("peer"), 2U);
        CHECK_EQ(s.state.rows<DisabledRebuild>().size(), 1U);
        CHECK_EQ(s.state.rows<WaveEvent>().size(), before + 1);
        CHECK_EQ(s.state.rows<WaveEvent>().rbegin()->second.kind, WaveKind::AutomaticRebuildEnabled);

        edge["enabled"] = true;
        action("automatic-rebuild", edge);
        CHECK_EQ(requests("client"), 2U);
        CHECK_EQ(requests("peer"), 2U);
    }

    void directTriggerAcrossDiamond() {
        Scenario s(8, 0);
        s.add("sdk", {});
        s.add("library", {"sdk"});
        // The two consumers are scanned on opposite sides of library.
        s.add("app", {"sdk", "library"});
        s.add("tool", {"sdk", "library"});
        s.load();
        s.drain();

        const auto action = [&](const Text& operation, const Json& body) {
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.action(tx, operation, body, "owner");
                      }).code,
                     200);
            s.turn();
            s.drain();
        };
        for (const auto* consumer : {"example/app", "example/tool"}) {
            action("automatic-rebuild", {{"repo", consumer}, {"provider", "example/library"}, {"enabled", false}});
        }

        action("rebuild", {{"item", "sdk/1.0.0/native"}});
        for (const auto& node : s.state.nodes) {
            CHECK_EQ(node->requests.size(), 2U);
            if (node->dependencies.size() == 2) {
                CHECK_EQ(node->current->bound.size(), 2U);
                for (const auto* dep : node->dependencies) {
                    CHECK(std::ranges::find(node->current->bound, dep->newest, &Bound::output) != node->current->bound.end());
                    CHECK_EQ(s.state.rows<Attempt>().at(*node->item.attempt_id).parents.contains(*dep->item.attempt_id),
                             dep->package.name == "sdk");
                }
            }
        }

        // Once the sdk wave has settled in conflict, neither a later library build nor starting the next sdk build can revive it.
        action("automatic-rebuild", {{"repo", "example/library"}, {"provider", "example/sdk"}, {"enabled", false}});
        action("rebuild", {{"item", "sdk/1.0.0/native"}});
        action("rebuild", {{"item", "library/1.0.0/native"}});
        action("rebuild", {{"item", "sdk/1.0.0/native"}});
        for (const auto& node : s.state.nodes) {
            if (node->dependencies.size() == 2) {
                CHECK_EQ(node->requests.size(), 2U);
            }
        }
        CHECK(s.state.rows<PendingParent>().empty());
    }

    void sharedRefresh(bool disableLeft) {
        Scenario s(8, 0);
        s.add("sdk", {});
        s.add("left", {"sdk"});
        s.add("right", {"sdk"});
        s.add("client", {"left", "right"});
        s.load();
        s.drain();

        if (disableLeft) {
            const Json body{{"repo", "example/client"}, {"provider", "example/left"}, {"enabled", false}};
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.action(tx, "automatic-rebuild", body, "owner");
                      }).code,
                     200);
            s.turn();
        }

        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.admit(tx, "example/sdk", "v2.0.0", Text(40, 'b'));
                  }).code,
                 200);
        s.turn();
        s.drain();

        const auto& client = **std::ranges::find_if(s.state.nodes, [](const auto& n) {
            return n->package.name == "client";
        });
        CHECK_EQ(client.requests.size(), 2U);
        std::set<Id> parents;
        for (auto* dep : client.dependencies) {
            CHECK(std::ranges::find(client.current->bound, dep->newest, &Bound::output) != client.current->bound.end());
            if (!disableLeft || dep->package.name == "right") {
                parents.insert(*dep->item.attempt_id);
            }
        }
        CHECK_EQ(s.state.rows<Attempt>().at(*client.item.attempt_id).parents, parents);
    }

    void completedBuildWithoutReport() {
        Scenario s(1, 0);
        s.add("pkg", {});
        s.load();
        s.claim(1);
        const auto item = s.state.rows<Attempt>().at(1).document->request->item_id;
        const auto op = s.op(1);
        s.apply([&](Changes& tx) {
            return s.scheduler.observed(tx, 1, {{"id", 101}, {"status", "completed"}, {"conclusion", "failure"}}, s.now++);
        });
        CHECK_EQ(s.state.slots, 0U);
        CHECK(s.state.get<Attempt>(1).settled);
        CHECK(s.state.get<Item>(item).state == ItemState::Failed);
        CHECK_EQ(s.state.get<Item>(item).reason, "run ended without final report");
        auto fields = s.owner(1);
        fields.update({{"status", "finished"}, {"outcome", "failed"}, {"reason", "late result"}});
        Changes late(s.state);
        CHECK_EQ(s.scheduler.report(late, "build", op.at("operation"), Report(fields), s.now++).code, 409);
        CHECK(!late.durable());
    }
    Text nodeName(const State& state, Id item) {
        const auto* node = state.byId.at(item);
        return node->package.name + "/" + node->version.text() + "/" + state.get<Target>(node->item.target_id).name;
    }
    Json scopeHistory(const Scenario& s, const Text& scope) {
        Json history = Json::array();
        for (const auto& [id, row] : s.state.rows<ItemStateChange>()) {
            if (scope == "build/" + nodeName(s.state, row.item_id)) {
                Json change{{"id", id},
                            {"item_id", row.item_id},
                            {"at", row.at},
                            {"state", row.state},
                            {"disposition", row.disposition},
                            {"reason", row.reason}};
                if (row.blocker_id) {
                    change["blocker"] = nodeName(s.state, *row.blocker_id);
                }
                history.push_back(std::move(change));
            }
        }
        return history;
    }
    void timelineScope() {
        Scenario s(2, 0);
        s.add("consumer", {"left", "right"});
        s.add("left", {});
        s.add("right", {});
        s.load();
        const Waves initial(s.state);
        CHECK_EQ(initial.tries.size(), 2U);
        for (const auto& [id, attempt] : s.state.rows<Attempt>()) {
            CHECK(attempt.event_id.has_value());
            CHECK(initial.events.at(*attempt.event_id).running);
            const auto* node = attempt.document->request->node;
            const auto& changes = node->history;
            CHECK_EQ(changes.at(changes.size() - 2)->disposition, "queued");
            CHECK_EQ(changes.back()->state, "processing");
            CHECK_EQ(changes.at(changes.size() - 2)->at, attempt.dispatched_at);
        }
        for (const auto& [id, choice] : s.state.rows<Selection>()) {
            CHECK(choice.producer_id || !choice.output_id);
            CHECK(choice.bound_at <= s.now);
        }
        auto sources = Changes(s.state);
        CHECK_EQ(s.scheduler.admit(sources, "example/left", "v2.0.0", "sha", "operator").code, 200);
        CHECK_EQ(sources.delta<Release>().size(), 1U);
        CHECK_EQ(sources.delta<Item>().size(), 1U);
        const auto& release = *sources.delta<Release>().begin()->second.row;
        CHECK_EQ(*release.admitted_by, "operator");
        CHECK(release.admitted_at && sources.delta<Item>().begin()->second.row->enrolled_at);
        sources.finish(s.now);
        CHECK_EQ(sources.delta<ItemStateChange>().size(), 1U);
        const auto& enrolled = *sources.delta<ItemStateChange>().begin()->second.row;
        CHECK_EQ(enrolled.item_id, sources.delta<Item>().begin()->first);
        CHECK_EQ(enrolled.at, s.now);
        sources.apply(s.state);
        Changes update(s.state);
        auto item = update.get<Item>(enrolled.item_id);
        item.disposition = Disposition::Blocked;
        item.reason = "prerequisite failed";
        update.put(item);
        update.finish(++s.now);
        CHECK_EQ(update.delta<ItemStateChange>().size(), 1U);
        update.apply(s.state);
        auto history = scopeHistory(s, "build/left/2.0.0/native");
        CHECK_EQ(history.back().at("state"), label(item.state));
        CHECK_EQ(history.back().at("disposition"), "blocked");
        CHECK_EQ(history.back().at("at"), s.now);
        CHECK_EQ(history.back().at("reason"), item.reason);
        const auto patch = persistence::rowChanges(update);
        const auto& recorded = patch.at("item_state_changes").at(0);
        CHECK_EQ(recorded.at(0), Json::array({history.back().at("id")}));
        CHECK_EQ(recorded.at(1).at("item_id"), item.id);
        for (const auto name : {"at", "state", "disposition", "reason"}) {
            CHECK_EQ(recorded.at(1).at(name), history.back().at(name));
        }
        for (const auto& [id, _] : s.state.rows<Release>()) {
            CHECK_EQ(*s.state.get<Release>(id).admitted_by, id == release.id ? "operator" : "reconcile");
        }
    }
    void prerequisiteWithoutPackage() {
        Scenario s(1, 0);
        s.add("consumer", {"not-yet-registered"});
        s.load();
        CHECK_EQ(s.state.rows<Package>().size(), 1U);
        CHECK_EQ(s.state.rows<Package>().begin()->second.name, "consumer");
        CHECK_EQ(s.state.rows<Selection>().size(), 1U);
        const auto& choice = s.state.rows<Selection>().begin()->second;
        CHECK_EQ(choice.prerequisite, "not-yet-registered");
        CHECK(!choice.producer_id && !choice.output_id);
        CHECK_EQ(s.state.get<Item>(choice.item_id).disposition, Disposition::Blocked);
    }
    void waitingProducerHistory() {
        Scenario s(2, 0);
        s.add("consumer", {"producer"});
        s.add("producer", {});
        s.load();
        const auto scope = "build/consumer/1.0.0/native";
        const auto history = [&] {
            return scopeHistory(s, scope);
        };
        const auto first = history().back();
        CHECK_EQ(first.at("disposition"), "waiting");
        CHECK_EQ(first.at("blocker"), "producer/1.0.0/native");
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.admit(tx, "example/producer", "v2.0.0", "sha", "operator");
                  }).code,
                 200);
        s.turn();
        const auto second = history().back();
        CHECK_EQ(second.at("disposition"), first.at("disposition"));
        CHECK_EQ(second.at("blocker"), "producer/2.0.0/native");
        CHECK(second.at("id") > first.at("id"));
        std::vector<Text> producers;
        for (const auto& [id, row] : s.state.rows<Selection>()) {
            if (row.item_id == second.at("item_id") && row.producer_id) {
                CHECK_EQ(row.prerequisite, "producer");
                producers.push_back(nodeName(s.state, *row.producer_id));
            }
        }
        CHECK_EQ(producers, (std::vector<Text>{"producer/1.0.0/native", "producer/2.0.0/native"}));
        const auto count = s.state.rows<Selection>().size();
        s.turn();
        CHECK_EQ(s.state.rows<Selection>().size(), count);
    }
    void newestFailedPrerequisite() {
        Scenario s(4, 0);
        const Text target = "debian-sid-riscv64", consumer = "aisuite/1.1.0/" + target;
        s.add("snodec", {});
        s.add("aisuite", {"snodec"});
        s.target["id"] = target;
        s.target["arch"] = "riscv64";
        for (auto& declaration : s.declarations) {
            declaration["targets"] = {target};
        }
        s.declarations["example/aisuite"]["depends_on"][0]["version"] = ">=4,<5";
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.declarations(tx, {Text(40, 'a'), {{target, s.target}}, s.declarations, Json::array()});
                  }).code,
                 200);
        for (const Text version : {"4.2.0", "4.2.2", "4.2.1", "5.0.0"}) {
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.admit(tx, "example/snodec", "v" + version, "sha");
                      }).code,
                     200);
        }
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.admit(tx, "example/aisuite", "v1.1.0", "sha");
                  }).code,
                 200);
        s.turn();
        const auto last = [&] {
            return scopeHistory(s, "build/" + consumer).back();
        };
        CHECK_EQ(last().at("blocker"), "snodec/4.2.2/" + target);
        std::map<Text, Id> attempts;
        for (const auto& [id, attempt] : s.state.rows<Attempt>()) {
            attempts.emplace(attempt.document->request->node->version.text(), id);
        }
        const auto fail = [&](Id id) {
            s.claim(id);
            s.report(id, {{"outcome", "failed"}, {"reason", "compile error"}});
        };
        fail(attempts.at("4.2.2"));
        CHECK_EQ(last().at("disposition"), "waiting");
        CHECK_EQ(last().at("blocker"), "snodec/4.2.2/" + target);
        for (const Text version : {"4.2.0", "4.2.1", "5.0.0"}) {
            fail(attempts.at(version));
        }
        const auto blocked = last();
        CHECK_EQ(blocked.at("disposition"), "blocked");
        CHECK_EQ(blocked.at("blocker"), "snodec/4.2.2/" + target);
        const auto rows = repositoryPage(s.state, "example/aisuite");
        CHECK_EQ(rows.front().at("blocker"), blocked.at("blocker"));
    }
    void waveSnapshots() {
        Scenario s(1, 0);
        s.add("pkg", {});
        s.load();
        const auto root = *s.state.get<Attempt>(1).event_id;
        CHECK(Waves(s.state).events.at(root).running);
        s.build(1);
        CHECK(Waves(s.state).events.at(root).running);
        s.publish(2);
        s.turn();
        const Waves settled(s.state);
        CHECK(!settled.events.at(root).running);
        const auto piece = persistence::rowSnapshot(s.state, settled, root);
        const auto current = persistence::rowSnapshot(s.state, settled);
        CHECK(!current.at("rows").contains("artifact_splits"));
        CHECK(!current.at("rows").contains("inventory"));
        CHECK_EQ(piece.at("rows").at("artifact_splits").size(), 1U);
        CHECK_EQ(piece.at("rows").at("inventory").size(), 1U);
        CHECK_EQ(current.at("rows").at("attempts").size(), 2U);
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.admit(tx, "example/pkg", "v2.0.0", "sha", "operator");
                  }).code,
                 200);
        s.turn();
        CHECK_EQ(persistence::rowSnapshot(s.state, Waves(s.state), root), piece);
        CHECK_EQ(persistence::rowSnapshot(s.state, Waves(s.state)).at("rows").at("items").size(), 2U);
    }
    void publisherPreservesIndependentCauses() {
        Scenario s(8, 10);
        s.add("a", {});
        s.add("b", {});
        s.add("c", {"a"});
        s.add("d", {"b"});
        s.load();
        s.drain();
        CHECK_EQ(s.state.rows<Output>().size(), 4U);
        for (const Text name : {"a", "b"}) {
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.admit(tx, "example/" + name, "v2.0.0", Text(40, 'c'));
                      }).code,
                     200);
        }
        s.turn();
        s.drain();
        const Waves waves(s.state);
        Id a{}, b{};
        for (const auto& [id, event] : s.state.rows<WaveEvent>()) {
            if (event.release_id) {
                const auto& release = s.state.get<Release>(*event.release_id);
                if (release.version == "2.0.0") {
                    const auto name = s.state.get<Package>(release.package_id).name;
                    if (name == "a") {
                        a = id;
                    } else if (name == "b") {
                        b = id;
                    }
                }
            }
        }
        CHECK(a && b);
        bool shared = false;
        for (const auto& [id, attempt] : s.state.rows<Attempt>()) {
            if (attempt.document->publication && waves.attempts.at(id).contains(a) && waves.attempts.at(id).contains(b)) {
                shared = true;
            }
        }
        CHECK(shared);
        for (const auto& node : s.state.nodes) {
            if (node->package.name == "c" || node->package.name == "d") {
                const auto& roots = waves.attempts.at(*node->item.attempt_id);
                CHECK_EQ(roots, (std::set<Id>{node->package.name == "c" ? a : b}));
                CHECK(!s.state.rows<Attempt>().at(*node->item.attempt_id).parents.empty());
                CHECK(std::ranges::all_of(s.state.rows<Attempt>().at(*node->item.attempt_id).parents, [&](Id parent) {
                    return s.state.rows<Attempt>().at(parent).document->request != nullptr;
                }));
            }
        }
        CHECK(!waves.events.at(a).running && !waves.events.at(b).running);
    }
    void catalogDoesNotTakePublicationCause() {
        Scenario s(2, 0);
        s.add("a", {});
        s.add("b", {});
        s.load();
        const auto root = Waves(s.state).attempts.at(2);
        const auto item = s.state.rows<Attempt>().at(2).document->request->item_id;
        s.build(1);
        s.target["image"] = "fixture:during-build";
        s.load();
        s.build(2);
        CHECK_EQ(Waves(s.state).itemStates.at(s.state.byId.at(item)->history.back()->id), root);
        s.target["image"] = "fixture:awaiting-publication";
        s.load();
        CHECK(Waves(s.state).events.at(*root.begin()).running);
        s.publish(3);
        const Waves publishing(s.state);
        CHECK_EQ(publishing.attempts.at(4), root);
        CHECK(s.state.rows<Attempt>().at(4).parents.empty());
        CHECK_EQ(s.state.rows<Attempt>().at(4).document->publication->plan.front()->id, 2U);
        s.publish(4);
        const Waves settled(s.state);
        CHECK(!settled.events.at(*root.begin()).running);
        const auto piece = persistence::rowSnapshot(s.state, settled, *root.begin());
        s.target["image"] = "fixture:after-publication";
        s.load();
        CHECK_EQ(persistence::rowSnapshot(s.state, Waves(s.state), *root.begin()), piece);
    }
    void automaticWriterRetryKeepsPerSlotCauses() {
        Scenario s(2, 10);
        s.add("a", {});
        s.add("b", {});
        s.load();
        const Waves initial(s.state);
        s.build(1);
        s.build(2);
        s.now += 11;
        s.turn();
        s.claim(3);
        s.report(3, {{"outcome", "failed"}, {"failure", "writer-failure"}, {"reason", "signing error"}});
        s.complete(3);
        s.now += 60;
        s.turn();
        CHECK_EQ(s.state.rows<Attempt>().at(4).parents, (std::set<Id>{3}));
        s.publish(4);
        const Waves settled(s.state);
        for (const auto& [id, output] : s.state.rows<Output>()) {
            CHECK_EQ(settled.outputCause(id), initial.attempts.at(output.artifact_attempt_id));
        }
        CHECK_EQ(s.state.rows<Output>().size(), 2U);
    }
    void firstPublicationRetryKeepsProducerWave() {
        Scenario s(2, 0);
        s.add("client", {"sdk"});
        s.add("sdk", {});
        s.load();
        s.build(1);
        s.publish(2);
        s.build(3);
        s.publish(4);
        s.apply([&](Changes& tx) {
            return s.scheduler.admit(tx, "example/sdk", "v2.0.0", Text(40, 'c'));
        });
        s.turn();
        s.build(5);
        const auto producer = *s.state.get<Attempt>(5).event_id;
        for (Id aid = 6; aid <= 9; ++aid) {
            s.claim(aid);
            s.report(aid, {{"outcome", "failed"}, {"failure", "writer-failure"}, {"reason", "signing error"}});
            s.complete(aid);
            s.now += 60 * (aid - 5);
            s.turn();
        }
        CHECK(Waves(s.state).events.at(producer).running);
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.action(tx, "retry", {{"publication", s.op(6).at("operation")}}, "operator");
                  }).code,
                 200);
        s.turn();
        const auto retry = *s.state.get<Attempt>(10).event_id;
        CHECK_EQ(Waves(s.state).attempts.at(10), (std::set<Id>{producer, retry}));
        CHECK(s.state.rows<Attempt>().at(10).parents.empty());
        s.now += s.options.queue + 1;
        s.turn();
        CHECK_EQ(s.state.rows<Attempt>().at(11).parents, (std::set<Id>{10}));
        CHECK_EQ(Waves(s.state).attempts.at(11), (std::set<Id>{producer, retry}));
        s.publish(11);
        const Waves refreshed(s.state);
        CHECK_EQ(refreshed.attempts.at(12), (std::set<Id>{producer}));
        const auto output = s.state.rows<Attempt>().at(5).document->request->output;
        CHECK_EQ(refreshed.outputCause(output->id), (std::set<Id>{producer, retry}));
        const auto state = s.state.byId.at(output->request->item_id)->history.back()->id;
        CHECK_EQ(refreshed.itemStates.at(state), (std::set<Id>{producer, retry}));
        CHECK(refreshed.events.at(producer).running);
        CHECK(!refreshed.events.at(retry).running);
    }
    void recordedRetryKeepsItsAttachment() {
        Scenario s(1, 0);
        s.add("pkg", {});
        s.load();
        s.build(1);
        s.publish(2);
        const auto root = *s.state.get<Attempt>(1).event_id;
        const auto before = persistence::rowSnapshot(s.state, Waves(s.state), root);
        const Id retry = s.state.rows<WaveEvent>().rbegin()->first + 1;
        s.apply([&](Changes& tx) {
            tx.put(WaveEvent{
                .id = retry, .at = std::nullopt, .kind = WaveKind::Retry, .started_by = "recorded operator", .repeated_attempt_id = 1});
            tx.put(AttemptAction{1, Action::Retry, {}, "recorded operator"});
            return Result{};
        });
        const Waves waves(s.state);
        CHECK(waves.events.at(retry).attempts.empty());
        CHECK(!waves.events.at(retry).last);
        CHECK(waves.directory(s.state).at("waves").at(std::to_string(retry)).at("last").is_null());
        CHECK_EQ(waves.events.at(retry).items, (std::set<Id>{s.state.rows<Attempt>().at(1).document->request->item_id}));
        CHECK_EQ(waves.directory(s.state).at("waves").at(std::to_string(retry)).at("repositories").size(), 1U);
        CHECK_EQ(persistence::rowSnapshot(s.state, waves, root), before);
    }
    void unsupportedWaveSettles() {
        Scenario s(1, 0);
        s.add("pkg", {});
        s.declarations["example/pkg"]["releases"] = ">=2";
        s.load();
        CHECK(s.state.rows<Attempt>().empty());
        for (const auto& [id, item] : s.state.rows<Item>()) {
            CHECK(item.disposition == Disposition::Unsupported);
            CHECK(!item.pending_event_id);
        }
        for (const auto& [id, wave] : Waves(s.state).events) {
            CHECK(!wave.running);
        }
    }
    void failureAttention() {
        Scenario s(2, 0);
        s.add("pkg", {});
        s.add("consumer", {"pkg"});
        s.load();
        const Text item = "pkg/1.0.0/native";
        const auto acknowledge = [&](const Text& build, Id state) {
            const Json body{{"item", build}, {"state_change", state}};
            return s
                .apply([&](Changes& tx) {
                    return s.scheduler.action(tx, "acknowledge", body, "owner");
                })
                .code;
        };
        const auto failBuild = [&](Id attempt) {
            s.claim(attempt);
            s.report(attempt, {{"outcome", "failed"}, {"reason", "compile error"}});
            s.complete(attempt);
        };
        const Id stale = s.state.byId.at(1)->history.back()->id;
        CHECK_EQ(acknowledge(item, stale), 409);
        failBuild(1);
        const auto dependent = repositoryPage(s.state, "example/consumer").at(0);
        CHECK_EQ(dependent.at("stage"), "blocked");
        CHECK_EQ(dependent.at("blocker"), item);
        CHECK_EQ(dependent.at("actions"), Json::array({"acknowledge"}));
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.action(tx, "retry", {{"item", dependent.at("id")}}, "owner");
                  }).code,
                 400);
        CHECK(s.state.rows<AttemptAction>().empty());
        CHECK(dependent.at("attention").get<bool>());
        CHECK(repositoryPage(s.state, "example/pkg").at(0).at("attention").get<bool>());
        const auto before = s.state.rows<Item>();
        const Id record = repositoryPage(s.state, "example/pkg").at(0).at("state_change");
        CHECK_EQ(acknowledge(item, record), 200);
        CHECK_EQ(acknowledge(item, record), 200);
        CHECK_EQ(s.state.rows<Item>(), before);
        const auto& acknowledgement = s.state.get<StateAcknowledgement>(record);
        CHECK(acknowledgement.acknowledged_at.has_value());
        CHECK_EQ(*acknowledgement.acknowledged_by, "owner");
        CHECK(!repositoryPage(s.state, "example/pkg").at(0).at("attention").get<bool>());
        CHECK_EQ(repositoryPage(s.state, "example/consumer").at(0), dependent);
        CHECK_EQ(acknowledge(dependent.at("id"), dependent.at("state_change")), 200);
        CHECK(!repositoryPage(s.state, "example/consumer").at(0).at("attention").get<bool>());
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.action(tx, "retry", {{"item", item}}, "owner");
                  }).code,
                 200);
        const auto& retry = s.state.get<AttemptAction>({1, Action::Retry});
        CHECK(retry.acted_at.has_value());
        CHECK_EQ(*retry.acted_by, "owner");
        s.turn();
        failBuild(2);
        CHECK(repositoryPage(s.state, "example/consumer").at(0).at("attention").get<bool>());
        CHECK_EQ(acknowledge(item, record), 409);
        const auto history = itemHistory(s.state, item).at("attempts");
        CHECK_EQ(history.size(), 2U);
        CHECK_EQ(std::ranges::count_if(history,
                                       [](const Json& attempt) {
                                           return attempt.value("acknowledged", false);
                                       }),
                 0);
    }
    void replacementPublication() {
        Scenario s(2, 0);
        s.add("pkg", {});
        s.tags.at(0)["tag"] = "v1.9.0";
        s.declarations["example/pkg"]["targets"].push_back("other");
        auto other = s.target;
        other["id"] = "other";
        const Json platforms{{"native", s.target}, {"other", other}};
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.declarations(tx, {Text(40, 'a'), platforms, s.declarations, s.tags});
                  }).code,
                 200);
        s.turn();
        for (Id attempt : {1, 2}) {
            s.claim(attempt);
            s.report(attempt, {{"outcome", "failed"}, {"reason", "compile error"}});
            s.complete(attempt);
        }
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.admit(tx, "example/pkg", "v1.10.0", std::string(40, 'b'));
                  }).code,
                 200);
        s.turn();
        const Id native = Json::parse(s.op(3).at("body").get<Text>()).at("target").at("id") == "native" ? 3 : 4;
        const auto checkFailures = [&](bool published) {
            auto items = repositoryPage(s.state, "example/pkg");
            unsigned failed{};
            for (const auto& row : items) {
                if (row.at("stage") == "failed") {
                    ++failed;
                    CHECK_EQ(row.at("attention"), !published || row.at("id") != "pkg/1.9.0/native");
                    if (published && row.at("id") == "pkg/1.9.0/native") {
                        CHECK_EQ(row.value("superseded_by", Text()), "pkg/1.10.0/native");
                    } else {
                        CHECK(!row.contains("superseded_by"));
                    }
                }
            }
            CHECK_EQ(failed, 2U);
        };
        checkFailures(false);
        s.build(native);
        checkFailures(false);
        Json changed = Json::object();
        s.changedRows = &changed;
        s.publish(5);
        s.changedRows = nullptr;
        checkFailures(true);
        CHECK(changed.contains("outputs"));
        for (const auto& record : changed.at("outputs")) {
            CHECK_EQ(s.state.rows<Output>().at(record.at(0).at(0)).request->node->item.target_id,
                     s.state.rows<Attempt>().at(native).document->request->node->item.target_id);
        }
    }
    void newerPublicationSupersedesBlockedItem() {
        Scenario s(2, 0);
        s.add("dependency", {});
        s.add("consumer", {"dependency"});
        s.load();
        s.claim(1);
        s.report(1, {{"outcome", "failed"}, {"reason", "compile error"}});
        s.turn();
        const auto older = [&] {
            auto items = repositoryPage(s.state, "example/consumer");
            return *std::ranges::find_if(items, [](const Json& item) {
                return item.at("version") == "1.0.0";
            });
        };
        CHECK_EQ(older().at("stage"), "blocked");
        CHECK_EQ(older().at("attention"), true);
        auto& next = s.declarations.at("example/consumer");
        next["tree"] = std::string(40, 'e');
        next["depends_on"] = Json::array();
        s.tags.push_back({{"repo", "example/consumer"}, {"tag", "v2.0.0"}, {"commit", std::string(40, 'c')}});
        s.load();
        s.build(2);
        CHECK_EQ(older().at("attention"), true);
        Json changed = Json::object();
        s.changedRows = &changed;
        s.publish(3);
        CHECK_EQ(older().at("stage"), "blocked");
        CHECK_EQ(older().at("superseded_by"), "consumer/2.0.0/native");
        CHECK_EQ(older().at("attention"), false);
        CHECK(changed.contains("outputs"));
        CHECK_EQ(s.state.rows<Output>().at(changed.at("outputs").back().at(0).at(0)).request->node->version.text(), "2.0.0");
    }
    void quietClosure() {
        Scenario s(1, 0);
        s.add("a", {});
        s.load();
        const auto id = *s.state.get<Attempt>(1).event_id;
        s.claim(1);
        s.apply([&](Changes& tx) {
            return s.scheduler.observed(tx, 1, {{"id", 101}, {"status", "completed"}, {"conclusion", "cancelled"}}, s.now);
        });
        auto step = [&] {
            s.apply([&](Changes& tx) {
                return s.scheduler.turn(tx, s.now);
            });
        };
        s.now += 3;
        step();
        const auto last = Waves(s.state).events.at(id).last;
        CHECK(!s.state.get<WaveEvent>(id).settled_at);
        {
            Changes abandoned(s.state);
            CHECK_EQ(s.scheduler.turn(abandoned, s.now).code, 200);
            abandoned.finish(s.now);
            CHECK_EQ(*abandoned.get<WaveEvent>(id).settled_at, s.now);
        }

        CHECK(!s.state.get<WaveEvent>(id).settled_at);
        CHECK(Waves(s.state).events.at(id).running);
        s.now += 33;
        step();
        CHECK_EQ(*s.state.get<WaveEvent>(id).settled_at, s.now);
        CHECK_EQ(Waves(s.state).events.at(id).last, last);
        s.now += 15;
        s.turn();
        CHECK_EQ(*s.state.get<WaveEvent>(id).settled_at, s.now - 15);
    }

    void sharedHandoff(const Text& left, const Text& right, bool sent) {
        Scenario s(3, 10);
        s.add("a", {});
        s.add("b", {});
        s.add("c", {"a", "b"});
        s.load();
        s.drain();
        for (const Text repo : {"example/a", "example/b"}) {
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.admit(tx, repo, "v2.0.0", Text(40, 'c'));
                      }).code,
                     200);
        }
        s.turn();
        const auto a = *s.state.open.begin(), b = *s.state.open.rbegin();
        const auto first = *s.state.get<Attempt>(a).event_id, second = *s.state.get<Attempt>(b).event_id;
        s.build(a);
        s.build(b);
        s.now += 11;
        s.turn();
        s.publish(s.state.writerRun);
        CHECK_EQ(s.state.open.size(), 1U);
        const auto shared = *s.state.open.begin();
        CHECK_EQ(Waves(s.state).roots(shared), (std::set<Id>{first, second}));
        auto handoff = [&] {
            return s
                .apply([&](Changes& tx) {
                    return s.scheduler.handoff(tx, shared);
                })
                .code;
        };
        if (sent) {
            CHECK_EQ(handoff(), 200);
        }
        auto control = [&](Id id, const Text& dispatch) {
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.action(tx, "wave-dispatch", {{"wave", id}, {"dispatch", dispatch}}, "actor");
                      }).code,
                     200);
        };
        control(first, left);
        control(second, right);
        const bool active = left == "active" || right == "active";
        if (!sent) {
            CHECK_EQ(handoff(), active ? 200 : 409);
        }
        // Observe the withdrawal commit itself, before the next planning pass.
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.turn(tx, s.now);
                  }).code,
                 200);
        CHECK_EQ(s.state.slots, sent || active ? 1U : 0U);
        if (sent || active) {
            CHECK(!s.state.get<Attempt>(shared).cancel_requested);
            CHECK_EQ(s.state.get<Attempt>(shared).dispatch_state, Dispatch::Sent);
            s.claim(shared);
            s.report(shared, {{"outcome", "failed"}, {"reason", "late"}});
            const auto view = coreci::view(s.state, s.options);
            const auto& items = view.at("items");
            const auto consumer = std::ranges::find_if(items, [](const auto& item) {
                return item.at("package") == "c";
            });
            CHECK_EQ(consumer->at("attention"), left != "canceled" || right != "canceled");
        } else {
            CHECK_EQ(s.state.get<Attempt>(shared).run_state, RunState::Superseded);
        }
    }

    void unsentBuildYieldsSlot() {
        Scenario s(1, 0);
        s.add("a", {});
        s.add("b", {});
        s.load();
        const auto wave = *s.state.get<Attempt>(1).event_id;
        const auto original = s.op(1);
        auto action = [&](const Text& status) {
            return s
                .apply([&](Changes& tx) {
                    return s.scheduler.action(tx, "wave-dispatch", {{"wave", wave}, {"dispatch", status}}, "operator");
                })
                .code;
        };

        CHECK_EQ(action("paused"), 200);
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.handoff(tx, 1);
                  }).code,
                 409);
        CHECK_EQ(s.state.get<Attempt>(1).dispatch_state, Dispatch::Pending);
        s.turn();
        CHECK_EQ(s.state.open, (std::set<Id>{2}));
        CHECK_EQ(s.state.get<Attempt>(1).run_state, RunState::Superseded);
        CHECK_EQ(Json::parse(s.op(2).at("body").get<Text>()).at("package"), "b");
        CHECK_EQ(action("active"), 200);
        s.build(2);
        s.drain();
        CHECK_EQ(s.state.rows<Output>().size(), 2U);
        const auto& d = s.state.rows<Document>().at(original.at("id").get<Id>());
        CHECK_EQ(d.attempts.size(), 2U);
        CHECK_EQ(d.body, original.at("body").get<Text>());
    }

    void waveReservationControls(const Text& decision) {
        Scenario s(2, 15);
        s.add("a", {});
        s.add("b", {});
        s.load();
        const auto first = *s.state.get<Attempt>(1).event_id;
        const auto second = *s.state.get<Attempt>(2).event_id;
        auto control = [&](Id id, const Text& policy) {
            return s
                .apply([&](Changes& tx) {
                    return s.scheduler.action(tx, "wave-dispatch", {{"wave", id}, {"dispatch", policy}}, "operator");
                })
                .code;
        };

        s.build(1);
        s.build(2);
        s.now += 16;
        s.turn();
        const auto frozen = s.op(3);
        CHECK_EQ(Json::parse(frozen.at("body").get<Text>()).at("items").size(), 2U);
        CHECK_EQ(control(first, decision), 200);
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.handoff(tx, 3);
                  }).code,
                 409);
        s.turn();
        CHECK_EQ(s.op(3), frozen);
        CHECK_EQ(s.state.get<Attempt>(3).run_state, RunState::Superseded);
        CHECK_EQ(s.state.writerRun, 4U);
        CHECK_EQ(Waves(s.state).attempts.at(4), (std::set<Id>{second}));
        const auto plan = Json::parse(s.op(4).at("body").get<Text>());
        CHECK_EQ(plan.at("items").size(), 1U);
        CHECK_EQ(plan.at("items").front().at("package"), "b");
        s.publish(4);
        CHECK(s.state.open.empty());
        if (decision == "paused") {
            CHECK_EQ(control(first, "active"), 200);
            s.turn();
            CHECK_EQ(s.state.writerRun, 5U);
            s.publish(5);
            CHECK_EQ(s.state.rows<Output>().size(), 2U);
        } else {
            CHECK_EQ(control(first, "active"), 409);
            CHECK_EQ(s.state.rows<Output>().size(), 1U);
        }
    }

    void canceledUnreportedWriter(bool withdrawReplay) {
        Scenario s(2, 0);
        s.add("a", {});
        s.load();
        const auto wave = *s.state.get<Attempt>(1).event_id;
        s.build(1);
        const auto plan = s.claim(2);
        s.complete(2);
        if (withdrawReplay) {
            s.now += s.options.grace + 1;
            s.turn();
            CHECK_EQ(s.state.writerRun, 3U);
        }

        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.action(tx, "wave-dispatch", {{"wave", wave}, {"dispatch", "canceled"}}, "operator");
                  }).code,
                 200);
        s.now += s.options.grace + 1;
        s.turn();
        CHECK(s.state.writerOccupied(s.state.writerRun));
        CHECK_EQ(s.state.open, (std::set<Id>{2}));
        CHECK_EQ(s.state.slots, 0U);
        CHECK(Waves(s.state).events.at(wave).running);
        s.report(2, s.publicationResult(plan));
        CHECK(!s.state.writerOccupied(s.state.writerRun));
        CHECK(!Waves(s.state).events.at(wave).running);
        CHECK_EQ(s.state.rows<Output>().size(), 1U);
    }

    void canceledWaitingRestore() {
        Scenario s(2, 0);
        s.add("a", {});
        s.load();
        s.drain();
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.admit(tx, "example/a", "v2.0.0", Text(40, 'b'));
                  }).code,
                 200);
        s.turn();
        s.drain();

        auto action = [&](const Text& name, const Json& body) {
            return s
                .apply([&](Changes& tx) {
                    return s.scheduler.action(tx, name, body, "operator");
                })
                .code;
        };
        CHECK_EQ(action("restore", {{"target", s.op(2).at("operation")}}), 200);
        const auto id = s.state.rows<WaveEvent>().rbegin()->first;
        CHECK_EQ(action("wave-dispatch", {{"wave", id}, {"dispatch", "paused"}}), 200);
        s.turn();
        CHECK(s.state.paused() && s.state.open.empty());
        CHECK_EQ(action("dispatch-paused", {{"paused", false}}), 400);
        CHECK_EQ(action("wave-dispatch", {{"wave", id}, {"dispatch", "canceled"}}), 200);
        s.turn();
        CHECK_EQ(s.state.get<Restore>(1).status, RestoreStatus::Canceled);
        CHECK(s.state.paused() && s.state.open.empty());
        CHECK_EQ(action("dispatch-paused", {{"paused", false}}), 200);
        CHECK(!s.state.paused());
    }

    void writerFence() {
        Scenario s(3, 0);
        s.add("a", {});
        s.add("b", {});
        s.load();
        auto op = s.op(1).at("operation").get<Text>();
        for (const Text& other :
             {Text("old.epoch.1"), op + "0", op + "x", Text("18446744073709551616"), Text("b.epoch.18446744073709551616")}) {
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.claim(tx, "build", other, s.owner(1), s.now);
                      }).code,
                     409);
            s.turn();
        }
        s.build(1);
        s.build(2);
        CHECK_EQ(s.state.rows<Publication>().size(), 1U);
        CHECK_EQ(s.state.writerRun, 3U);
        s.publish(3, {}, {}, false);
        CHECK_EQ(s.state.rows<Publication>().size(), 2U);
        s.complete(3);
        CHECK_EQ(s.state.writerRun, 4U);
        CHECK_EQ(s.claim(4).at("predecessor"), s.op(3).at("operation"));
    }
    void unavailableMembership(bool pending) {
        Scenario s(2, 0);
        s.add("base", {});
        s.load();
        s.build(1);
        s.publish(2);
        Changes change(s.state);
        if (pending) {
            change.put(Mark{1, 1});
        } else {
            auto old = s.state.get<Output>(1);
            old.effective = false;
            change.put(old);
        }
        change.apply(s.state);
        CHECK_EQ(s.state.get<Item>(1).state, ItemState::Published);
        s.add("consumer", {"base"});
        s.load();
        CHECK_EQ(s.state.rows<Request>().size(), 1U);
        CHECK_EQ(s.state.get<Item>(2).disposition, Disposition::Blocked);
        Changes restore(s.state);
        if (pending) {
            restore.erase<Mark>(1);
        } else {
            auto out = s.state.get<Output>(1);
            out.effective = true;
            restore.put(out);
        }
        restore.apply(s.state);
        s.turn();
        CHECK_EQ(s.claim(3).at("closure").at(0).at("revision"), 1);
    }
    void refreshAvailableConsumer() {
        Scenario s(2, 0);
        s.add("client", {"sdk"});
        s.add("sdk", {});
        s.load();
        s.build(1);
        s.publish(2);
        s.build(3);
        s.publish(4);
        auto admit = [&](const Text& name) {
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.admit(tx, "example/" + name, "v2.0.0", std::string(40, 'b'));
                      }).code,
                     200);
            s.turn();
        };
        auto& nextCI = s.declarations["example/client"];
        nextCI["ci_commit"] = std::string(40, 'e');
        nextCI["tree"] = std::string(40, 'f');
        s.load();
        CHECK_EQ(s.state.rows<Attempt>().size(), 4U);
        admit("client");
        CHECK_EQ(Json::parse(s.op(5).at("body").get<Text>()).at("ci_commit"), nextCI.at("ci_commit"));
        s.build(5);
        s.publish(6);
        Changes retired(s.state);
        auto o = s.state.get<Output>(3);
        o.effective = false;
        retired.put(o);
        retired.apply(s.state);
        s.turn();
        admit("sdk");
        s.build(7);
        s.publish(8);
        const auto refreshed = s.claim(9);
        CHECK_EQ(refreshed.at("version"), "1.0.0");
        CHECK_EQ(refreshed.at("ci_commit"), std::string(40, 'a'));
        CHECK_EQ(refreshed.at("revision"), 2);
        CHECK_EQ(refreshed.at("closure").at(0).at("version"), "2.0.0");
        const auto history = itemHistory(s.state, "client/1.0.0/native");
        CHECK_EQ(history.at("attempts").size(), 2U);
        CHECK_EQ(history.at("entries").size(), 1U);
        const Waves causes(s.state);
        CHECK(!s.state.rows<Attempt>().at(9).parents.empty());
        CHECK(causes.attempts.at(9).contains(*s.state.get<Attempt>(7).event_id));
    }
    void seededEnrollment() {
        Scenario s(2, 0);
        s.add("sdk", {});
        const SeedKey token{"sdk", "0.8.0", "native"};
        s.apply([&](Changes& c) {
            c.put(Seed{"sdk", "0.8.0", "native", 9});
            return Result{};
        });
        s.load();
        CHECK(s.state.rows<Seed>().contains(token));
        CHECK_EQ(s.state.rows<Release>().size(), 1U);
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.admit(tx, "example/sdk", "v0.8.0", std::string(40, 'a'));
                  }).code,
                 200);
        s.turn();
        CHECK(s.state.rows<Seed>().empty());
        const auto& historical = s.state.get<Item>(2);
        CHECK_EQ(historical.next_revision, 9U);
        CHECK_EQ(historical.disposition, Disposition::Unsupported);
        s.declarations["example/sdk"]["releases"] = ">=0";
        s.declarations["example/sdk"]["tree"] = std::string(40, 'c');
        s.load();
        CHECK_EQ(s.state.get<Item>(2).next_revision, 9U);
        CHECK_EQ(s.state.get<Item>(2).disposition, Disposition::Unsupported);
        CHECK_EQ(s.state.rows<Request>().size(), 1U);
        s.declarations["example/sdk"]["ci_commit"] = std::string(40, 'e');
        s.declarations["example/sdk"]["tree"] = std::string(40, 'f');
        s.tags.at(0)["tag"] = "v2.0.0";
        s.load();
        const auto request = Json::parse(s.op(2).at("body").get<std::string>());
        CHECK_EQ(request.at("version"), "2.0.0");
        CHECK_EQ(request.at("ci_commit"), std::string(40, 'e'));
    }
    void admissionCutoff() {
        Scenario s(2, 0);
        s.add("pkg", {});
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.declarations(tx, {Text(40, 'a'), {{"native", s.target}}, s.declarations, s.tags});
                  }).code,
                 200);
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.turn(tx, s.now);
                  }).code,
                 200);
        const auto opened = s.state.pass();
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.admit(tx, "example/pkg", "v2.0.0", std::string(40, 'c'));
                  }).code,
                 200);
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.turn(tx, s.now);
                  }).code,
                 200);
        CHECK_EQ(s.state.pass(), opened);
        CHECK_EQ(s.state.rows<Request>().size(), 1U);
        CHECK_EQ(Json::parse(s.op(1).at("body").get<std::string>()).at("version"), "1.0.0");
        s.turn();
        CHECK_EQ(s.state.rows<Request>().size(), 2U);
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.admit(tx, "example/pkg", "v2.0.0", std::string(40, 'd'));
                  }).code,
                 409);
        s.turn();
        CHECK_EQ(s.state.rows<Release>().size(), 2U);
    }
    void retirementClosure() {
        const Time now = retentionWindow * 2;
        State state;
        Changes initial(state);
        initial.put(Repository{1, "fixture", "main", "", "", {}});
        initial.put(Target{1, "native", {}});
        Id item = 0, id = 0;
        for (const auto* package : {"base", "alternate", "runtime", "unused"}) {
            ++item;
            initial.put(Package{item, package, 1});
            initial.put(Release{item, item, "1.0.0", "", {}});
            initial.put(Item{.id = item, .release_id = item, .target_id = 1});
            for (Id rev = 1; rev <= 3; ++rev) {
                ++id;
                const auto name = Text(package) + std::to_string(rev);
                initial.put(Document{id, name, Kind::Build, "{}"});
                initial.put(Attempt{.id = id, .document_id = id, .number = 1, .run_state = RunState::Completed, .settled = true});
                initial.put(Request{id, item, rev, ""});
                initial.put(Output{id, id, id, 1, true});
                initial.put(Artifact{id,
                                     id,
                                     name,
                                     name,
                                     "1",
                                     "any",
                                     "",
                                     name == "base1" ? Json::array({"runtime1 (>= 1)"}) : Json::array(),
                                     name == "alternate1" ? Json::array({"virtual = 1"}) : Json::array()});
                initial.put(Inventory{id, id, name, id, ""});
            }
        }
        initial.put(Document{13, "consumer", Kind::Build, "{}"});
        initial.put(Request{13, 1, 4, ""});
        initial.put(Attempt{.id = 13, .document_id = 13, .number = 1, .run_state = RunState::Completed, .settled = true});
        initial.put(Artifact{13, 13, "consumer", "consumer", "1", "any", "", Json::array({"base1 | virtual"}), Json::array()});
        initial.apply(state);
        const Plan planned{&state.rows<Attempt>().at(13)};
        const auto& retired = state.rows<Output>().at(10);
        CHECK_EQ(retired.request->item_id, 4U);
        CHECK_EQ(retired.request->revision, 1U);
        CHECK_EQ(retired.inventory.at(0)->path, "unused1");
        const Retirements unused{&retired};
        CHECK_EQ(retirements(Changes(state), now, planned, {}), unused);
        CHECK(retirements(Changes(state), now, planned, {10}).empty());
        Changes update(state);
        auto output = state.get<Output>(10);
        output.published_at = now - retentionWindow;
        update.put(output);
        update.apply(state);
        CHECK(retirements(Changes(state), now, planned, {}).empty());
        CHECK_EQ(retirements(Changes(state), now + 1, planned, {}), unused);
    }
    void republication(const std::string& sdkFailure) {
        Scenario s(2, 0);
        s.apply([&](Changes& c) {
            c.put(Point{1, "pre-x", {}, std::string(40, 'f')});
            return Result{};
        });
        s.add("client", {"sdk"});
        s.add("sdk", {});
        s.load();
        s.build(1);
        s.publish(2);
        s.build(3);
        s.publish(4);
        const auto old = Json::parse(s.op(3).at("body").get<std::string>()).at("closure");
        const Waves beforeRestore(s.state);
        std::map<Id, Json> settledPieces;
        for (Id build : {Id{1}, Id{3}}) {
            for (Id root : beforeRestore.attempts.at(build)) {
                CHECK(!beforeRestore.events.at(root).running);
                settledPieces[root] = persistence::rowSnapshot(s.state, beforeRestore, root);
            }
        }
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.action(tx, "restore", {{"target", "pre-x"}}, "restore operator");
                  }).code,
                 200);
        s.turn();
        const auto point = s.claim(5);
        CHECK(s.apply([&](Changes& tx) {
                   return s.scheduler.action(tx, "dispatch-paused", {{"paused", false}}, "operator");
               }).code >= 400);
        s.turn();
        s.report(5, {{"outcome", "restored"}, {"commit", point.at("commit")}, {"target", "pre-x"}});
        s.complete(5);
        CHECK(s.state.paused());
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.action(tx, "dispatch-paused", {{"paused", false}}, "operator");
                  }).code,
                 200);
        s.turn();
        const auto restoreRoot = *s.state.get<Attempt>(5).event_id;
        const auto& restoreEvent = s.state.get<WaveEvent>(restoreRoot);
        CHECK(restoreEvent.kind == WaveKind::Restore);
        CHECK_EQ(restoreEvent.started_by.value(), "restore operator");
        CHECK_EQ(Waves(s.state).attempts.at(6), (std::set<Id>{restoreRoot}));
        CHECK_EQ(s.state.rows<Attempt>().at(6).parents, (std::set<Id>{5}));
        const auto plan = Json::parse(s.op(6).at("body").get<std::string>());
        CHECK_EQ(plan.at("items").size(), 2U);
        for (const auto& item : plan.at("items")) {
            CHECK_EQ(item.at("prior_served").size(), 1U);
        }
        s.publish(6, "sdk", sdkFailure);
        for (const auto& [root, piece] : settledPieces) {
            CHECK_EQ(persistence::rowSnapshot(s.state, Waves(s.state), root), piece);
        }
        CHECK_EQ(Waves(s.state).attempts.at(5), (std::set<Id>{restoreRoot}));
        CHECK_EQ(Waves(s.state).attempts.at(6), (std::set<Id>{restoreRoot}));
        s.build(7);
        s.publish(8);
        const auto refreshed = s.claim(9);
        CHECK_EQ(refreshed.at("revision"), 2);
        CHECK_EQ(old.at(0).at("revision"), 1);
        CHECK_EQ(refreshed.at("closure").at(0).at("revision"), 2);
        CHECK_EQ(s.state.rows<Request>().size(), 4U);
        const auto& repaired = s.state.get<Attempt>(7);
        const auto& consumer = s.state.get<Attempt>(9);
        CHECK(repaired.event_id.has_value());
        const auto& event = s.state.get<WaveEvent>(*repaired.event_id);
        CHECK(event.kind == WaveKind::PublicationRepair);
        CHECK_EQ(event.publication_document_id.value(), s.state.get<Attempt>(6).document_id);
        CHECK_EQ(Waves(s.state).directory(s.state).at("waves").at(std::to_string(event.id)).at("publication_id"),
                 s.state.rows<Document>().at(*event.publication_document_id).publication->id);
        CHECK(!event.release_id && !consumer.event_id);
        const auto& newSdk = *s.state.rows<Request>().at(repaired.document_id).output;
        CHECK(s.state.rows<Attempt>().at(9).parents.contains(newSdk.artifact_attempt_id));
        const auto& client = s.state.rows<Output>().at(2);
        CHECK_EQ(client.availability.size(), 3U);
        CHECK(client.availability[0]->available && !client.availability[1]->available && client.availability[2]->available);
        CHECK(client.availability[1]->restore_id && client.availability[2]->publication_id);
        CHECK_EQ(client.published_at, client.availability[2]->at);
        for (const auto& [root, piece] : settledPieces) {
            CHECK_EQ(persistence::rowSnapshot(s.state, Waves(s.state), root), piece);
        }
        unsigned accepted = 0, rejected = 0;
        for (const auto& [key, planItem] : s.state.rows<PlanItem>()) {
            if (planItem.publication_id == *client.availability[2]->publication_id) {
                accepted += planItem.result == PublicationItemResult::Published;
                rejected += planItem.result == PublicationItemResult::Rejected;
                CHECK(planItem.reason.has_value());
                if (planItem.result == PublicationItemResult::Rejected) {
                    CHECK_EQ(planItem.failure.value_or(""), sdkFailure);
                }
            }
        }
        CHECK_EQ(accepted, 1U);
        CHECK_EQ(rejected, 1U);
    }
    void rollbackMembership() {
        Scenario s(2, 0);
        s.add("sdk", {});
        s.load();
        for (Id version = 1; version <= 5; ++version) {
            if (version > 1) {
                CHECK_EQ(s.apply([&](Changes& tx) {
                              return s.scheduler.admit(tx, "example/sdk", "v" + std::to_string(version) + ".0.0", std::string(40, 'a'));
                          }).code,
                         200);
                s.turn();
            }
            s.build(2 * version - 1);
            s.publish(2 * version);
            for (const auto& member : s.state.rows<Member>() | std::views::values) {
                CHECK(member.point_id <= version);
            }
        }
        CHECK_EQ(view(s.state, s.options).at("rollback_points").size(), 3U);
        CHECK_EQ(s.state.rows<Output>().size(), 5U);
        CHECK_EQ(s.state.rows<Member>().size(), 15U);
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.action(tx, "restore", {{"target", s.op(2).at("operation")}});
                  }).code,
                 409);
        for (Id publication : {8, 6, 10}) {
            const auto target = s.op(publication).at("operation");
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.action(tx, "restore", {{"target", target}});
                      }).code,
                     200);
            s.turn();
        }
        Id attempt = 11;
        for (Id publication : {8, 6, 10}) {
            const auto plan = s.claim(attempt);
            CHECK_EQ(plan.at("target"), s.op(publication).at("operation"));
            s.report(attempt, {{"outcome", "restored"}, {"commit", plan.at("commit")}, {"target", plan.at("target")}});
            s.complete(attempt++);
        }
        CHECK_EQ(s.state.rows<Attempt>().size(), 13U);
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.action(tx, "dispatch-paused", {{"paused", false}}, "operator");
                  }).code,
                 200);
        s.turn();
    }
    void rotationReservation(bool failWriter) {
        Scenario s(2, 0);
        s.add("sdk", {});
        s.load();
        for (Id version = 1; version <= 4; ++version) {
            if (version > 1) {
                CHECK_EQ(s.apply([&](Changes& tx) {
                              return s.scheduler.admit(tx, "example/sdk", "v" + std::to_string(version) + ".0.0", std::string(40, 'a'));
                          }).code,
                         200);
                s.turn();
            }
            s.build(2 * version - 1);
            if (version < 4) {
                s.publish(2 * version);
            }
        }
        const auto plan = s.claim(8);
        const auto first = s.op(2).at("operation");
        const auto second = s.op(4).at("operation");
        CHECK_EQ(plan.at("rotate").at("name"), first);
        auto denied = s.apply([&](Changes& tx) {
            return s.scheduler.action(tx, "restore", {{"target", first}});
        });
        CHECK_EQ(denied.code, 409);
        CHECK_EQ(denied.text, "rotation in progress");
        s.turn();
        if (failWriter) {
            for (Id aid = 8; aid <= 11; ++aid) {
                if (aid > 8) {
                    CHECK_EQ(s.claim(aid), plan);
                }
                s.report(aid, {{"outcome", "failed"}, {"failure", "writer-failure"}, {"reason", "signing error"}});
                s.complete(aid);
                s.now += 60 * (aid - 7);
                s.turn();
            }
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.action(tx, "restore", {{"target", first}});
                      }).code,
                     200);
        } else {
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.action(tx, "restore", {{"target", second}});
                      }).code,
                     200);
            s.turn();
            s.publish(8);
            CHECK_EQ(s.claim(9).at("target"), second);
        }
        s.turn();
    }
    void retirementAndPickInOnePass() {
        Scenario s(2, 0);
        s.add("sdk", {});
        s.load();
        for (Id version = 1; version <= 3; ++version) {
            if (version > 1) {
                CHECK_EQ(s.apply([&](Changes& tx) {
                              return s.scheduler.admit(tx, "example/sdk", "v" + std::to_string(version) + ".0.0", std::string(40, 'b'));
                          }).code,
                         200);
                s.turn();
            }
            s.build(2 * version - 1);
            s.publish(2 * version);
        }
        auto pause = [&](bool paused) {
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.action(tx, "dispatch-paused", {{"paused", paused}}, "operator");
                      }).code,
                     200);
        };
        pause(true);
        s.turn();
        s.add("consumer", {"sdk"});
        s.declarations["example/consumer"]["depends_on"][0]["version"] = "==1.0.0";
        s.load();
        CHECK_EQ(s.state.get<Item>(4).disposition, Disposition::Queued);
        s.now += retentionWindow + 1;
        pause(false);
        CHECK_EQ(s.apply([&](Changes& tx) {
                      const auto result = s.scheduler.turn(tx, s.now);
                      CHECK_EQ(tx.delta<Mark>().size(), 1U);
                      CHECK_EQ(tx.delta<Publication>().size(), 1U);
                      CHECK_EQ(tx.delta<Attempt>().size(), 1U);
                      CHECK(tx.delta<Request>().empty());
                      return result;
                  }).code,
                 200);
        s.turn();
        CHECK_EQ(s.state.get<Item>(4).disposition, Disposition::Blocked);
        CHECK_EQ(s.state.slots, 1U);
    }
    void retirementRetry() {
        Scenario s(2, 0);
        s.add("client", {"sdk"});
        s.add("sdk", {});
        s.load();
        s.build(1);
        s.publish(2);
        s.claim(3);
        s.report(3, {{"outcome", "failed"}, {"reason", "compile error"}});
        s.complete(3);
        const auto old = s.state.rows<Output>().begin()->first;
        for (int version = 2; version <= 3; ++version) {
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.admit(tx, "example/sdk", "v" + std::to_string(version) + ".0.0", std::string(40, 'c'));
                      }).code,
                     200);
            s.turn();
            s.build(2 * version);
            s.publish(2 * version + 1);
        }
        s.now += retentionWindow + 1;
        s.turn();
        const auto plan = s.claim(8);
        CHECK(plan.at("items").empty());
        CHECK_EQ(plan.at("retirements").size(), 1U);
        for (Id attempt = 8; attempt < 12; ++attempt) {
            if (attempt != 8) {
                CHECK_EQ(s.claim(attempt), plan);
            }
            s.report(attempt, {{"outcome", "failed"}, {"failure", "writer-failure"}, {"reason", "signing error"}});
            s.complete(attempt);
            s.now += 60 * (attempt - 7);
            s.turn();
        }
        CHECK(s.state.rows<Mark>().empty());
        CHECK_EQ(s.state.rows<Attempt>().size(), 11U);
        CHECK_EQ(s.state.get<Output>(old).effective, 1);
        s.add("keep", {"sdk"});
        s.declarations["example/keep"]["depends_on"][0]["version"] = "==1.0.0";
        s.load();
        CHECK_EQ(s.state.rows<Attempt>().size(), 12U);
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.action(tx, "retry", {{"publication", plan.at("publication")}}, "owner");
                  }).code,
                 200);
        s.turn();
        CHECK(s.state.rows<Mark>().empty());
        CHECK_EQ(s.state.rows<Attempt>().size(), 12U);
    }
    void changedTargetDuringBuild() {
        Scenario s(1, 0);
        s.add("pkg", {});
        s.load();
        const auto first = *s.state.get<Attempt>(1).event_id;
        s.target["image"] = "fixture:new";
        s.load();
        s.build(1);
        s.publish(2, "pkg", "artifact-expired");
        const auto& next = s.state.rows<Request>().at(s.state.get<Attempt>(3).document_id);
        CHECK_EQ(next.revision, 2U);
        const auto& catalog = s.state.get<WaveEvent>(*s.state.get<Attempt>(3).event_id);
        CHECK(catalog.id != first && catalog.kind == WaveKind::CatalogOrRegistrationChange);
    }
    void artifactFailures() {
        Scenario s(1, 0);
        s.add("pkg", {});
        s.load();
        s.build(1);
        s.publish(2, "pkg", "artifact-expired");
        CHECK_EQ(s.op(3), s.op(1));
        s.build(3);
        s.publish(4, "pkg", "artifact-unavailable");
        CHECK_EQ(s.state.rows<Attempt>().size(), 4U);
        s.now = *s.state.get<Attempt>(3).retry_at - 1;
        s.turn();
        CHECK_EQ(s.state.rows<Attempt>().size(), 4U);

        ++s.now;
        s.turn();
        s.publish(5, "pkg", "artifact-invalid");
        CHECK_EQ(s.state.rows<Item>().begin()->second.state, ItemState::Failed);
        CHECK_EQ(s.state.rows<Request>().size(), 1U);
    }
    void admitFixture(Scenario& s, const Text& name, const Text& tag, char pin) {
        const auto result = s.apply([&](Changes& delta) {
            return s.scheduler.admit(delta, "example/" + name, tag, Text(40, pin));
        });
        CHECK_EQ(result.code, 200);
        s.turn();
    }

    void commandFixture(Scenario& s, const Text& action, const Json& value) {
        const auto result = s.apply([&](Changes& delta) {
            return s.scheduler.action(delta, action, value, "fixture");
        });
        CHECK_EQ(result.code, 200);
        s.turn();
    }

    // Give the old-mode fixture a normal Y build and writer before installing
    // the historical Check identity. Never change requests or output evidence.
    void legacy(Scenario& s, const Text& name, const Text& version, bool third) {
        CHECK_EQ(s.apply([&](Changes& delta) {
                      return s.scheduler.admit(delta, "example/" + name, "check/v" + version, Text(40, 'b'));
                  }).code,
                 200);
        auto& tag = s.state.object<Release>(s.state.rows<Release>().rbegin()->first);
        tag.verification_only = false;
        tag.check_number = 0;
        s.turn();
        s.drain();
        if (third) {
            commandFixture(s, "rebuild", {{"item", name + "/" + version + "+check.1/native"}});
            s.drain();
        }
        tag.check_number = 1;
    }

    void displacement(const Text& name, const Text& version, int count, const Text& event, bool newer) {
        int stable = 0, checkCount = 0, changed = 0, same = 0;
        for (int ordinal = 1; ordinal <= count; ++ordinal) {
            Scenario s(2, 0);
            s.add("snodec", {});
            s.tags[0]["tag"] = "v7.0.1";
            s.add(name, {"snodec"});
            s.tags[1]["tag"] = "v" + version;
            const auto repo = "example/" + name;
            if (ordinal == count) {
                s.declarations[repo]["depends_on"][0]["version"] = ">=7,<7.0.2";
            }
            s.load();
            s.drain();
            const auto checkVersion = newer ? "8.0.0" : version;
            legacy(s, name, checkVersion, !newer);
            std::map<Id, Id> prior;
            Id top = 0;
            for (const auto& n : s.state.nodes) {
                if (n->package.name == name) {
                    const auto channel = s.state.get<Release>(n->item.release_id).check_number;
                    prior[n->item.id] = *n->item.attempt_id;
                    CHECK_EQ(n->item.selected_revision, channel && !newer ? 3U : 1U);
                    s.state.ranked(*n, [&](const Node& winner, const Output&) {
                        top = s.state.get<Release>(winner.item.release_id).check_number;
                        return false;
                    });
                }
            }
            CHECK_EQ(top, 0U);
            const auto toggle = [&](bool enabled) {
                Json setting{{"provider", "example/snodec"}, {"enabled", enabled}};
                if (event == "pair") {
                    setting["repo"] = repo;
                }
                commandFixture(s, event == "pair" ? "automatic-rebuild" : "downstream-rebuilds", setting);
            };
            if (event != "publish") {
                toggle(false);
            }
            admitFixture(s, "snodec", "v7.0.2", 'c');
            s.drain();
            if (event != "publish") {
                for (auto [id, attempt] : prior) {
                    CHECK_EQ(*s.state.get<Item>(id).attempt_id, attempt);
                }
                toggle(true);
                s.drain();
            }
            for (const auto& n : s.state.nodes) {
                if (n->package.name == name) {
                    const auto& rel = s.state.get<Release>(n->item.release_id);
                    const bool eligible = Version::parse("7.0.2")->satisfies(rel.declaration->at("depends_on")[0].at("version"));
                    const bool moved = prior.at(n->item.id) != *n->item.attempt_id;
                    if (!rel.check_number) {
                        changed += eligible;
                        same += !eligible;
                        stable += moved;
                    } else {
                        checkCount += moved;
                    }
                    const auto* dep = n->current->bound.front().producer;
                    CHECK_EQ(s.state.get<Release>(dep->item.release_id).version, moved ? "7.0.2" : "7.0.1");
                }
            }
        }
        CHECK_EQ(stable, changed);
        CHECK_EQ(checkCount, 0);
        std::cout << name << " " << version << " mode=" << event << " newerCheck=" << newer << " independentTargets=" << count
                  << " inRangeChanged=" << changed << " excluded=" << same << " actualStable=" << stable << " actualCheck=" << checkCount
                  << std::endl;
    }

    void reload(Scenario& s) {
        // The store loads the separate edge relation after indexing durable rows.
        std::vector<Pair> edges;
        for (const auto& consumer : s.state.nodes) {
            for (const auto* producer : consumer->dependencies) {
                edges.emplace_back(consumer->item.id, producer->item.id);
            }
        }

        auto durable = std::move(s.state.tables);
        std::destroy_at(&s.state);
        std::construct_at(&s.state);
        const auto install = [&](const auto& rows) {
            for (const auto& [key, record] : rows) {
                using R = typename std::decay_t<decltype(record)>::Row;
                static_cast<R&>(std::get<Rows<R>>(s.state.tables)[key]) = static_cast<const R&>(record);
            }
        };
        std::apply(
            [&](const auto&... rows) {
                (install(rows), ...);
            },
            durable);
        s.state.object<Control>(controlName).version = 31;
        s.state.index();
        for (auto edge : edges) {
            s.state.link(edge, true);
        }

        Changes cut(s.state);
        s.scheduler.recover(cut, s.now);
        cut.finish(s.now);
        cut.apply(s.state);
    }

    enum class Cut { Claimed, Terminal, Queued, Reserved, Sent, Uncertain, Rejected };

    void legacyWriter(bool isCheck, bool mixed, bool declined, Cut cut) {
        Scenario s(2, 30);
        s.add("a", {});
        if (mixed) {
            s.add("b", {});
        }
        s.load();
        s.build(1);
        if (mixed) {
            s.build(2);
        }
        s.now += 31;
        s.turn();
        const Id first = mixed ? 3 : 2;
        const auto frozen = s.op(first);
        const auto retry = [&] {
            return s
                .apply([&](Changes& tx) {
                    return s.scheduler.action(tx, "retry", {{"publication", frozen.at("operation")}}, "operator");
                })
                .code;
        };
        const auto handoff = [&](Id id) {
            return s
                .apply([&](Changes& tx) {
                    return s.scheduler.handoff(tx, id);
                })
                .code;
        };
        const auto convert = [&] {
            s.state.object<Release>(1).check_number = isCheck;
            reload(s);
        };

        for (Id n = 1; n <= 4; ++n) {
            const Id aid = first + n - 1;
            CHECK_EQ(s.op(aid), frozen);
            if (declined) {
                for (int d = 1; d <= 4; ++d) {
                    CHECK_EQ(handoff(aid), 200);
                    s.apply([&](Changes& tx) {
                        return s.scheduler.dispatchFailed(tx, aid, 422, s.now);
                    });
                    s.now += 1 << d;
                }
                const auto& a = s.state.get<Attempt>(aid);
                CHECK(!a.run_id && !a.claimed_at && !a.uncertain && a.outcome == Outcome::Failed);
            } else {
                CHECK_EQ(handoff(aid), 200);
                const auto plan = s.claim(aid);
                if (n == 4 && (cut == Cut::Claimed || cut == Cut::Rejected)) {
                    convert();
                }
                if (n == 4 && cut == Cut::Rejected) {
                    s.report(aid, s.publicationResult(plan, "a", "artifact-invalid"));
                } else {
                    s.report(aid, {{"outcome", "failed"}, {"failure", "writer-failure"}, {"reason", "signing error"}});
                }
                s.complete(aid);
            }
            s.now += 60 * n;
            s.turn();
        }
        if (mixed && cut == Cut::Terminal) {
            const auto& writer = s.state.rows<WriterStateChange>().rbegin()->second;
            CHECK_EQ(writer.attempt_id, first + 3);
            CHECK_EQ(writer.document_id, s.state.get<Publication>(1).document_id);
            const Waves waves(s.state);
            const Changes view(s.state);
            for (Id item : {1, 2}) {
                const auto& last = *s.state.byId.at(item)->history.back();
                CHECK_EQ(last.disposition, "publication failed");
                CHECK_EQ(view.parents<StateParent>(last.id), std::set<Id>{item});
                CHECK_EQ(waves.itemStates.at(last.id), waves.attempts.at(item));
            }
        }

        const Id manual = first + 4;
        if (cut == Cut::Queued || cut == Cut::Reserved || cut == Cut::Sent || cut == Cut::Uncertain) {
            CHECK_EQ(retry(), 200);
            if (cut != Cut::Queued) {
                s.turn();
                CHECK_EQ(s.op(manual), frozen);
                CHECK(s.state.get<Attempt>(manual).event_id);
                if (cut != Cut::Reserved) {
                    CHECK_EQ(handoff(manual), 200);
                    if (cut == Cut::Uncertain) {
                        s.apply([&](Changes& tx) {
                            return s.scheduler.dispatchFailed(tx, manual, 503, s.now);
                        });
                    }
                }
            }
        }
        convert();
        const auto status = [&] {
            return s.state.get<Publication>(1).status;
        };
        if (cut == Cut::Sent || cut == Cut::Uncertain) {
            CHECK_EQ(status(), PublicationStatus::Active);
            CHECK_EQ(s.state.slots, 1U);
            CHECK_EQ(handoff(manual), cut == Cut::Sent ? 409 : 200);
            s.publish(manual);
        } else if (cut == Cut::Reserved || cut == Cut::Queued) {
            CHECK_EQ(status(), PublicationStatus::Ineligible);
            CHECK_EQ(s.state.slots, 0U);
            if (cut == Cut::Reserved) {
                CHECK_EQ(handoff(manual), 409);
                CHECK_EQ(s.state.get<Attempt>(manual).run_state, RunState::Superseded);
            }
        } else if (cut == Cut::Rejected) {
            CHECK_EQ(status(), PublicationStatus::Published);
            CHECK_EQ(s.state.get<Item>(1).state, ItemState::Failed);
            CHECK_EQ(s.state.get<PlanItem>({1, 0}).result, PublicationItemResult::Rejected);
        } else {
            CHECK_EQ(status(), PublicationStatus::Failed);
            CHECK(!s.state.get<Publication>(1).reason.empty());
        }

        for (int pass = 0; pass < 2; ++pass) {
            s.now += 10000;
            reload(s);
            s.turn();
            CHECK_EQ(s.op(first), frozen);
            if (isCheck) {
                CHECK_EQ(retry(), 400);
                if (status() != PublicationStatus::Published) {
                    CHECK_EQ(s.state.get<Item>(1).state, ItemState::Archived);
                    if (mixed && pass == 0) {
                        CHECK_EQ(s.state.rows<Publication>().size(), 2U);
                        const auto& plan = s.state.rows<Publication>().at(2).plan;
                        CHECK_EQ(plan.size(), 1U);
                        CHECK_EQ(plan.front()->id, 2U);
                        s.publish(*s.state.open.begin());
                    }
                }
                if (mixed) {
                    CHECK_EQ(s.state.get<Item>(2).state, ItemState::Published);
                }
                CHECK(s.state.open.empty() && s.state.rows<Mark>().empty());
                for (const auto& [id, wave] : s.state.rows<WaveEvent>()) {
                    CHECK(wave.settled_at);
                }
            } else {
                CHECK_EQ(s.state.get<Item>(1).disposition, Disposition::PublicationFailed);
                CHECK_EQ(s.state.rows<Publication>().size(), 1U);
            }
        }
        if (!isCheck) {
            CHECK_EQ(retry(), 200);
            s.turn();
            CHECK_EQ(s.op(manual), frozen);
            s.publish(manual);
        }
    }

    void concurrentExpiry(bool legacyPlan, bool earlier) {
        Scenario s(3, 0);
        s.add("a", {});
        s.add("b", {});
        s.tags.clear();
        s.load();
        admitFixture(s, "a", "v1.0.0", 'a');
        s.build(1);
        const Id expired = earlier ? 5 : 6;
        const Id writer = earlier ? 6 : 5;
        const auto built = *s.state.byId.at(1)->history.back();
        for (Id n = 1; n <= 4; ++n) {
            const auto aid = n == 4 ? writer : n + 1;
            s.claim(aid);
            if (n == (earlier ? 3 : 4)) {
                admitFixture(s, "b", "v1.0.0", 'b');
            }
            if (n == 4) {
                if (legacyPlan) {
                    s.state.object<Release>(1).check_number = 1;
                    reload(s);
                }
            }
            s.report(aid, {{"outcome", "failed"}, {"failure", "writer-failure"}, {"reason", "signing error"}});
            s.now += n == 4 ? s.options.queue + 1 : 60 * n;
            s.turn();
        }
        CHECK_EQ(s.state.get<Publication>(1).status, PublicationStatus::Failed);
        const auto& original = s.state.get<Item>(1);
        CHECK_EQ(original.state, legacyPlan ? ItemState::Archived : ItemState::Built);
        CHECK_EQ(original.disposition, legacyPlan ? Disposition::None : Disposition::PublicationFailed);
        CHECK_EQ(s.state.get<Attempt>(expired).run_state, RunState::Superseded);
        CHECK_EQ(s.state.get<Item>(2).attempt_id, 7U);
        const auto* change = s.state.byId.at(2)->history.back();
        const Changes committed(s.state);
        CHECK_EQ(change->attempt_id, 7U);
        CHECK_EQ(committed.parents<StateParent>(change->id), std::set<Id>{7});
        CHECK_EQ(s.state.rows<Attempt>().at(7).parents, std::set<Id>{expired});
        CHECK_EQ(s.op(expired), s.op(7));
        const WriterStateChange failure = s.state.rows<WriterStateChange>().rbegin()->second;
        CHECK_EQ(failure.attempt_id, writer);
        CHECK_EQ(failure.document_id, s.state.get<Publication>(1).document_id);
        CHECK_EQ(failure.state, "failed");
        CHECK(!failure.event_id);
        const ItemStateChange member = *s.state.byId.at(1)->history.back();
        CHECK_EQ(committed.parents<StateParent>(member.id), std::set<Id>{1});
        const Waves waves(s.state);
        CHECK_EQ(waves.itemStates.at(member.id), waves.attempts.at(1));
        CHECK_EQ(waves.itemStates.at(change->id), waves.attempts.at(expired));
        CHECK_EQ(waves.attempts.at(7), waves.attempts.at(expired));
        CHECK(waves.attempts.at(7) != waves.attempts.at(writer));
        CHECK(s.state.rows<Selection>().empty());
        reload(s);
        CHECK_EQ(s.state.get<ItemStateChange>(built.id), built);
        CHECK_EQ(s.state.get<ItemStateChange>(member.id), member);
        CHECK_EQ(s.state.get<WriterStateChange>(failure.id), failure);
        s.drain();
        reload(s);
        s.turn();
        CHECK_EQ(s.state.get<Item>(2).state, ItemState::Published);
        CHECK_EQ(s.state.rows<Publication>().size(), 2U);
    }

    void restoreExpiry() {
        Scenario s(3, 0);
        s.add("a", {});
        s.load();
        s.drain();
        admitFixture(s, "a", "v2.0.0", 'b');
        s.drain();
        admitFixture(s, "a", "v3.0.0", 'c');
        commandFixture(s, "restore", {{"target", s.op(2).at("operation")}});
        s.turn();
        reload(s);
        CHECK_EQ(s.state.get<Restore>(1).status, RestoreStatus::Waiting);

        s.now += s.options.queue + 1;
        s.turn();
        CHECK_EQ(s.state.get<Restore>(1).status, RestoreStatus::Waiting);
        CHECK_EQ(s.state.get<Attempt>(5).run_state, RunState::Superseded);
        CHECK_EQ(s.state.rows<Attempt>().at(6).parents, std::set<Id>{5});
        CHECK_EQ(s.op(6), s.op(5));
        s.build(6);
        reload(s);
        CHECK_EQ(s.state.get<Restore>(1).status, RestoreStatus::Active);
        admitFixture(s, "a", "v4.0.0", 'd');
        const auto enrollment = *s.state.byId.at(4)->history.back();
        CHECK_EQ(s.state.get<Item>(4).state, ItemState::Enrolled);
        CHECK(!s.state.get<Item>(4).attempt_id);
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.action(tx, "dispatch-paused", {{"paused", false}}, "operator");
                  }).code,
                 400);

        for (Id n = 1; n <= 4; ++n) {
            const Id aid = 6 + n;
            CHECK_EQ(s.state.open, std::set<Id>{aid});
            s.claim(aid);
            s.report(aid, {{"outcome", "failed"}, {"failure", "writer-failure"}, {"reason", "signing error"}});
            s.now += 60 * n;
            s.turn();
        }
        reload(s);
        CHECK_EQ(s.state.get<Restore>(1).status, RestoreStatus::Failed);
        const auto& failure = s.state.rows<WriterStateChange>().rbegin()->second;
        CHECK_EQ(failure.document_id, s.state.get<Restore>(1).document_id);
        CHECK_EQ(failure.attempt_id, 10U);
        CHECK(!failure.event_id);
        CHECK_EQ(s.state.get<ItemStateChange>(enrollment.id), enrollment);
        CHECK(!s.state.get<Item>(4).attempt_id);
        commandFixture(s, "dispatch-paused", {{"paused", false}});
        s.turn();
        CHECK(s.state.get<Item>(4).attempt_id);
    }

    void unsettledLegacyWriter() {
        Scenario s(2, 0);
        s.add("a", {});
        s.load();
        s.build(1);
        const auto original = s.op(2);
        s.claim(2);
        s.state.object<Release>(1).check_number = 1;
        reload(s);
        s.complete(2);
        s.now += s.options.grace + 1;
        s.turn();

        for (Id n = 2; n <= 5; ++n) {
            const Id aid = n + 1;
            CHECK_EQ(s.op(aid), original);
            s.claim(aid);
            s.report(aid, {{"outcome", "failed"}, {"failure", "writer-failure"}, {"reason", "signing error"}});
            s.now += 60 * n;
            s.turn();
            reload(s);
            CHECK_EQ(s.state.writerRun, aid + 1);
            CHECK_EQ(s.state.rows<Attempt>().at(aid + 1).parents, std::set<Id>{aid});
            CHECK_EQ(s.state.rows<Publication>().size(), 1U);
        }
        CHECK_EQ(s.op(7), original);
        CHECK_EQ(s.state.get<Attempt>(7).number, 6U);
        s.publish(7);
        CHECK_EQ(s.state.get<Publication>(1).status, PublicationStatus::Published);
        CHECK_EQ(s.state.rows<Output>().size(), 1U);
    }

    void stableSelections(bool replace) {
        Scenario s(6, 0);
        s.add("sdk", {});
        s.add("tools", {});
        s.load();
        s.drain();
        commandFixture(s, "dispatch-paused", {{"paused", true}});
        s.add("client", {"sdk", "tools"});
        s.load();
        const Id event = *s.state.get<Item>(3).pending_event_id;
        const auto expect = [&](Id id, const Text& package, Id producer, Id output, Id origin) {
            const auto& record = s.state.get<Selection>(id);
            CHECK_EQ(record.item_id, 3U);
            CHECK_EQ(record.prerequisite, package);
            CHECK_EQ(record.producer_id.value_or(0), producer);
            CHECK_EQ(record.output_id.value_or(0), output);
            CHECK_EQ(record.event_id.value_or(0), origin);
            const auto parents = Changes(s.state).parents<SelectionParent>(id);
            if (origin) {
                CHECK(parents.empty());
            } else {
                CHECK_EQ(parents, std::set<Id>{*s.state.get<Item>(3).attempt_id});
            }
        };
        const auto quiet = [&] {
            const auto count = s.state.rows<Selection>().size();
            const auto states = s.state.rows<ItemStateChange>().size();
            for (unsigned n = 0; n < 3; ++n) {
                Changes idle(s.state);
                s.scheduler.turn(idle, s.now);
                idle.finish(s.now);
                CHECK(!idle.changed());
                CHECK(persistence::statements(idle).empty());
            }
            CHECK_EQ(s.state.rows<Selection>().size(), count);
            CHECK_EQ(s.state.rows<ItemStateChange>().size(), states);
        };
        expect(1, "sdk", 1, 1, event);
        expect(2, "tools", 2, 2, event);
        quiet();
        const auto pub = s.state.rows<Publication>().rbegin()->first;
        Id record = 2;
        for (Id output : {2, 1}) {
            for (bool mark : {true, false}) {
                Changes edit(s.state);
                if (mark) {
                    edit.put(Mark{output, pub});
                } else {
                    edit.erase<Mark>(output);
                }
                edit.apply(s.state);
                s.turn();
                expect(++record, output == 2 ? "tools" : "sdk", output, mark ? 0 : output, event);
                CHECK_EQ(s.state.get<Item>(3).disposition, mark ? Disposition::Blocked : Disposition::Queued);
                CHECK_EQ(s.state.rows<Selection>().size(), record);
                CHECK_EQ(s.state.byId.at(3)->selections.at(output == 2 ? "sdk" : "tools")->output_id.value(), 3 - output);
                quiet();
            }
        }
        reload(s);
        s.turn();
        CHECK_EQ(s.state.rows<Selection>().size(), 6U);
        if (replace) {
            const Id cutoff = s.state.pass();
            CHECK_EQ(s.apply([&](Changes& tx) {
                          return s.scheduler.admit(tx, "example/sdk", "v2.0.0", Text(40, 'd'));
                      }).code,
                     200);
            CHECK_EQ(s.state.get<Item>(4).eligible, cutoff + 1);
            CHECK_EQ(s.state.byId.at(3)->selections.at("sdk")->output_id, 1U);
            s.turn();
            expect(7, "sdk", 0, 0, event);
            expect(8, "sdk", 4, 0, event);
            CHECK(s.state.byId.at(3)->waiting);
            commandFixture(s, "dispatch-paused", {{"paused", false}});
            s.build(*s.state.get<Item>(4).attempt_id);
            CHECK_EQ(s.state.open.size(), 1U);
            commandFixture(s, "dispatch-paused", {{"paused", true}});
            s.publish(*s.state.open.begin());
            expect(9, "sdk", 4, 3, event);
            CHECK_EQ(s.state.byId.at(3)->selections.at("tools")->id, 4U);
            quiet();
        }
        commandFixture(s, "dispatch-paused", {{"paused", false}});
        const Id last = replace ? 11 : 8;
        expect(last - 1, "sdk", 0, 0, 0);
        expect(last, "tools", 0, 0, 0);
        CHECK_EQ(s.state.rows<Selection>().size(), last);

        const auto& client = *s.state.byId.at(3);
        CHECK_EQ(client.item.state, ItemState::Processing);
        CHECK_EQ(client.current->bound.size(), 2U);
        std::map<Text, Id> actual;
        for (const auto& [output, producer] : client.current->bound) {
            actual.emplace(producer->package.name, output->id);
        }
        CHECK_EQ(actual, (std::map<Text, Id>{{"sdk", replace ? 3U : 1U}, {"tools", 2U}}));
        const auto frozen = s.op(*client.item.attempt_id);
        s.drain();
        reload(s);
        s.turn();
        CHECK_EQ(s.state.get<Item>(3).state, ItemState::Published);
        CHECK_EQ(s.op(*s.state.get<Item>(3).attempt_id), frozen);
        std::cout << "two-input Stable selections " << s.state.rows<Selection>().size() << " replacement=" << replace << std::endl;
    }

    // Compare the scheduler's decisions by target, independent of allocated database IDs.
    Json stagedGraph(bool first, bool reciprocal, bool checkConsumer, int stable, bool higher) {
        Scenario s(5, 0);
        s.add("provider", reciprocal ? std::vector<Text>{"consumer"} : std::vector<Text>{});
        s.add("consumer", {"provider"});
        s.tags.clear();
        s.load();
        const auto addStable = [&] {
            if (stable) {
                admitFixture(s, "provider", "v1.0.0", 'a');
                if (stable == 1) {
                    s.drain();
                }
            }
        };
        Id checkId{};
        const auto addCheck = [&] {
            if (higher) {
                admitFixture(s, "provider", "check/v3.0.0", 'b');
                checkId = s.state.rows<Item>().rbegin()->first;
            }
        };
        if (first) {
            addStable();
            addCheck();
        }
        const auto before = s.state.pass();
        CHECK_EQ(s.apply([&](Changes& tx) {
                      return s.scheduler.admit(tx, "example/consumer", checkConsumer ? "check/v1.0.0" : "v1.0.0", Text(40, 'c'));
                  }).code,
                 200);
        const auto id = s.state.rows<Item>().rbegin()->first;
        CHECK_EQ(s.state.get<Item>(id).eligible, before + 1);
        CHECK(!s.state.get<Item>(id).attempt_id);
        s.turn();
        if (!first) {
            addStable();
            addCheck();
        }

        const auto observe = [&] {
            const auto& node = *s.state.byId.at(id);
            const auto& item = node.item;
            Json snapshot{{"target", item.target_id},
                          {"eligible", item.eligible <= s.state.pass()},
                          {"state", label(item.state)},
                          {"disposition", label(item.disposition)},
                          {"reason", item.reason},
                          {"blocker", node.blocker},
                          {"waiting", node.waiting},
                          {"pending", item.pending_event_id.has_value()},
                          {"edges", node.dependencies.size()}};
            for (const auto* dependency : node.dependencies) {
                CHECK_EQ(s.state.get<Release>(dependency->item.release_id).check_number, 0U);
            }
            for (const auto& [key, chosen] : node.selections) {
                snapshot[key] = Json::array({chosen->producer_id.value_or(0), chosen->output_id.value_or(0)});
            }
            if (node.current) {
                for (auto binding : node.current->bound) {
                    snapshot["inputs"].push_back(binding.output->id);
                }
            }

            return snapshot;
        };
        const auto reference = observe();
        if (higher) {
            Changes historical(s.state);
            historical.links[{id, checkId}] = true;
            historical.apply(s.state);
        }
        reload(s);
        s.turn();
        CHECK_EQ(observe(), reference);
        if (higher) {
            const auto& tag = s.state.get<Item>(checkId);
            if (tag.state == ItemState::Processing) {
                const auto aid = *tag.attempt_id;
                s.claim(aid);
                s.report(aid, {{"outcome", "failed"}, {"reason", "compile"}});
            }
        }
        reload(s);
        s.turn();
        CHECK_EQ(observe(), reference);

        return reference;
    }

    void graphProbe(bool first, bool cycle, bool includeCheck, bool usable) {
        Scenario s(4, 0);
        s.add("provider", cycle ? std::vector<Text>{"consumer"} : std::vector<Text>{});
        s.add("consumer", {"provider"});
        s.tags.clear();
        s.load();
        if (usable) {
            admitFixture(s, "provider", "v1.0.0", 'a');
            s.drain();
        }
        if (first && includeCheck) {
            admitFixture(s, "provider", "check/v2.0.0", 'b');
        }
        admitFixture(s, "consumer", "v1.0.0", 'c');
        if (!first && includeCheck) {
            admitFixture(s, "provider", "check/v2.0.0", 'b');
        }
        for (const auto& n : s.state.nodes) {
            if (n->package.name == "consumer") {
                CHECK_EQ(n->dependencies.size(), usable ? 1U : 0U);
                CHECK(!n->waiting);
                CHECK_EQ(n->item.state, usable ? ItemState::Processing : ItemState::Enrolled);
                CHECK(n->item.reason != "cycle");
                std::cout << "consumer providerFirst=" << first << " cycleDecl=" << cycle << " check=" << includeCheck
                          << " stable=" << usable << " edges=" << n->dependencies.size() << " waiting=" << n->waiting
                          << " state=" << label(n->item.state) << " reason=" << n->item.reason << std::endl;
            }
        }
    }

    void restoreProbe(bool includeCheck) {
        Scenario s(2, 0);
        s.add("lib", {});
        s.load();
        s.drain();
        legacy(s, "lib", "1.0.0", false);
        s.drain();
        const auto point = s.op(includeCheck ? 4 : 2).at("operation");
        commandFixture(s, "restore", {{"target", point}});
        const auto plan = s.claim(5);
        s.report(5, {{"outcome", "restored"}, {"commit", plan.at("commit")}, {"target", plan.at("target")}});
        const auto& item = s.state.get<Item>(2);
        std::cout << "restore includesCheck=" << includeCheck << " effective=" << s.state.get<Output>(2).effective
                  << " state=" << label(item.state);
        commandFixture(s, "dispatch-paused", {{"paused", false}});
        std::cout << " afterResumePublications=" << s.state.rows<Publication>().size() << " open=" << s.state.open.size() << std::endl;
        commandFixture(s, "dispatch-paused", {{"paused", false}});
        CHECK_EQ(s.state.get<Output>(2).effective, includeCheck);
        CHECK_EQ(item.state, includeCheck ? ItemState::Published : ItemState::Archived);
        CHECK_EQ(s.state.rows<Publication>().size(), 2U);
        CHECK(s.state.open.empty());
    }
    void independentInputs() {
        Scenario s(3, 0);
        s.add("a", {});
        s.add("b", {"a"});
        s.add("c", {"b"});
        s.tags.clear();
        s.load();
        admitFixture(s, "c", "check/v1.0.0", 'd');
        CHECK_EQ(s.state.get<Item>(1).disposition, Disposition::Blocked);
        admitFixture(s, "a", "v1.0.0", 'a');
        admitFixture(s, "b", "v1.0.0", 'b');
        s.build(1);
        s.publish(2);
        s.build(3);
        s.publish(4);
        const auto first = s.claim(5);
        CHECK_EQ(first.at("closure").size(), 2U);
        s.report(5, {{"outcome", "failed"}, {"reason", "compile"}});
        commandFixture(s, "dispatch-paused", {{"paused", true}});
        commandFixture(s, "retry", {{"item", "c/1.0.0+check.1/native"}});
        CHECK_EQ(s.state.rows<Attempt>().size(), 5U);
        commandFixture(s, "dispatch-paused", {{"paused", false}});
        CHECK_EQ(s.op(6).at("body"), s.op(5).at("body"));
        s.build(6);
        CHECK_EQ(s.state.get<Item>(1).state, ItemState::Passed);
        CHECK_EQ(s.state.rows<Output>().size(), 2U);
        admitFixture(s, "a", "v2.0.0", 'e');
        s.drain();
        CHECK_EQ(*s.state.get<Item>(1).attempt_id, 6U);
        CHECK_EQ(s.state.rows<Output>().size(), 4U);
    }

    // Export only committed reader inputs. The client test compares its saved
    // forecasts with later reservations and frozen requests, one writer at a time.
    void forecastCases() {
        const auto snapshot = [](const Scenario& s) {
            Json rows;
            ownerView(s.state, nullptr, rows);
            rows.update(persistence::rowSnapshot(s.state, Waves(s.state)));
            rows.update(
                {{"run", "fixture"}, {"version", 1}, {"generated_at", s.now}, {"discovery_ready", true}, {"capacity", s.options.slots}});

            return rows;
        };
        Json cases;
        for (const Text name : {"poll",
                                "chain",
                                "long",
                                "diamond",
                                "unequal",
                                "failed",
                                "pair",
                                "provider",
                                "version",
                                "older",
                                "shared",
                                "checks",
                                "targets",
                                "mutual",
                                "apk",
                                "ipk"}) {
            Scenario s(12, 0);
            s.add("aaa", name == "mutual" ? std::vector<Text>{"bbb"} : std::vector<Text>{});
            s.add("bbb", {"aaa"});
            if (name == "ipk" || name == "apk") {
                s.target["family"] = name;
                for (auto& declaration : s.declarations) {
                    declaration["build"]["openwrt"] = "ci/openwrt.sh";
                }
                s.declarations["example/bbb"]["build"]["openwrt_register"] = "ci/register.sh";
            } else if (name == "targets") {
                for (auto& declaration : s.declarations) {
                    declaration["targets"].push_back("other");
                }
            } else if (name == "shared") {
                s.add("xxx", {});
                s.add("ccc", {"bbb", "xxx"});
            } else if (name == "diamond" || name == "failed" || name == "unequal") {
                s.add("ccc", {"aaa"});
                if (name == "unequal") {
                    s.add("ddd", {"ccc"});
                }
                s.add("eee", {"bbb", name == "unequal" ? "ddd" : "ccc"});
            } else if (name == "long") {
                Text prior = "bbb";
                for (int k = 0; k < 8; ++k) {
                    const auto next = "lib" + std::to_string(k);
                    s.add(next, {prior});
                    prior = next;
                }
            } else if (name == "chain" || name == "poll" || name == "pair" || name == "provider") {
                s.add("ccc", {"bbb"});
            }

            if (name == "targets") {
                auto other = s.target;
                other["id"] = "other";
                CHECK_EQ(s.apply([&](Changes& tx) {
                              return s.scheduler.declarations(
                                  tx, {Text(40, 'a'), {{"native", s.target}, {"other", other}}, s.declarations, s.tags});
                          }).code,
                         200);
                s.turn();
            } else {
                s.load();
            }

            auto& series = cases[name];
            if (name == "mutual" || name == "apk" || name == "ipk") {
                series.push_back(snapshot(s));
            } else {
                s.drain();
                if (!s.state.open.empty()) {
                    s.drain();
                }
                CHECK(s.state.open.empty());
                if (name == "pair") {
                    commandFixture(s, "automatic-rebuild", {{"repo", "example/bbb"}, {"provider", "example/aaa"}, {"enabled", false}});
                } else if (name == "provider") {
                    commandFixture(s, "downstream-rebuilds", {{"provider", "example/aaa"}, {"enabled", false}});
                } else if (name == "older") {
                    admitFixture(s, "bbb", "v2.0.0", 'e');
                    s.drain();
                } else if (name == "checks") {
                    legacy(s, "bbb", "2.0.0", false);
                    admitFixture(s, "bbb", "check/v3.0.0", 'f');
                    s.drain();
                }

                if (name == "version") {
                    admitFixture(s, "aaa", "v2.0.0", 'c');
                } else {
                    commandFixture(s, "rebuild", {{"item", "aaa/1.0.0/native"}});
                }
                if (name == "shared") {
                    commandFixture(s, "rebuild", {{"item", "xxx/1.0.0/native"}});
                }
                if (name == "poll") {
                    const Id aid = *s.state.open.begin();
                    s.claim(aid);
                    const auto observe = [&] {
                        s.now += 15;
                        CHECK_EQ(s.apply([&](Changes& tx) {
                                      return s.scheduler.observed(tx, aid, {{"id", aid + 100}, {"status", "in_progress"}}, s.now);
                                  }).code,
                                 200);
                    };
                    observe();
                    cases["polling"] = snapshot(s);
                    Json changes = Json::object();
                    s.changedRows = &changes;
                    observe();
                    s.changedRows = nullptr;
                    cases["observation"] = changes;
                    s.report(aid, {{"outcome", "failed"}, {"reason", "compile"}});
                    commandFixture(s, "retry", {{"item", "aaa/1.0.0/native"}});
                }
                series.push_back(snapshot(s));
                for (unsigned pass = 0; pass < 40 && !s.state.open.empty(); ++pass) {
                    const Id id = *s.state.open.begin();
                    const auto& doc = *s.state.rows<Attempt>().at(id).document;
                    if (doc.request) {
                        if (name == "failed" && doc.request->item_id == 2) {
                            s.claim(id);
                            s.report(id, {{"outcome", "failed"}, {"reason", "compile"}});
                        } else {
                            s.build(id);
                        }
                    } else {
                        s.publish(id);
                    }
                    series.push_back(snapshot(s));
                }
                CHECK(s.state.open.empty());
            }
        }
        std::cout << cases.dump() << std::endl;
    }
} // namespace

int schedulerTests() {
    restoreExpiry();
    unsettledLegacyWriter();
    for (bool earlier : {false, true}) {
        concurrentExpiry(false, earlier);
        concurrentExpiry(true, earlier);
    }
    for (bool first : {true, false}) {
        stableSelections(first);
        for (bool reciprocal : {false, true}) {
            for (bool consumer : {false, true}) {
                for (int stable : {0, 1, 2}) {
                    const auto baseline = stagedGraph(first, reciprocal, consumer, stable, false);
                    const auto higher = stagedGraph(first, reciprocal, consumer, stable, true);
                    CHECK_EQ(higher, baseline);
                }
            }
        }
    }
    for (bool mixed : {false, true}) {
        for (auto cut : {Cut::Terminal, Cut::Claimed, Cut::Rejected}) {
            legacyWriter(true, mixed, false, cut);
        }
        for (bool declined : {false, true}) {
            for (auto cut : {Cut::Queued, Cut::Reserved, Cut::Sent, Cut::Uncertain}) {
                legacyWriter(true, mixed, declined, cut);
            }
        }
    }
    legacyWriter(false, true, false, Cut::Terminal);

    displacement("mqttsuite", "1.5.0", 40, "publish", false);
    displacement("snode.c-idp", "2.3.0", 26, "publish", false);
    displacement("mqttsuite", "1.5.0", 3, "publish", true);
    displacement("mqttsuite", "1.5.0", 3, "provider", false);
    displacement("snode.c-idp", "2.3.0", 3, "pair", true);
    for (bool first : {true, false}) {
        for (bool include : {true, false}) {
            graphProbe(first, false, include, false);
            graphProbe(first, true, include, false);
            graphProbe(first, false, include, true);
        }
    }
    restoreProbe(true);
    restoreProbe(false);
    independentInputs();
    Scenario graph(2, 0);
    graph.add("consumer", {"left", "right"});
    graph.add("left", {});
    graph.add("right", {});
    graph.target["distribution_label"] = "Example Linux";
    graph.target["distribution_browse_path"] = "other/system";
    graph.load();
    CHECK(!Json::parse(graph.op(1).at("body").get<Text>()).at("target").contains("distribution_label"));
    CHECK(!Json::parse(graph.op(1).at("body").get<Text>()).at("target").contains("distribution_browse_path"));
    const auto browsingOnly = [&graph] {
        auto expected = graph.state.tables;
        char commit = 'b';
        for (const Text path : {"mirror/next", "", "other/system"}) {
            if (path.empty()) {
                graph.target.erase("distribution_browse_path");
            } else {
                graph.target["distribution_browse_path"] = path;
            }

            Json delta;
            graph.changedRows = &delta;
            graph.load(commit++);
            graph.changedRows = nullptr;
            CHECK_EQ(delta.size(), 1U);
            CHECK_EQ(delta.at("targets").size(), 1U);
            CHECK_EQ(delta.at("targets").front().at(1).at("environment"), graph.target);
            std::get<Rows<Target>>(expected) = graph.state.rows<Target>();
            CHECK_EQ(graph.state.tables, expected);
        }
    };
    browsingOnly();
    CHECK_EQ(graph.state.rows<Request>().size(), 2U);
    graph.build(1);
    graph.publish(3);
    CHECK_EQ(graph.state.rows<Request>().size(), 2U);
    graph.build(2);
    graph.publish(4);
    CHECK_EQ(graph.state.rows<Request>().size(), 3U);
    graph.build(5);
    graph.publish(6);
    browsingOnly();
    const auto history = itemHistory(graph.state, "consumer/1.0.0/native").at("attempts");
    CHECK_EQ(history.size(), 1U);
    std::set<Text> inputs;
    for (const auto& bound : history.at(0).at("bindings")) {
        inputs.insert(bound.at("package").get<Text>());
        CHECK_EQ(bound.at("revision"), 1);
    }
    CHECK_EQ(inputs, (std::set<Text>{"left", "right"}));
    const auto committed = graph.state.tables;
    graph.turn();
    graph.turn();
    CHECK_EQ(graph.state.tables, committed);
    graph.target["distribution_label"] = "Renamed distribution";
    graph.load();
    CHECK_EQ(graph.state.rows<Item>(), std::get<Rows<Item>>(committed));
    CHECK_EQ(graph.state.rows<Request>().size(), 3U);
    const auto snapshot = persistence::rowSnapshot(graph.state, Waves(graph.state));
    CHECK_EQ(snapshot.at("rows").at("targets").front().at(1).at("environment").at("distribution_label"), "Renamed distribution");
    graph.target["runner"] = "new-host";
    graph.load();
    CHECK_EQ(graph.state.rows<Item>(), std::get<Rows<Item>>(committed));
    graph.target["emulated"] = true;
    graph.load();
    CHECK_EQ(graph.state.rows<Attempt>(), std::get<Rows<Attempt>>(committed));
    CHECK_EQ(graph.state.rows<Request>(), std::get<Rows<Request>>(committed));

    Scenario chain(1, 0);
    chain.add("a", {"b"});
    chain.add("b", {"c"});
    chain.add("c", {"d"});
    chain.add("d", {});
    chain.load();
    CHECK_EQ(chain.waiting().size(), 3U);
    std::ranges::reverse(chain.state.nodes);
    chain.turn();
    CHECK_EQ(chain.waiting().size(), 3U);

    Scenario conflict(3, 0);
    conflict.add("common", {});
    conflict.add("left", {"common"});
    conflict.add("right", {"common"});
    conflict.add("top", {"left", "right"});
    conflict.declarations["example/left"]["depends_on"][0]["version"] = "==1.0.0";
    conflict.declarations["example/right"]["depends_on"][0]["version"] = "==2.0.0";
    conflict.load();
    CHECK_EQ(conflict
                 .apply([&](Changes& tx) {
                     return conflict.scheduler.admit(tx, "example/common", "v2.0.0", std::string(40, 'b'));
                 })
                 .code,
             200);
    conflict.turn();
    for (Id id = 1; id <= conflict.state.rows<Attempt>().size(); ++id) {
        const auto& attempt = conflict.state.rows<Attempt>().at(id);
        if (attempt.document->kind == Kind::Build) {
            conflict.build(id);
        } else {
            conflict.publish(id);
        }
    }
    const auto top = repositoryPage(conflict.state, "example/top").at(0);
    CHECK_EQ(top.at("reason"), "closure conflict");
    CHECK_EQ(conflict.state.get<ItemStateChange>(top.at("state_change")).reason_code.value(), "closure_conflict");
    const auto subject = conflict.state.get<ItemStateChange>(top.at("state_change")).blocking_subject.value();
    CHECK_EQ(subject.size(), 2U);
    for (Id output : subject) {
        CHECK_EQ(conflict.state.rows<Output>().at(output).request->node->package.name, "common");
    }

    const Id low = subject.at(0), high = subject.at(1);
    CHECK(low < high);
    Scenario pair(2, 0);
    for (Id id = 1; id <= high; ++id) {
        std::vector<Text> dependencies;
        if (id == low || id == high) {
            dependencies.push_back("p" + std::to_string(id == low ? high : low));
        }
        pair.add("p" + std::to_string(id), dependencies);
    }
    pair.load();
    for (Id member : {low, high}) {
        const auto& change = *pair.state.byId.at(member)->history.back();
        CHECK_EQ(change.reason_code.value(), "dependency_cycle");
        CHECK_EQ(change.blocking_subject.value(), subject);
    }

    Scenario registration(2, 0);
    registration.target["family"] = "ipk";
    registration.add("library", {});
    registration.add("one", {"library"});
    registration.add("two", {"library"});
    for (auto& [repo, declaration] : registration.declarations.items()) {
        declaration["build"]["openwrt"] = "ci/openwrt.sh";
        if (repo != "example/library") {
            declaration["build"]["openwrt_register"] = "ci/register.sh";
        }
    }
    registration.load();
    for (const auto& node : registration.state.nodes) {
        if (node->package.name != "library") {
            const auto& fact = *node->history.back();
            CHECK_EQ(fact.reason, "dependency lacks openwrt_register");
            CHECK_EQ(fact.reason_code.value(), "missing_openwrt_register");
            CHECK_EQ(registration.state.byId.at(*fact.blocker_id)->package.name, "library");
        }
    }

    Scenario component(2, 0);
    component.add("a", {"b"});
    component.add("b", {"c"});
    component.add("c", {"d"});
    component.add("d", {"a"});
    component.add("leaf", {"a"});
    component.load();
    std::set<Json> representatives;
    for (const auto& node : component.state.nodes) {
        const auto& fact = *node->history.back();
        if (node->package.name == "leaf") {
            CHECK_EQ(fact.reason, "prerequisite failed");
            CHECK_EQ(component.state.byId.at(*fact.blocker_id)->package.name, "a");
        } else {
            CHECK_EQ(fact.reason, "cycle");
            CHECK_EQ(fact.reason_code.value(), "dependency_cycle");
            CHECK_EQ(fact.blocking_subject.value().size(), 4U);
            representatives.insert(fact.blocking_subject.value());
        }
    }
    CHECK_EQ(representatives.size(), 1U);

    Scenario cycles(2, 0);
    cycles.add("consumer", {"left"});
    cycles.add("left", {"right"});
    cycles.add("right", {"left"});
    cycles.add("self", {"self"});
    cycles.load();
    CHECK_EQ(cycles.state.rows<Request>().size(), 0U);
    CHECK_EQ(std::ranges::count_if(cycles.state.rows<Item>() | std::views::values,
                                   [](const Item& item) {
                                       return item.reason == "cycle";
                                   }),
             3);
    CHECK_EQ(std::ranges::count_if(cycles.state.rows<Item>() | std::views::values,
                                   [](const Item& item) {
                                       return item.disposition == Disposition::Blocked;
                                   }),
             4);
    cycles.declarations["example/right"]["tree"] = std::string(40, 'c');
    cycles.declarations["example/right"]["depends_on"] = Json::array();
    cycles.load();
    CHECK(cycles.state.rows<Request>().empty());
    CHECK_EQ(cycles.state.byId.size(), 4U);
    CHECK_EQ(std::ranges::count_if(cycles.state.rows<Item>() | std::views::values,
                                   [](const Item& item) {
                                       return item.reason == "cycle";
                                   }),
             3);
    completedBuildWithoutReport();
    timelineScope();
    prerequisiteWithoutPackage();
    waitingProducerHistory();
    newestFailedPrerequisite();
    waveSnapshots();
    publisherPreservesIndependentCauses();
    catalogDoesNotTakePublicationCause();
    automaticWriterRetryKeepsPerSlotCauses();
    firstPublicationRetryKeepsProducerWave();
    recordedRetryKeepsItsAttachment();
    unsupportedWaveSettles();
    failureAttention();
    replacementPublication();
    newerPublicationSupersedesBlockedItem();
    unsentBuildYieldsSlot();
    quietClosure();
    for (const Text left : {"active", "paused", "canceled"}) {
        for (const Text right : {"active", "paused", "canceled"}) {
            sharedHandoff(left, right, false);
            sharedHandoff(left, right, true);
        }
    }
    waveReservationControls("paused");
    waveReservationControls("canceled");
    canceledUnreportedWriter(false);
    canceledUnreportedWriter(true);
    canceledWaitingRestore();
    writerFence();
    unavailableMembership(true);
    unavailableMembership(false);
    refreshAvailableConsumer();
    automaticRebuilds(false);
    automaticRebuilds(true);
    automaticRebuildTargets();
    providerRebuilds();
    directTriggerAcrossDiamond();
    sharedRefresh(false);
    sharedRefresh(true);
    seededEnrollment();
    admissionCutoff();
    retirementClosure();
    republication("served-digest-changed");
    republication("artifact-expired");
    rollbackMembership();
    rotationReservation(false);
    rotationReservation(true);
    retirementAndPickInOnePass();
    retirementRetry();
    artifactFailures();
    changedTargetDuringBuild();
    return checkResult();
}

int main(int argc, char** argv) {
    int result = 0;
    if (argc == 2 && std::string_view(argv[1]) == "--forecast") {
        forecastCases();
        result = checkResult();
    } else {
        result = schedulerTests();
    }

    return result;
}
