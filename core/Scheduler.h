#pragma once
#include "Model.h"

#include <ctime>
#include <limits>

namespace coreci {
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
    std::string hex(const unsigned char* bytes, std::size_t length);
    std::string sha256(const std::string& bytes);
    bool stableTag(const std::string& tag);
    Json view(const State& state, const Options& options, Time now = std::time(nullptr));
    void dashboardRows(Json& patch, const State& state, const Changes* changes);
    Json repositoryPage(const State& state, const Text& name);
    Json itemHistory(const State& state, const std::string& id);
    constexpr Time retentionWindow = 7 * 86400;
    Json retirements(const Changes&, Time, const Json& planned, const std::set<Id>& protectedOutputs);
    class Scheduler {
    public:
        explicit Scheduler(Options options);
        const Options& options() const;
        Result admit(Changes&, const std::string& repo, const std::string& tag, const std::string& commit) const;
        Result declarations(Changes&, const Json& catalog, const Json& declarations, const Json& releases) const;
        Result action(Changes&, const std::string& action, const Json& body) const;
        Result turn(Changes&, Time now) const;
        Result claim(Changes&, const std::string& kind, const std::string& id, const Json& owner, Time now) const;
        Result report(Changes&, const std::string& kind, const std::string& id, const Json& report, Time now) const;
        Result dispatchFailed(Changes&, Id attempt, int status, Time now) const;
        Result observed(Changes&, Id attempt, const Json& run, Time now) const;

    private:
        Options config;
    };
} // namespace coreci
