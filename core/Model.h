#pragma once

#include "Rows.h"
#include "Version.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <nlohmann/json.hpp>
#include <optional>
#include <ranges>
#include <set>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <tuple>
#include <type_traits>
#include <unordered_map>
#include <utility>
#include <vector>

namespace coreci {
    using Id = std::uint64_t;
    using Time = std::int64_t;
    using Json = nlohmann::json;
    using Text = std::string;
    inline const Text controlName = "scheduler";
    using Pair = std::pair<Id, Id>;
    using SeedKey = std::tuple<Text, Text, Text>;
    template <class E>
    std::string_view label(E e) {
        return Labels<E>::values[static_cast<unsigned>(e)];
    }
    template <class E>
    E parseEnum(std::string_view name) {
        const auto& labels = Labels<E>::values;
        auto at = std::ranges::find(labels, name);
        if (at == std::end(labels)) {
            throw std::invalid_argument("invalid state " + Text(name));
        }
        return static_cast<E>(at - std::begin(labels));
    }

    inline bool reserved(const Attempt& a) {
        return a.run_state == RunState::Dispatched || a.run_state == RunState::Claimed;
    }
    template <class R>
    using Key = decltype(R{}.key());
    template <class R>
    struct Edit {
        std::optional<R> row;
        uint64_t columns{};
    };
    template <class R>
    using Edits = std::map<Key<R>, Edit<R>>;
    template <template <class> class T>
    using Relations = std::tuple<T<Control>,
                                 T<Repository>,
                                 T<DisabledRebuild>,
                                 T<Package>,
                                 T<Target>,
                                 T<Release>,
                                 T<Pass>,
                                 T<Document>,
                                 T<WaveEvent>,
                                 T<WaveChange>,
                                 T<WaveTarget>,
                                 T<WaveRegistration>,
                                 T<Attempt>,
                                 T<AttemptAction>,
                                 T<Timing>,
                                 T<Artifact>,
                                 T<Seed>,
                                 T<Item>,
                                 T<Request>,
                                 T<Publication>,
                                 T<Point>,
                                 T<Restore>,
                                 T<DispatchChange>,
                                 T<RebuildSettingChange>,
                                 T<Output>,
                                 T<Binding>,
                                 T<Inventory>,
                                 T<PlanItem>,
                                 T<Retirement>,
                                 T<Mark>,
                                 T<Member>,
                                 T<AvailabilityChange>,
                                 T<ItemStateChange>,
                                 T<StateAcknowledgement>,
                                 T<WriterStateChange>,
                                 T<Selection>,
                                 T<AttemptParent>,
                                 T<PendingParent>,
                                 T<PassEvent>,
                                 T<StateParent>,
                                 T<SelectionParent>>;
    struct Origins {
        std::optional<Id> event;
        std::set<Id> parents;
        bool operator==(const Origins&) const = default;
        bool empty() const {
            return !event && parents.empty();
        }
    };
    struct Declaration {
        struct Requirement {
            Text package;
            VersionRange range;
        };
        Text package, openwrtRegister, ciCommit, ciTree;
        VersionRange releases;
        std::vector<Text> targets;
        std::vector<Requirement> requirements;
        bool deb{}, rpm{}, openwrt{};
        explicit Declaration(const std::optional<Json>& data);
    };
    enum class Cause {
        None,
        Waiting,
        Missing,
        OutsideRange,
        NoDeb,
        NoRpm,
        NoIpk,
        NoApk,
        Failed,
        Unregistered,
        Range,
        Conflict,
        NoProducer,
        MissingRegistration
    };
    struct Pick {
        Disposition disposition = Disposition::Queued;
        Cause cause{};
        Id blocker{};
        std::optional<Json> subject{};
        std::string_view reason() const;
        Text code() const;
    };
    struct Node;
    template <class R>
    struct Stored;
    struct Bound {
        const Stored<Output>* output;
        const Node* producer;
        bool operator==(const Bound&) const = default;
    };
    inline Text releaseName(const Release& release) {
        return release.check_number ? release.version + "+check." + std::to_string(release.check_number) : release.version;
    }

