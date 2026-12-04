#include "Check.h"
#include "core/Scheduler.h"
#include "core/Version.h"
#include "persistence/StateSql.h"

#include <algorithm>
#include <set>
#include <stdexcept>

using namespace coreci;

namespace {
    State emptyDatabase() {
        auto rows = Json::object();
        for (const auto& table : persistence::tables()) {
            rows[table.name] = Json::object();
        }
        rows["coreci_schema"]["12"] = {{"version", 12}, {"epoch", "fixture"}, {"paused", 0}};
        return State(std::move(rows));
    }

    struct Scenario {
        Options options;
        Scheduler scheduler;
        State state = emptyDatabase();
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
            state.recover();
        }

        // Recompute prerequisites independently from the declarations and item rows.
        // Only the system under test consumes the stored edge and adjacency indexes.
        void verifyGraph() const {
            const auto& rows = state.rows;
            std::map<Id, std::vector<std::vector<Id>>> alternatives;
            std::set<Id> effective, active, expected, supported;
            std::set<std::pair<Id, Id>> declaredEdges, forward, reverse;
            const auto present = [&](Id oid) {
                return state.row("outputs", oid).at("effective") == 1 && !rows.at("retention_marks").contains(std::to_string(oid));
            };
            for (const auto& output : rows.at("outputs")) {
                if (present(output.at("id")) && std::ranges::all_of(rows.at("frozen_bindings"), [&](const Json& binding) {
                        return binding.at("request_id") != output.at("request_id") || present(binding.at("output_id"));
                    })) {
                    effective.insert(state.row("requests", output.at("request_id")).at("item_id").get<Id>());
                }
            }
            for (const auto& item : rows.at("items")) {
                const auto& rel = state.row("releases", item.at("release_id"));
                const auto& pkg = state.row("packages", rel.at("package_id"));
                const auto& declaration = declarations.at(state.row("repositories", pkg.at("repository_id")).at("name").get<std::string>());
                const Id id = item.at("id");
                if (item.at("state") == "processing" || item.at("state") == "built" || item.at("disposition") == "queued") {
                    active.insert(id);
                }
                const auto family = target.at("family").get<std::string>();
                const bool openwrt = family == "apk" || family == "ipk";
                const auto& hooks = declaration.at("build");
                const bool hasHook = openwrt ? hooks.contains("openwrt") && hooks.contains("openwrt_register") : hooks.contains(family);
                if (Version::parse(rel.at("version").get<std::string>())->satisfies(declaration.at("releases")) && hasHook) {
                    supported.insert(id);
                }
                CHECK(item.at("disposition") != "waiting");
                for (const auto& dependency : declaration.at("depends_on")) {
                    auto& choices = alternatives[id].emplace_back();
                    for (const auto& other : rows.at("items")) {
                        const auto& release = state.row("releases", other.at("release_id"));
                        if (state.row("packages", release.at("package_id")).at("name") == dependency.at("package") &&
                            item.at("target_id") == other.at("target_id") &&
                            Version::parse(release.at("version").get<std::string>())->satisfies(dependency.at("version"))) {
                            declaredEdges.emplace(id, other.at("id").get<Id>());
                            if (other.at("eligible") <= state.pass()) {
                                choices.push_back(other.at("id"));
                            }
                        }
                    }
                }
            }
            for (const auto& node : state.nodes) {
                for (const auto* dependency : node->dependencies) {
                    forward.emplace(node->id, dependency->id);
                }
                for (const auto* dependent : node->dependents) {
                    reverse.emplace(dependent->id, node->id);
                }
            }
            CHECK_EQ(declaredEdges, forward);
            CHECK_EQ(declaredEdges, reverse);
            auto highest = [&](const auto& choices, const auto& includes) {
                std::optional<Version> best;
                for (Id child : choices) {
                    if (includes(child)) {
                        const auto release = state.row("items", child).at("release_id").get<Id>();
                        best = std::max(best, Version::parse(state.row("releases", release).at("version").get<std::string>()));
                    }
                }
                return best;
            };
            std::size_t previous;
            do {
                previous = expected.size();
                for (const auto& item : rows.at("items")) {
                    const Id id = item.at("id");
                    if (item.at("state") == "enrolled" && !active.contains(id) && item.at("eligible") <= state.pass() &&
                        item.at("reason") != "cycle" && supported.contains(id)) {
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
            for (const auto& item : rows.at("items")) {
                const Id id = item.at("id");
                if (item.at("state") == "enrolled" && !expected.contains(id) && supported.contains(id) &&
                    item.at("eligible") <= state.pass() && std::ranges::all_of(alternatives[id], [&](const auto& choices) {
                        return std::ranges::any_of(choices, [&](Id child) {
                            return effective.contains(child);
                        });
                    })) {
                    CHECK_EQ(item.at("disposition"), "queued");
                    CHECK(state.paused() || std::ranges::count_if(rows.at("attempts"), reserved) == options.slots);
                }
            }
        }
        std::set<Id> waiting() const {
            std::set<Id> result;
            for (const auto& node : state.nodes) {
                if (node->waiting) {
                    result.insert(node->id);
                }
            }
            return result;
        }
        void turn() {
            bool changed = true;
            unsigned scans = 0;
            while (changed && scans++ < state.nodes.size() + 10) {
                const auto before = state.rows;
                const auto prior = waiting();
                CHECK_EQ(scheduler.turn(state, now).code, 200);
                changed = before != state.rows || prior != waiting();
            }
            CHECK(!changed);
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
        void load() {
            CHECK_EQ(scheduler.declarations(state, {{"native", target}}, declarations, tags).code, 200);
            turn();
        }
        Json op(Id aid) const {
            const auto& a = state.row("attempts", aid);
            return state.row("documents", a.at("document_id"));
        }
        Json owner(Id aid) const {
            return {{"attempt", state.row("attempts", aid).at("number")}, {"run_id", aid + 100}, {"run_attempt", 1}};
        }
        Json claim(Id aid) {
            const auto doc = op(aid);
            auto result = scheduler.claim(state, doc.at("kind"), doc.at("operation"), owner(aid), now++);
            CHECK_EQ(result.code, 200);
            CHECK_EQ(Json::parse(result.text).at("document_sha256"), sha256(doc.at("body")));
            turn();
            return Json::parse(doc.at("body").get<std::string>());
        }
        void report(Id aid, Json fields) {
            fields.update(owner(aid));
            fields["status"] = "finished";
            const auto doc = op(aid);
            CHECK_EQ(scheduler.report(state, doc.at("kind"), doc.at("operation"), fields, now++).code, 200);
            turn();
            CHECK_EQ(scheduler.report(state, doc.at("kind"), doc.at("operation"), fields, now++).code, 200);
            turn();
        }
        void complete(Id aid) {
            scheduler.observed(state, aid, {{"id", aid + 100}, {"status", "completed"}, {"conclusion", "success"}}, now++);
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
            report(aid,
                   {{"outcome", "built"},
                    {"artifact_id", aid},
                    {"artifact_digest", std::string(64, 'a')},
                    {"inventory", Json::array({split})}});
            complete(aid);
        }
        void publish(Id aid, const std::string& package = {}, const std::string& failure = {}) {
            const auto plan = claim(aid);
            Json results = Json::array();
            for (const auto& item : plan.at("items")) {
                auto split = item.at("inventory").front();
                split["path"] =
                    "apt/fixture/pool/main/" + item.at("package").get<std::string>() + "/native/" + split.at("file").get<std::string>();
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
            report(aid,
                   {{"outcome", "published"},
                    {"commit", std::string(40, 'c')},
                    {"result", {{"publication", plan.at("publication")}, {"items", results}, {"retirements", plan.at("retirements")}}}});
            complete(aid);
        }
    };
    void seededEnrollment() {
        Scenario s(2, 0);
        s.add("sdk", {});
        const auto token = Json::array({"sdk", "0.8.0", "native"}).dump();
        s.state.rows.at("revision_seeds")[token] = {{"package", "sdk"}, {"version", "0.8.0"}, {"target", "native"}, {"next_revision", 9}};
        s.load();
        CHECK(s.state.rows.at("revision_seeds").contains(token));
        CHECK_EQ(s.state.rows.at("releases").size(), 1U);
        CHECK_EQ(s.scheduler.admit(s.state, "example/sdk", "v0.8.0", std::string(40, 'a')).code, 200);
        s.turn();
        CHECK(s.state.rows.at("revision_seeds").empty());
        const auto& historical = s.state.row("items", 2);
        CHECK_EQ(historical.at("next_revision"), 9);
        CHECK_EQ(historical.at("disposition"), "unsupported");
        s.declarations["example/sdk"]["releases"] = ">=0";
        s.declarations["example/sdk"]["tree"] = std::string(40, 'c');
        s.load();
        CHECK_EQ(Json::parse(s.op(2).at("body").get<std::string>()).at("revision"), 9);
        CHECK_EQ(s.state.row("items", 2).at("next_revision"), 10);
    }
    void admissionCutoff() {
        Scenario s(2, 0);
        s.add("pkg", {});
        CHECK_EQ(s.scheduler.declarations(s.state, {{"native", s.target}}, s.declarations, s.tags).code, 200);
        CHECK_EQ(s.scheduler.turn(s.state, s.now).code, 200);
        const auto opened = s.state.pass();
        CHECK_EQ(s.scheduler.admit(s.state, "example/pkg", "v2.0.0", std::string(40, 'c')).code, 200);
        CHECK_EQ(s.scheduler.turn(s.state, s.now).code, 200);
        CHECK_EQ(s.state.pass(), opened);
        CHECK_EQ(s.state.rows.at("requests").size(), 1U);
        CHECK_EQ(Json::parse(s.op(1).at("body").get<std::string>()).at("version"), "1.0.0");
        s.turn();
        CHECK_EQ(s.state.rows.at("requests").size(), 2U);
        CHECK_EQ(s.scheduler.admit(s.state, "example/pkg", "v2.0.0", std::string(40, 'd')).code, 409);
        s.turn();
        CHECK_EQ(s.state.rows.at("releases").size(), 2U);
    }
    void retirementClosure() {
        const Time now = retentionWindow * 2;
        Json entries = Json::array();
        for (const auto* package : {"base", "alternate", "runtime", "unused"}) {
            for (int revision = 1; revision <= 3; ++revision) {
                const auto name = std::string(package) + std::to_string(revision);
                Json split{{"name", name}, {"path", name}, {"provides", Json::array()}, {"runtime_dependencies", Json::array()}};
                if (name == "base1") {
                    split["runtime_dependencies"] = {"runtime1 (>= 1)"};
                }
                if (name == "alternate1") {
                    split["provides"] = {"virtual = 1"};
                }
                entries.push_back({{"item", package},
                                   {"revision", revision},
                                   {"version", "1.0.0"},
                                   {"target", {{"id", "native"}}},
                                   {"package", package},
                                   {"published_at", 1},
                                   {"inventory", Json::array({split})}});
            }
        }
        const Json planned = Json::array(
            {{{"target", {{"id", "native"}}},
              {"inventory",
               Json::array({{{"name", "consumer"}, {"provides", Json::array()}, {"runtime_dependencies", {"base1 | virtual"}}}})}}});
        const Json unused = {{{"item", "unused"}, {"revision", 1}, {"paths", {"unused1"}}}};
        CHECK_EQ(retirements(entries, now, planned), unused);
        entries.back()["published_at"] = now;
        entries.at(9)["protected"] = true;
        CHECK(retirements(entries, now, planned).empty());
        entries.at(9)["protected"] = false;
        entries.at(9)["published_at"] = now - retentionWindow;
        CHECK(retirements(entries, now, planned).empty());
        CHECK_EQ(retirements(entries, now + 1, planned), unused);
    }
    void republication() {
        Scenario s(2, 0);
        s.state.insert("rollback_points", {{"name", "pre-x"}, {"publication_id", nullptr}, {"target_commit", std::string(40, 'f')}});
        s.add("client", {"sdk"});
        s.add("sdk", {});
        s.load();
        s.build(1);
        s.publish(2);
        s.build(3);
        s.publish(4);
        const auto old = Json::parse(s.op(3).at("body").get<std::string>()).at("closure");
        CHECK_EQ(s.scheduler.action(s.state, "restore", {{"target", "pre-x"}}).code, 200);
        s.turn();
        const auto point = s.claim(5);
        CHECK(s.scheduler.action(s.state, "dispatch-paused", {{"paused", false}}).code >= 400);
        s.turn();
        s.report(5, {{"outcome", "restored"}, {"commit", point.at("commit")}, {"target", "pre-x"}});
        s.complete(5);
        CHECK(s.state.paused());
        CHECK_EQ(s.scheduler.action(s.state, "dispatch-paused", {{"paused", false}}).code, 200);
        s.turn();
        const auto plan = Json::parse(s.op(6).at("body").get<std::string>());
        CHECK_EQ(plan.at("items").size(), 2U);
        for (const auto& item : plan.at("items")) {
            CHECK_EQ(item.at("prior_served").size(), 1U);
        }
        s.publish(6, "sdk", "served-digest-changed");
        s.build(7);
        s.publish(8);
        const auto refreshed = s.claim(9);
        CHECK_EQ(refreshed.at("revision"), 2);
        CHECK_EQ(old.at(0).at("revision"), 1);
        CHECK_EQ(refreshed.at("closure").at(0).at("revision"), 2);
        CHECK_EQ(s.state.rows.at("requests").size(), 4U);
    }
    void rollbackMembership() {
        Scenario s(2, 0);
        s.add("sdk", {});
        s.load();
        for (Id version = 1; version <= 5; ++version) {
            if (version > 1) {
                CHECK_EQ(s.scheduler.admit(s.state, "example/sdk", "v" + std::to_string(version) + ".0.0", std::string(40, 'a')).code, 200);
                s.turn();
            }
            s.build(2 * version - 1);
            s.publish(2 * version);
            for (const auto& member : s.state.rows.at("rollback_members")) {
                CHECK(member.at("point_id").get<Id>() + 3 > version);
            }
        }
        CHECK_EQ(view(s.state, s.options).at("rollback_points").size(), 3U);
        CHECK_EQ(s.state.rows.at("outputs").size(), 5U);
        CHECK_EQ(s.state.rows.at("rollback_members").size(), 12U);
    }
    void rotationReservation(bool failWriter) {
        Scenario s(2, 0);
        s.add("sdk", {});
        s.load();
        for (Id version = 1; version <= 4; ++version) {
            if (version > 1) {
                CHECK_EQ(s.scheduler.admit(s.state, "example/sdk", "v" + std::to_string(version) + ".0.0", std::string(40, 'a')).code, 200);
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
        auto denied = s.scheduler.action(s.state, "restore", {{"target", first}});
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
            CHECK_EQ(s.scheduler.action(s.state, "restore", {{"target", first}}).code, 200);
        } else {
            CHECK_EQ(s.scheduler.action(s.state, "restore", {{"target", second}}).code, 200);
            s.turn();
            s.publish(8);
            CHECK_EQ(s.claim(9).at("target"), second);
        }
        s.turn();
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
        const auto old = s.state.rows.at("outputs").front().at("id");
        for (int version = 2; version <= 3; ++version) {
            CHECK_EQ(s.scheduler.admit(s.state, "example/sdk", "v" + std::to_string(version) + ".0.0", std::string(40, 'c')).code, 200);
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
        CHECK(s.state.rows.at("retention_marks").empty());
        CHECK_EQ(s.state.rows.at("attempts").size(), 11U);
        CHECK_EQ(s.state.row("outputs", old).at("effective"), 1);
        s.add("keep", {"sdk"});
        s.declarations["example/keep"]["depends_on"][0]["version"] = "==1.0.0";
        s.load();
        CHECK_EQ(s.state.rows.at("attempts").size(), 12U);
        CHECK_EQ(s.scheduler.action(s.state, "retry", {{"publication", plan.at("publication")}}).code, 200);
        s.turn();
        CHECK(s.state.rows.at("retention_marks").empty());
        CHECK_EQ(s.state.rows.at("attempts").size(), 12U);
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
        CHECK_EQ(s.state.rows.at("attempts").size(), 4U);
        s.now = s.state.row("attempts", 3).at("retry_at");
        s.turn();
        s.publish(5, "pkg", "artifact-invalid");
        CHECK_EQ(s.state.rows.at("items").front().at("state"), "failed");
        CHECK_EQ(s.state.rows.at("requests").size(), 1U);
    }
} // namespace

int main() {
    Scenario graph(2, 0);
    graph.add("consumer", {"left", "right"});
    graph.add("left", {});
    graph.add("right", {});
    graph.load();
    CHECK_EQ(graph.state.rows.at("requests").size(), 2U);
    graph.build(1);
    graph.publish(3);
    CHECK_EQ(graph.state.rows.at("requests").size(), 2U);
    graph.build(2);
    graph.publish(4);
    CHECK_EQ(graph.state.rows.at("requests").size(), 3U);
    graph.build(5);
    graph.publish(6);
    const auto committed = graph.state.rows;
    graph.turn();
    graph.turn();
    CHECK_EQ(graph.state.rows, committed);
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

    Scenario cycles(2, 0);
    cycles.add("consumer", {"left"});
    cycles.add("left", {"right"});
    cycles.add("right", {"left"});
    cycles.add("self", {"self"});
    cycles.load();
    CHECK_EQ(cycles.state.rows.at("requests").size(), 0U);
    CHECK_EQ(std::ranges::count_if(cycles.state.rows.at("items"),
                                   [](const Json& item) {
                                       return item.at("reason") == "cycle";
                                   }),
             3);
    CHECK_EQ(std::ranges::count_if(cycles.state.rows.at("items"),
                                   [](const Json& item) {
                                       return item.at("disposition") == "blocked";
                                   }),
             4);
    cycles.declarations["example/right"]["tree"] = std::string(40, 'c');
    cycles.declarations["example/right"]["depends_on"] = Json::array();
    cycles.load();
    CHECK_EQ(cycles.state.rows.at("requests").size(), 1U);
    CHECK_EQ(cycles.waiting().size(), 2U);
    seededEnrollment();
    admissionCutoff();
    retirementClosure();
    republication();
    rollbackMembership();
    rotationReservation(false);
    rotationReservation(true);
    retirementRetry();
    artifactFailures();
    return checkResult();
}
