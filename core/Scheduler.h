#pragma once

#include <cstdint>
#include <ctime>
#include <limits>
#include <map>
#include <memory>
#include <nlohmann/json.hpp>
#include <optional>
#include <set>
#include <string>
#include <unordered_map>
#include <vector>

namespace coreci {
    using Json = nlohmann::json;
    using Time = std::int64_t;
    using Id = std::uint64_t;
    struct Options {
        std::string workflowRepository;
        unsigned slots = 20;
        Time batch = 120, queue = 7200, execution = 21600, grace = 900, poll = 300;
    };
    struct Result {
        int code = 200;
        std::string text;
        Time deadline = std::numeric_limits<Time>::max();
    };
    struct Node {
        Id id;
        Json* item;
        bool waiting = false;
        std::vector<Node*> dependencies, dependents;
        std::vector<Id> outputs;
    };
    class State {
    public:
        explicit State(Json rows);
        State(const State& other);
        State(State&&) = default;
        Json rows;
        std::vector<std::unique_ptr<Node>> nodes;
        std::unordered_map<Id, Node*> byId;
        bool recovered = false;
        void index();
        void recover();
        void cycles();
        const Json& row(const std::string& table, Id id) const;
        Json& row(const std::string& table, Id id);
        Id insert(const std::string& table, Json fields);
        Id pass() const;
        bool paused() const;
        const Json* attempt(const std::string& kind, const std::string& operation, Id serial) const;
    };
    std::string hex(const unsigned char* bytes, std::size_t length);
    std::string sha256(const std::string& bytes);
    bool stableTag(const std::string& tag);
    bool reserved(const Json& attempt);
    Json view(const State& state, const Options& options, Time now = std::time(nullptr));
    Json itemHistory(const State& state, const std::string& id);
    constexpr Time retentionWindow = 7 * 86400;
    Json retirements(const Json& entries, Time now, const Json& planned = Json::array());
    class Scheduler {
    public:
        explicit Scheduler(Options options);
        const Options& options() const;
        Result admit(State&, const std::string& repo, const std::string& tag, const std::string& commit) const;
        Result declarations(State&, const Json& catalog, const Json& declarations, const Json& releases) const;
        Result action(State&, const std::string& action, const Json& body) const;
        Result turn(State&, Time now) const;
        Result claim(State&, const std::string& kind, const std::string& id, const Json& owner, Time now) const;
        Result report(State&, const std::string& kind, const std::string& id, const Json& report, Time now) const;
        Result dispatchFailed(State&, Id attempt, int status, Time now) const;
        Result observed(State&, Id attempt, const Json& run, Time now) const;

    private:
        Options config;
    };
} // namespace coreci