    template <class R>
    auto catalogKey(const R& row) {
        if constexpr (std::is_same_v<R, Release>) {
            return std::pair{row.package_id, std::pair{Version::parse(row.version), releaseName(row)}};
        } else if constexpr (std::is_same_v<R, Item>) {
            return Pair{row.release_id, row.target_id};
        } else {
            return row.name;
        }
    }
    template <class R>
    struct Unique : std::map<decltype(catalogKey(R{})), Id> {};
    using Catalog = std::tuple<Unique<Repository>, Unique<Package>, Unique<Target>, Unique<Release>, Unique<Item>>;
    template <class R>
    void catalogInsert(Catalog& catalog, const R& row) {
        if constexpr (std::is_same_v<R, Repository> || std::is_same_v<R, Package> || std::is_same_v<R, Target> ||
                      std::is_same_v<R, Release> || std::is_same_v<R, Item>) {
            std::get<Unique<R>>(catalog).emplace(catalogKey(row), row.id);
        }
    }
    template <class R>
    struct Stored : R {};
    template <class R>
    using Rows = std::map<Key<R>, Stored<R>>;
    template <>
    struct Stored<Repository> : Repository {
        std::vector<Node*> nodes;
    };
    template <>
    struct Stored<Release> : Release {
        Declaration parsed{std::nullopt};
        std::size_t builds{};
    };
    template <>
    struct Stored<Target> : Target {
        std::vector<Node*> nodes;
    };
    template <>
    struct Stored<Document> : Document {
        std::vector<const Stored<Attempt>*> attempts;
        const Stored<Request>* request{};
        const Stored<Publication>* publication{};
        const Restore* restore{};
        const WaveEvent* restoreEvent{};
    };
    template <>
    struct Stored<Publication> : Publication {
        std::map<Id, const PlanItem*> itemsByAttempt;
        std::vector<const Stored<Attempt>*> plan;
        std::vector<const Stored<Output>*> retirements;
        const Point* rotates{};
    };
    struct Work {
        int executing{}, pending{};
        bool running(const WaveChange* policy) const {
            return executing || (pending && (!policy || policy->dispatch != WaveDispatch::Canceled));
        }
    };
    template <>
    struct Stored<WaveEvent> : WaveEvent {
        Work work;
    };
    template <>
    struct Stored<Attempt> : Attempt {
        std::set<Id> parents, children;
        Id firstRepeat{};
        const WaveEvent* repeat{};
        const PlanItem* entry{};
        std::vector<const Stored<Artifact>*> artifacts;
        const Stored<Document>* document{};
    };
    template <>
    struct Stored<Request> : Request {
        const Stored<Document>* document{};
        const Stored<Output>* output{};
        Node* node{};
        std::vector<Bound> bound;
    };
    template <>
    struct Stored<Output> : Output {
        const Stored<Request>* request{};
        std::vector<const AvailabilityChange*> availability;
        std::vector<const Stored<Inventory>*> inventory;
    };
    template <>
    struct Stored<Inventory> : Inventory {
        const Stored<Artifact>* split{};
    };
    template <>
    struct Stored<Artifact> : Artifact {
        std::vector<std::string_view> declaredProvides, declaredDependencies;
    };
    void compileTerms(Stored<Artifact>&);
    struct Node {
        const Item& item;
        std::vector<const ItemStateChange*> history;
        std::map<Text, const Selection*> selections;
        const Output* newest{};
        const Stored<Request>* current{};
        std::vector<const Stored<Request>*> requests;
        std::vector<Node*> dependencies;
        bool waiting{}, everPublished{};
        Id blocker{};
        const Package& package;
        const Version& version;
        std::vector<Node*> dependents;
        std::map<Id, const Stored<Output>*, std::greater<>> outputs;
        const Declaration& declaration;
        Pick support;
        bool openwrt{}, retryConfigMatches{};
        Node(const Item& item, const Package& package, const Version& version, const Declaration& declaration);
        void configure(const Target& target, bool registered);
    };
    struct Reservations {
        std::size_t slots{};
        Id writerRun{};
        void account(const Attempt& a, Kind kind, bool add);
    };
    class State : public Reservations {
    public:
        State() = default;
        State(const State&) = delete;
        State& operator=(const State&) = delete;
        Relations<Rows> tables;
        Catalog catalog;
        template <class R>
        const auto& rows() const {
            return std::get<Rows<R>>(tables);
        }
        template <class R>
        const R& get(const Key<R>& key) const {
            return rows<R>().at(key);
        }
        std::vector<std::unique_ptr<Node>> nodes;
        std::unordered_map<Id, Node*> byId;
        const Stored<Document>* document(const Text& operation) const;
        std::multimap<std::tuple<std::string_view, std::string_view, std::string_view, std::string_view>, const Inventory*> native;
        template <class R>
        auto& object(const Key<R>& key) {
            return std::get<Rows<R>>(tables).at(key);
        }
        std::map<Text, std::set<Id>> consumerReleases;
        struct Planning {
            std::vector<Bound> bound;
            std::vector<const Node*> ready;
            std::vector<Id> built;
            void reserve(std::size_t count);
        };
        mutable Planning plan;
        std::map<Pair, std::pair<Time, Time>> lastBuildDuration; // completion time and duration by package and target
        std::set<Id> open, writers;
        std::vector<Pair> finalScans;
        std::vector<const Point*> retained;
        std::multiset<std::span<const Stored<Output>* const>, decltype(std::ranges::lexicographical_compare)> failedRetirements;
        std::set<std::pair<Time, Id>> ages;
        std::map<std::pair<Id, std::string_view>, std::set<Id>> runtimeConsumers;
        void versions(const Node& node, auto visit) const {
            const auto& releases = std::get<Unique<Release>>(catalog);
            const auto& items = std::get<Unique<Item>>(catalog);
            auto it = releases.lower_bound({node.package.id + 1, {}});
            bool more = true;
            while (more && it != releases.begin() && (--it)->first.first == node.package.id) {
                const auto enrolled = items.find({it->second, node.item.target_id});
                if (enrolled != items.end()) {
                    more = visit(*byId.at(enrolled->second));
                }
            }
        }
        void ranked(const Node& node, auto visit) const {
            std::map<Id, const Stored<Output>*, std::greater<>> shared;
            const Version* version = nullptr;
            auto flush = [&] {
                const bool more = std::ranges::all_of(shared | std::views::values, [&](const auto* out) {
                    return visit(*out->request->node, *out);
                });
                shared.clear();

                return more;
            };
            bool more = true;
            versions(node, [&](const Node& owner) {
                if (version && owner.version != *version) {
                    more = flush();
                    version = nullptr;
                }
                if (more) {
                    if (version || get<Release>(owner.item.release_id).check_number) {
                        version = &owner.version;
                        shared.insert(owner.outputs.begin(), owner.outputs.end());
                    } else {
                        more = std::ranges::all_of(owner.outputs, [&](const auto& out) {
                            return visit(owner, *out.second);
                        });
                    }
                }
                return more;
            });
            if (more && version) {
                flush();
            }
        }
        void eachEffective(auto visit) const {
            for (const auto& node : nodes) {
                for (const auto& [revision, output] : node->outputs) {
                    visit(output->id);
                }
            }
        }
        void indexOutput(Node& node, const Output& o, Id revision, bool add);
        void indexRuntime(const Stored<Inventory>& bin, bool add);
        bool writerOccupied(Id reservedRun) const;
        Id lastEligible{};
        const Stored<Attempt>* lastWriter{};
        std::optional<Text> predecessor() const;
        auto pendingRestores() const {
            const auto& restores = rows<Restore>();
            return restores | std::views::values | std::views::filter([](const Restore& r) {
                       return r.status == RestoreStatus::Waiting || r.status == RestoreStatus::Active;
                   });
        }
        bool recovered{};
        void index();
        void checkRetry(Node& node) const;
        void link(Pair ids, bool add);
        const Stored<Attempt>* attempt(const Text& kind, const Text& op, Id number) const;
        bool paused() const {
            return !rows<DispatchChange>().empty() && rows<DispatchChange>().rbegin()->second.paused;
        }
        Id pass() const {
            return rows<Pass>().empty() ? 0 : rows<Pass>().rbegin()->first;
        }
    };
    struct WaveRoots {
        explicit WaveRoots(const State& state)
            : state(state) {
        }

