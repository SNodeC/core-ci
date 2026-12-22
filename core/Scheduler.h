#pragma once
#include "Model.h"
#include "Rows.h"

#include <ctime>
#include <limits>
#include <map>
#include <nlohmann/json.hpp>
#include <optional>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace coreci {
    struct Options {
        std::string workflowRepository;
        Json webBases = Json::object();
        unsigned slots = 20;
        Time batch = 120, queue = 1800, execution = 21600, grace = 900, poll = 300;
        Time runDeadline(const Attempt& a) const {
            return a.claimed_at ? *a.claimed_at + execution : a.dispatched_at + queue;
        }
    };
    struct Result {
        int code = 200;
        std::string text;
        Time deadline = std::numeric_limits<Time>::max();
        std::vector<Id> fencedRuns{};
        Json details{};
    };
    std::string hex(const unsigned char* bytes, std::size_t length);
    std::string sha256(const std::string& bytes);
    bool buildTag(const std::string& tag);
    Json view(const State& state, const Options& options, Time now = std::time(nullptr));
    Json namedTimings(const State& state, Id attempt);
    Json ownerView(const State&, const Changes* changes, Json& previous);
    void decisions(Json&, const State&, const Text& entity, Id id);
    Json repositoryPage(const State& state, const Text& name);
    Json itemHistory(const State& state, const std::string& id, bool owner = false);
    struct Wave {
        std::set<Id> attempts, items, stateChanges;
        bool running{};
        std::size_t held{};
        std::optional<Time> last;
    };
    Origins entryOrigin(const State&, const Origins&, Id, bool);
    Origins publicationOrigin(const State&, Id publisher, Id build);
    struct Waves : WaveRoots {
        explicit Waves(const State&);
        std::map<Id, Wave> events;
        std::map<Id, std::set<Id>> passes, itemStates;
        std::map<Id, unsigned> tries;
        std::set<Id> outputCause(Id output) const;
        Json directory(const State&) const;
    };
    constexpr Time retentionWindow = 7 * 86400;
    using Plan = std::vector<const Stored<Attempt>*>;
    using Retirements = std::vector<const Stored<Output>*>;
    Retirements retirements(const Changes&, Time, const Plan& planned, const std::set<Id>& protectedOutputs);
    struct RetiredOutput {
        Id item{}, revision{};
        std::vector<Text> paths;
        bool operator==(const RetiredOutput&) const = default;
    };
    NLOHMANN_DEFINE_TYPE_NON_INTRUSIVE(RetiredOutput, item, revision, paths)
    struct ReportSplit {
        Text name, version, arch, sha256, file, path, served;
        std::vector<Text> provides, dependencies;
    };
    struct ItemResult {
        Text outcome, failure, reason;
        std::vector<ReportSplit> inventory;
    };
    struct Report {
        Id attempt, run, runAttempt, artifact{};
        Outcome outcome;
        std::optional<Text> verification;
        Text digest, reason, artifactDigest, commit, publication, target;
        std::map<Text, Time> timings;
        std::vector<ReportSplit> inventory;
        std::map<Text, ItemResult> items;
        std::vector<RetiredOutput> retired;
        explicit Report(const Json& wire);
    };
    struct LoadedDeclarations {
        Text catalogCommit;
        Json catalog = Json::object(), declarations = Json::object(), releases = Json::array();
    };
    class Scheduler {
    public:
        explicit Scheduler(Options options);
        const Options& options() const;
        Result
        admit(Changes&, const std::string& repo, const std::string& tag, const std::string& commit, const Text& source = "reconcile") const;
        Result
        declarations(Changes&, const LoadedDeclarations& loaded, const Text& source = "reconcile", const Text& selectedTag = {}) const;
        Result action(Changes&, const std::string& action, const Json& body, const Text& login = {}) const;
        void recover(Changes& s, Time now) const;
        Result turn(Changes&, Time now) const;
        Result claim(Changes&, const std::string& kind, const std::string& id, const Json& owner, Time now) const;
        Result report(Changes&, const std::string& kind, const std::string& id, const Report& report, Time now) const;
        Result handoff(Changes&, Id attempt) const;
        Result dispatchFailed(Changes&, Id attempt, int status, Time now) const;
        Result observed(Changes&, Id attempt, const Json& run, Time now) const;

    private:
        Options config;
    };
} // namespace coreci
