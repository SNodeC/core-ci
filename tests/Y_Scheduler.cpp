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
            std::set<Id> effective, active, expected;
            for (const auto& output : rows.at("outputs")) {
                if (output.at("effective") == 1 && !rows.at("retention_marks").contains(output.at("id").dump())) {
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
                CHECK(item.at("disposition") != "waiting");
                for (const auto& dependency : declaration.at("depends_on")) {
                    auto& choices = alternatives[id].emplace_back();
                    for (const auto& other : rows.at("items")) {
                        const auto& release = state.row("releases", other.at("release_id"));
                        if (state.row("packages", release.at("package_id")).at("name") == dependency.at("package") &&
                            item.at("target_id") == other.at("target_id") && other.at("eligible") <= state.pass() &&
                            Version::parse(release.at("version").get<std::string>())->satisfies(dependency.at("version"))) {
                            choices.push_back(other.at("id"));
                        }
                    }
                }
            }
            // Propagate expected waiting using only declarations, eligible releases and durable facts.
            std::size_t previous;
            do {
                previous = expected.size();
                for (const auto& item : rows.at("items")) {
                    const Id id = item.at("id");
                    if (item.at("state") == "enrolled" && item.at("disposition") == "") {
                        for (const auto& choices : alternatives[id]) {
                            if (std::ranges::none_of(choices,
                                                     [&](Id child) {
                                                         return effective.contains(child);
                                                     }) &&
                                std::ranges::any_of(choices, [&](Id child) {
                                    return active.contains(child) || expected.contains(child);
                                })) {
                                expected.insert(id);
                            }
                        }
                    }
                }
            } while (expected.size() != previous);
            CHECK_EQ(expected, waiting());
            for (const auto& item : rows.at("items")) {
                const Id id = item.at("id");
                if (item.at("state") == "enrolled" && item.at("disposition") != "unsupported" && item.at("eligible") <= state.pass() &&
                    std::ranges::all_of(alternatives[id], [&](const auto& choices) {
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
                             {"file", name + ".deb"},
                             {"arch", "amd64"},
                             {"version", "1.0.0-1~stable"},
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
        void publish(Id aid) {
            const auto plan = claim(aid);
            Json results = Json::array();
            for (const auto& item : plan.at("items")) {
                auto split = item.at("inventory").front();
                split["path"] =
                    "apt/fixture/pool/main/" + item.at("package").get<std::string>() + "/native/" + split.at("file").get<std::string>();
                split.erase("file");
                split["served_sha256"] = split.at("sha256");
                results.push_back({{"request", item.at("request")}, {"outcome", "published"}, {"inventory", Json::array({split})}});
            }
            report(aid,
                   {{"outcome", "published"},
                    {"commit", std::string(40, 'c')},
                    {"result", {{"publication", plan.at("publication")}, {"items", results}, {"retirements", plan.at("retirements")}}}});
            complete(aid);
        }
    };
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
    return checkResult();
}