        const State& state;
        mutable std::map<Id, std::set<Id>> attempts;
        const WaveChange* change(Id event, Id atAttempt = ~Id{}) const;
        const std::set<Id>& roots(Id attempt) const;
        std::set<Id> cause(const Origins&, Id item = 0) const;
        std::set<Id> slot(Id publisher, Id build) const;
        WaveDispatch policy(const Origins&, Id item = 0) const;
        bool allows(const Stored<Attempt>& attempt) const;
    };

    class Changes : public Reservations {
    public:
        explicit Changes(const State& source)
            : Reservations(source)
            , base(source)
            , recovered(source.recovered) {
        }
        Changes(const Changes&) = delete;
        const State& base;
        WaveRoots waves{base};
        Relations<Edits> edits;
        Catalog catalog;
        std::map<Id, Declaration> declarations;
        const Declaration& declaration(Id id) const {
            auto staged = declarations.find(id);
            return staged == declarations.end() ? base.rows<Release>().at(id).parsed : staged->second;
        }
        std::map<Pair, bool> links;
        std::map<Id, std::map<Text, Pair>> selections;
        std::map<Id, std::pair<bool, Id>> waits;
        std::map<Id, std::optional<Json>> subjects;
        std::map<Id, Text> classifications;
        bool recovered, graphChanged = false;
        Origins actor;
        Origins cause(Id item) const;
        template <class R>
        std::set<Id> parents(Id id) const {
            std::set<Id> result;
            const auto collect = [&](const auto& rows) {
                for (auto it = rows.lower_bound({id, 0}); it != rows.end() && it->first.first == id; ++it) {
                    if constexpr (requires { it->second.row; }) {
                        if (it->second.row) {
                            result.insert(it->first.second);
                        } else {
                            result.erase(it->first.second);
                        }
                    } else {
                        result.insert(it->first.second);
                    }
                }
            };
            collect(base.rows<R>());
            collect(delta<R>());
            return result;
        }
        template <class R>
        void parents(Id id, const std::set<Id>& values) {
            for (Id old : parents<R>(id)) {
                if (!values.contains(old)) {
                    erase<R>({id, old});
                }
            }
            for (Id value : values) {
                put(R{id, value});
            }
        }
        Origins pending(Id id) const {
            return {get<Item>(id).pending_event_id, parents<PendingParent>(id)};
        }

