#include "Rows.h"
#include "core/Model.h"
#include "core/Scheduler.h"
#include "persistence/StateSql.h"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <fstream>
#include <iostream>
#include <map>
#include <memory>
#include <mysql.h>
#include <nlohmann/json.hpp>
#include <optional>
#include <ranges>
#include <ratio>
#include <sstream>
#include <stdexcept>
#include <string>
#include <tuple>
#include <unordered_map>
#include <utility>
#include <vector>

using namespace coreci;
extern std::size_t allocated, allocations;
namespace {
    using Clock = std::chrono::steady_clock;
    using Micros = std::chrono::duration<double, std::micro>;
    void load(State& s, const Json& dump) {
        for (const auto& t : persistence::tables()) {
            if (t.name == "edges") {
                s.index();
            }
            std::istringstream input(t.projection);
            std::vector<Text> names;
            Text col;
            while (std::getline(input, col, ',')) {
                std::erase(col, '`');
                names.push_back(col);
            }
            for (const auto& r : dump.at(t.name)) {
                std::vector<Text> storage;
                std::vector<char*> fields;
                storage.reserve(names.size());
                for (const auto& name : names) {
                    const auto& v = r.at(name);
                    storage.push_back(v.is_string() ? v.get<Text>() : v.dump());
                    fields.push_back(v.is_null() ? nullptr : storage.back().data());
                }
                t.read(s, fields.data());
            }
        }
        s.recovered = true;
    }
    void grow(State& s, std::size_t count) {
        const auto target = s.get<Target>(1);
        const auto release = s.get<Release>(1);
        const auto sample = s.get<Repository>(1).declaration.value();
        const auto split = s.rows<Inventory>().at(1).split;
        for (std::size_t n = s.nodes.size(); n < count; ++n) {
            const Id item = 100000 + n, doc = 2 * item, producer = item - 1;
            const bool consumer = (n % 2 == 0 && s.byId.contains(producer));
            Changes c(s);
            const Text name = "sample-" + std::to_string(item);
            auto declaration = sample;
            declaration["package"] = name;
            declaration["releases"] = ">=0";
            declaration["targets"] = {target.name};
            declaration["depends_on"] = Json::array();
            if (consumer) {
                declaration["depends_on"].push_back({{"package", "sample-" + std::to_string(producer)}, {"version", ">=0"}});
                c.links[{item, producer}] = true;
            }
            c.put(Repository{item, name, "main", release.source_commit, release.source_commit, std::optional{declaration}});
            c.put(Package{item, name, item});
            c.put(Release{item, item, "1.0.0", release.source_commit, declaration});
            c.put(Item{.id = item,
                       .release_id = item,
                       .target_id = target.id,
                       .state = ItemState::Published,
                       .eligible = 1,
                       .selected_revision = 2,
                       .next_revision = 3,
                       .identity = name,
                       .attempt_id = doc + 1});
            for (Id i = 0; i < 2; ++i) {
                const Id id = doc + i;
                c.put(
                    Document{id, "bench." + std::to_string(id), Kind::Build, Json{{"revision", i + 1}, {"closure", Json::array()}}.dump()});
                c.put(Request{id, item, i + 1, name});
                c.put(Attempt{.id = id,
                              .document_id = id,
                              .number = 1,
                              .run_state = RunState::Completed,
                              .dispatch_state = Dispatch::Sent,
                              .run_id = id,
                              .completed_at = 100,
                              .settled = true,
                              .conclusion = "success"});
                c.put(Output{id, id, id, 100, i == 1});
                c.put(Artifact{id, id, name, name, "1.0", "any", split->sha256, Json::array(), Json::array()});
                c.put(Inventory{id, id, name, id, split->sha256});
                if (consumer) {
                    c.put(Binding{id, 2 * producer + i, 0});
                }
            }
            c.apply(s);
        }
    }
    void query(MYSQL* db, const Text& sql) {
        if (mysql_real_query(db, sql.data(), sql.size())) {
            throw std::runtime_error(mysql_error(db));
        }
    }
    void setup(MYSQL* db, const State& state) {
        const State empty;
        query(db, "START TRANSACTION");
        std::apply(
            [&](const auto&... tables) {
                auto insert = [&]<class Table>(const Table& rows) {
                    using R = typename Table::mapped_type::Row;
                    for (const auto& [key, row] : rows) {
                        Changes change(empty);
                        change.delta<R>().emplace(key, Edit<R>{row, ~std::uint64_t{}});
                        query(db, persistence::statements(change).at(0));
                    }
                };
                (insert(tables), ...);
            },
            state.tables);
        for (const auto& node : state.nodes) {
            Changes change(empty);
            for (const auto* dep : node->dependencies) {
                change.links[{node->item.id, dep->item.id}] = true;
            }
            for (const auto& sql : persistence::statements(change)) {
                query(db, sql);
            }
        }
        query(db, "COMMIT");
    }
    struct Cost {
        double us;
        std::size_t bytes, calls;
    };
    Cost measure(auto work) {
        const auto before = Clock::now();
        const auto memory = allocated, calls = allocations;
        work();
        return {Micros(Clock::now() - before).count(), allocated - memory, allocations - calls};
    }
    void sample(const char* label, unsigned count, auto operation) {
        std::vector<double> times;
        std::vector<std::size_t> bytes;
        std::size_t maxCalls{};
        operation(0);
        for (unsigned n = 1; n <= count; ++n) {
            const auto v = measure([&] {
                operation(n);
            });
            times.push_back(v.us);
            bytes.push_back(v.bytes);
            maxCalls = std::max(maxCalls, v.calls);
        }
        std::ranges::sort(times);
        std::ranges::sort(bytes);
        std::cout << label << " n=" << count << " median_us=" << times.at(count / 2) << " p95_us=" << times.at(count * 95 / 100)
                  << " max_us=" << times.back() << " samples_over_1ms=" << (times.end() - std::ranges::upper_bound(times, 1000.0))
                  << " median_allocated_bytes=" << bytes.at(count / 2) << " max_allocations=" << maxCalls << "\n";
    }
} // namespace
int main(int argc, char** argv) {
    if (argc != 4 && argc != 3) {
        throw std::invalid_argument("transition_bench ROW_DUMP ITEM_COUNT [EMPTY_TEST_DB_SOCKET]");
    }
    State s;
    std::ifstream input(argv[1]);
    load(s, Json::parse(input));
    grow(s, std::stoul(argv[2]));
    const Id id = 1;
    const auto now = s.get<Attempt>(id).poll_at;
    Scheduler scheduler({});

    // Settling the synthetic attempts schedules their final pass. Open and scan it before measuring idle turns.
    while (s.lastEligible > Changes(s).pass() || !s.rows<Pass>().rbegin()->second.scanned) {
        Changes pass(s);
        scheduler.turn(pass, now);
        if (pass.delta<Pass>().empty() || persistence::statements(pass).size() != 1) {
            throw std::runtime_error("expected only the synthetic final pass");
        }
        pass.apply(s);
    }

    std::cout << "items=" << s.nodes.size() << " attempts=" << s.rows<Attempt>().size() << " outputs=" << s.rows<Output>().size()
              << " bindings=" << s.rows<Binding>().size() << "\n";
    auto scan = [&] {
        const auto before = allocations;
        Changes change(s);
        scheduler.turn(change, now);
        if (allocations != before) {
            throw std::runtime_error("quiescent pass allocated");
        }
        if (change.changed()) {
            throw std::runtime_error("fixture is not quiescent");
        }
    };
    sample("quiescent_scheduler_pass", 201, [&](unsigned) {
        scan();
    });
    if (argc == 4) {
        std::unique_ptr<MYSQL, decltype(&mysql_close)> db(mysql_init(nullptr), mysql_close);
        if (!mysql_real_connect(db.get(), "localhost", nullptr, nullptr, "probe", 0, argv[3], 0)) {
            throw std::runtime_error(mysql_error(db.get()));
        }
        setup(db.get(), s);
        auto observe = [&](unsigned n, bool commit) {
            Changes change(s);
            scheduler.observed(change, id, {}, now + n);
            const auto sql = persistence::statements(change);
            if (sql.size() != 1 || sql.front().find("SET `poll_at`=") == Text::npos) {
                throw std::runtime_error("expected poll timestamp update");
            }
            if (commit) {
                query(db.get(), "START TRANSACTION");
                query(db.get(), sql.front());
                if (mysql_affected_rows(db.get()) != 1) {
                    throw std::runtime_error("expected one affected row");
                }
                query(db.get(), "COMMIT");
            }
            change.apply(s);
        };
        sample("observe_encode_apply", 501, [&](unsigned n) {
            observe(n, false);
        });
        sample("observe_mariadb_commit_apply", 501, [&](unsigned n) {
            observe(1000 + n, true);
        });
        sample("observe_commit_apply_and_pass", 51, [&](unsigned n) {
            observe(2000 + n, true);
            scan();
        });
    }
    const auto candidate = std::ranges::find_if(s.nodes, [](const auto& n) {
        return !n->dependencies.empty() && n->dependents.empty() && n->item.state == ItemState::Published;
    });
    if (candidate == s.nodes.end()) {
        throw std::runtime_error("expected a published consumer");
    }
    Changes queued(s);
    queued.put(DispatchChange{queued.next<DispatchChange>(), 1, "operator", true});
    auto item = (*candidate)->item;
    item.state = ItemState::Enrolled;
    item.disposition = Disposition::Queued;
    item.reason.clear();
    queued.put(item);
    queued.apply(s);
    // Install the first recorded selection for this newly enrolled consumer before timing unchanged passes.
    Changes initial(s);
    scheduler.turn(initial, now);
    initial.finish(now);
    initial.apply(s);
    if ((*candidate)->selections.empty()) {
        throw std::runtime_error("initial selection not recorded");
    }
    sample("paused_queued_consumer_pass", 201, [&](unsigned) {
        scan();
        if (s.plan.ready.size() != 1 || s.plan.bound.empty()) {
            throw std::runtime_error("queued consumer did not select bindings");
        }
    });
    return 0;
}