        template <class R>
        auto& delta() {
            return std::get<Edits<R>>(edits);
        }
        template <class R>
        const auto& delta() const {
            return std::get<Edits<R>>(edits);
        }
        template <class R>
        const R* find(const Key<R>& key) const {
            auto edit = delta<R>().find(key);
            const R* result = nullptr;
            if (edit != delta<R>().end()) {
                if (edit->second.row) {
                    result = &*edit->second.row;
                }
            } else {
                auto old = base.rows<R>().find(key);
                if (old != base.rows<R>().end()) {
                    result = &old->second;
                }
            }
            return result;
        }
        template <class R>
        const R& get(const Key<R>& key) const {
            auto* r = find<R>(key);
            if (!r) {
                throw std::out_of_range(Text(R::table));
            }
            return *r;
        }
        template <class R>
        void put(R value) {
            auto key = value.key();
            if constexpr (std::is_same_v<R, Release>) {
                declarations.insert_or_assign(key, Declaration(value.declaration));
            }
            if constexpr (std::is_same_v<R, Attempt>) {
                const auto* previous = find<R>(key);
                const auto& doc = get<Document>(value.document_id);
                if (value.settled && (!previous || !previous->settled) &&
                    (doc.kind == Kind::Build || value.outcome == Outcome::Published)) {
                    value.final_pass = pass() + 1;
                }
                const bool occupied = previous && reserved(*previous);
                if (occupied != reserved(value)) {
                    account(value, get<Document>(value.document_id).kind, !occupied);
                }
            }
            auto old = base.rows<R>().find(key);
            if (old == base.rows<R>().end()) {
                catalogInsert(catalog, value);
            }
            uint64_t mask{};
            R::bind([&]<typename Column>(unsigned n, const char*, Column R::* member) {
                if (old == base.rows<R>().end() || value.*member != old->second.*member) {
                    mask |= std::uint64_t{1} << n;
                }
            });
            if (mask) {
                delta<R>()[key] = {std::move(value), mask};
            } else {
                delta<R>().erase(key);
            }
        }
        template <class R>
        void erase(const Key<R>& key) {
            if (base.rows<R>().contains(key)) {
                delta<R>()[key] = {};
            } else {
                delta<R>().erase(key);
            }
        }
        template <class R>
        Id next() const {
            const auto& rows = base.rows<R>();
            const auto& added = delta<R>();
            return 1 + std::max(rows.empty() ? Id{} : rows.rbegin()->first, added.empty() ? Id{} : added.rbegin()->first);
        }
        template <class R>
        Id lookup(const typename Unique<R>::key_type& key) const {
            const auto& pending = std::get<Unique<R>>(catalog);
            const auto& stored = std::get<Unique<R>>(base.catalog);
            const auto found = pending.find(key);
            const auto old = stored.find(key);
            return found != pending.end() ? found->second : old != stored.end() ? old->second : 0;
        }
        std::optional<Version> highestRelease(Id package) const {
            std::optional<Version> highest;
            for (const auto* source : {&base.catalog, &catalog}) {
                const auto& releases = std::get<Unique<Release>>(*source);
                auto end = releases.lower_bound({package + 1, {}});
                bool found = false;
                while (!found && end != releases.begin() && (--end)->first.first == package) {
                    found = !get<Release>(end->second).check_number;
                    if (found) {
                        highest = std::max(highest, end->first.second.first);
                    }
                }
            }
            return highest;
        }
        template <class R, class F>
        void group(Id parent, F visit) const {
            for (const auto* source : {&base.catalog, &catalog}) {
                const auto& keys = std::get<Unique<R>>(*source);
                for (auto it = keys.lower_bound({parent, {}}); it != keys.end() && it->first.first == parent; ++it) {
                    visit(get<R>(it->second));
                }
            }
        }
        const Item& item(const Node& n) const {
            const auto update = delta<Item>().find(n.item.id);
            return update == delta<Item>().end() ? n.item : update->second.row.value();
        }
        bool waiting(const Node& n) const {
            return waits.contains(n.item.id) ? waits.at(n.item.id).first : n.waiting;
        }
        void wait(const Node& n, bool value, Id blocker) {
            if (n.waiting != value || n.blocker != blocker) {
                waits[n.item.id] = {value, blocker};
            } else {
                waits.erase(n.item.id);
            }
        }
        Id pass() const {
            return next<Pass>() - 1;
        }
        bool paused() const {
            const auto* latest = find<DispatchChange>(next<DispatchChange>() - 1);
            return latest && latest->paused;
        }
        bool durable() const {
            return !links.empty() || std::apply(
                                         [](const auto&... rows) {
                                             return (... || !rows.empty());
                                         },
                                         edits);
        }
        bool changed() const {
            return durable() || !waits.empty() || recovered != base.recovered;
        }
        void apply(State& state);
        void cycles();
        void graph();
        void recordItemState(Id id, Time at, bool selectionChanged = false);
        void finish(Time at);
        std::map<Id, Work> work;
        std::vector<Pair> scans;
        void finality(Time at, bool loading = false);
        Origins outstanding(const Item& item) const;
    };
} // namespace coreci
