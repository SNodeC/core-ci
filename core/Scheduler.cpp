#include "Scheduler.h"

#include "Version.h"

#include <algorithm>
#include <openssl/sha.h>
#include <ranges>
#include <stdexcept>
#include <utility>

namespace coreci {
    namespace {
        using Text = std::string;
        Text str(const Json& row, const char* field) {
            return row.at(field).get<Text>();
        }
        Id number(const Json& row, const char* field) {
            const auto it = row.find(field);
            return it == row.end() || it->is_null() ? 0 : it->get<Id>();
        }
        Id find(const Json& rows, const char* field, const Json& value) {
            const auto found = std::ranges::find_if(rows, [&](const Json& row) {
                return row.at(field) == value;
            });
            return found == rows.end() ? 0 : number(*found, "id");
        }
        Id maxId(const Json& rows) {
            Id result = 0;
            for (const auto& row : rows) {
                result = std::max(result, number(row, "id"));
            }
            return result;
        }
        bool taken(const Json& item) {
            return item.at("disposition") == "queued" || item.at("state") == "processing" || item.at("state") == "built";
        }
        const Json& release(const State& s, const Json& item) {
            return s.row("releases", number(item, "release_id"));
        }
        const Json& package(const State& s, const Json& item) {
            return s.row("packages", number(release(s, item), "package_id"));
        }
        const Json& repository(const State& s, const Json& item) {
            return s.row("repositories", number(package(s, item), "repository_id"));
        }
        Text key(const State& s, const Json& item) {
            return str(package(s, item), "name") + "/" + str(release(s, item), "version") + "/" +
                   str(s.row("targets", number(item, "target_id")), "name");
        }
        void enroll(State& s, Id rid, const Json& declaration) {
            for (const auto& name : declaration.at("targets")) {
                Id target = find(s.rows.at("targets"), "name", name);
                const auto found = std::ranges::any_of(s.rows.at("items"), [&](const Json& row) {
                    return row.at("release_id") == rid && row.at("target_id") == target;
                });
                if (target && !found) {
                    const auto seed = Json::array({declaration.at("package"), s.row("releases", rid).at("version"), name}).dump();
                    auto& seeds = s.rows.at("revision_seeds");
                    const auto floor = seeds.find(seed);
                    s.insert("items",
                             {{"release_id", rid},
                              {"target_id", target},
                              {"state", "enrolled"},
                              {"disposition", ""},
                              {"reason", ""},
                              {"eligible", s.pass() + 1},
                              {"selected_revision", 0},
                              {"next_revision", floor == seeds.end() ? 1 : number(*floor, "next_revision")},
                              {"attempt_id", nullptr},
                              {"identity", nullptr}});
                    seeds.erase(seed);
                }
            }
        }
        void edges(State& s) {
            auto next = Json::object();
            for (const auto& consumer : s.rows.at("items")) {
                const auto& repo = repository(s, consumer);
                if (!repo.at("declaration").is_null()) {
                    auto declaration = Json::parse(str(repo, "declaration"));
                    for (const auto& dep : declaration.at("depends_on")) {
                        for (const auto& producer : s.rows.at("items")) {
                            if (producer.at("target_id") == consumer.at("target_id") &&
                                package(s, producer).at("name") == dep.at("package") &&
                                Version::parse(str(release(s, producer), "version"))->satisfies(str(dep, "version"))) {
                                const auto id = Json::array({consumer.at("id"), producer.at("id")}).dump();
                                const auto old = s.rows.at("edges").find(id);
                                if (old == s.rows.at("edges").end() && consumer.at("disposition") == "blocked") {
                                    s.row("items", number(consumer, "id"))
                                        .update({{"disposition", ""}, {"reason", ""}, {"eligible", s.pass() + 1}});
                                }
                                next[id] = {
                                    {"consumer_id", consumer.at("id")},
                                    {"producer_id", producer.at("id")},
                                    {"allowed_range", dep.at("version")},
                                    {"bound_output_id", old == s.rows.at("edges").end() ? Json(nullptr) : old->at("bound_output_id")}};
                            }
                        }
                    }
                }
            }
            s.rows["edges"] = std::move(next);
            s.index();
            s.cycles();
        }
    } // namespace

    State::State(Json loaded)
        : rows(std::move(loaded)) {
        index();
    }
    State::State(const State& other)
        : rows(other.rows)
        , recovered(other.recovered) {
        for (const auto& ptr : other.nodes) {
            nodes.push_back(std::make_unique<Node>(Node{ptr->id, &rows.at("items").at(std::to_string(ptr->id)), ptr->waiting, {}, {}, {}}));
            byId.emplace(ptr->id, nodes.back().get());
        }
        index();
    }
    void State::index() {
        for (auto& item : rows.at("items")) {
            const auto id = number(item, "id");
            if (!byId.contains(id)) {
                nodes.push_back(std::make_unique<Node>(Node{id, &item, false, {}, {}, {}}));
                byId.emplace(id, nodes.back().get());
            }
        }
        for (auto& ptr : nodes) {
            ptr->dependencies.clear();
            ptr->dependents.clear();
            ptr->outputs.clear();
        }
        for (const auto& output : rows.at("outputs")) {
            byId.at(number(row("requests", number(output, "request_id")), "item_id"))->outputs.push_back(number(output, "id"));
        }
        for (const auto& edge : rows.at("edges")) {
            auto* consumer = byId.at(number(edge, "consumer_id"));
            auto* producer = byId.at(number(edge, "producer_id"));
            consumer->dependencies.push_back(producer);
            producer->dependents.push_back(consumer);
        }
    }
    void State::cycles() {
        struct Visit {
            std::size_t index, low, next = 0;
            bool stacked = true;
        };
        std::unordered_map<Node*, Visit> visits;
        std::vector<Node*> path, stack;
        auto enter = [&](Node* n) {
            const auto next = visits.size();
            visits.emplace(n, Visit{next, next});
            path.push_back(n);
            stack.push_back(n);
        };
        for (auto& root : nodes) {
            if (!visits.contains(root.get())) {
                enter(root.get());
            }
            while (!path.empty()) {
                auto* n = path.back();
                auto& v = visits.at(n);
                if (v.next < n->dependencies.size()) {
                    auto* child = n->dependencies[v.next++];
                    if (!visits.contains(child)) {
                        enter(child);
                    } else if (visits.at(child).stacked) {
                        v.low = std::min(v.low, visits.at(child).index);
                    }
                } else {
                    if (v.low == v.index) {
                        const bool cycle = stack.back() != n || std::ranges::find(n->dependencies, n) != n->dependencies.end();
                        Node* member;
                        do {
                            member = stack.back();
                            stack.pop_back();
                            visits.at(member).stacked = false;
                            if (cycle || member->item->at("reason") == "cycle") {
                                member->item->update({{"disposition", cycle ? "blocked" : ""}, {"reason", cycle ? "cycle" : ""}});
                            }
                        } while (member != n);
                    }
                    path.pop_back();
                    if (!path.empty()) {
                        auto& parent = visits.at(path.back());
                        parent.low = std::min(parent.low, v.low);
                    }
                }
            }
        }
    }
    void State::recover() {
        cycles();
        recovered = true;
    }
    const Json& State::row(const Text& table, Id id) const {
        return table == "items" ? *byId.at(id)->item : rows.at(table).at(std::to_string(id));
    }
    Json& State::row(const Text& table, Id id) {
        return table == "items" ? *byId.at(id)->item : rows.at(table).at(std::to_string(id));
    }
    Id State::insert(const Text& table, Json fields) {
        const auto id = maxId(rows.at(table)) + 1;
        fields["id"] = id;
        rows.at(table).emplace(std::to_string(id), std::move(fields));
        return id;
    }
    Id State::pass() const {
        return maxId(rows.at("passes"));
    }
    bool State::paused() const {
        return number(rows.at("coreci_schema").front(), "paused") != 0;
    }
    std::string hex(const unsigned char* bytes, std::size_t length) {
        static constexpr char digits[] = "0123456789abcdef";
        Text value;
        value.reserve(2 * length);
        for (std::size_t i = 0; i < length; ++i) {
            value += digits[bytes[i] >> 4];
            value += digits[bytes[i] & 15];
        }
        return value;
    }
    std::string sha256(const std::string& bytes) {
        unsigned char digest[SHA256_DIGEST_LENGTH];
        SHA256(reinterpret_cast<const unsigned char*>(bytes.data()), bytes.size(), digest);
        return hex(digest, sizeof(digest));
    }
    bool stableTag(const Text& tag) {
        const auto ver = Version::parse(tag);
        return tag.starts_with('v') && ver && !ver->prerelease() && tag.find('+') == Text::npos;
    }
    bool reserved(const Json& attempt) {
        return attempt.at("run_state") == "dispatched" || attempt.at("run_state") == "claimed";
    }
    Scheduler::Scheduler(Options options)
        : config(std::move(options)) {
    }
    const Options& Scheduler::options() const {
        return config;
    }

    Result Scheduler::admit(State& s, const Text& repo, const Text& tag, const Text& commit) const {
        Result result;
        const auto id = find(s.rows.at("repositories"), "name", repo);
        if (!id || !stableTag(tag) || s.row("repositories", id).at("declaration").is_null()) {
            result = {400, "invalid release or repository"};
        } else {
            const auto declaration = Json::parse(str(s.row("repositories", id), "declaration"));
            const auto pkg = find(s.rows.at("packages"), "name", declaration.at("package"));
            const auto& releases = s.rows.at("releases");
            const auto old = std::ranges::find_if(releases, [&](const Json& row) {
                return row.at("package_id") == pkg && row.at("version") == tag.substr(1);
            });
            if (old == releases.end()) {
                const auto rid = s.insert("releases", {{"package_id", pkg}, {"version", tag.substr(1)}, {"source_commit", commit}});
                enroll(s, rid, declaration);
                edges(s);
            } else if (old->at("source_commit") != commit) {
                result = {409, "retag conflict"};
            }
        }
        return result;
    }
    Result Scheduler::declarations(State& s, const Json& catalog, const Json& declarations, const Json& releases) const {
        Result result;
        std::set<Id> changedTargets, changedRepos;
        for (const auto& [name, env] : catalog.items()) {
            const auto id = find(s.rows.at("targets"), "name", name);
            if (!id) {
                changedTargets.insert(s.insert("targets", {{"name", name}, {"environment", env.dump()}}));
            } else if (s.row("targets", id).at("environment") != env.dump()) {
                s.row("targets", id)["environment"] = env.dump();
                changedTargets.insert(id);
            }
        }
        for (auto& target : s.rows.at("targets")) {
            if (!catalog.contains(str(target, "name")) && !target.at("environment").is_null()) {
                target["environment"] = nullptr;
                changedTargets.insert(number(target, "id"));
            }
        }
        for (auto& repo : s.rows.at("repositories")) {
            if (!declarations.contains(str(repo, "name")) && !repo.at("declaration").is_null()) {
                repo["declaration"] = nullptr;
                changedRepos.insert(number(repo, "id"));
            }
        }
        for (const auto& [name, data] : declarations.items()) {
            auto id = find(s.rows.at("repositories"), "name", name);
            if (!id || s.row("repositories", id).at("ci_tree") != data.at("tree") ||
                s.row("repositories", id).at("declaration").is_null()) {
                Json fields{{"name", name},
                            {"branch", data.at("branch")},
                            {"ci_commit", data.at("ci_commit")},
                            {"ci_tree", data.at("tree")},
                            {"declaration", data.dump()}};
                if (id) {
                    s.row("repositories", id).update(fields);
                } else {
                    id = s.insert("repositories", fields);
                }
                changedRepos.insert(id);
            }
            const auto pkg = find(s.rows.at("packages"), "name", data.at("package"));
            if (!pkg) {
                s.insert("packages", {{"repository_id", id}, {"name", data.at("package")}});
            } else if (s.row("packages", pkg).at("repository_id") != id) {
                result = {409, "package already owned"};
            }
            std::optional<Version> highest;
            for (const auto& row : s.rows.at("releases")) {
                if (row.at("package_id") == pkg) {
                    auto v = Version::parse(str(row, "version")).value();
                    if (!highest || v > *highest) {
                        highest = v;
                    }
                    if (changedRepos.contains(id) || !changedTargets.empty()) {
                        enroll(s, number(row, "id"), data);
                    }
                }
            }
            std::vector<const Json*> tags;
            for (const auto& tag : releases) {
                if (tag.at("repo") == name && stableTag(str(tag, "tag"))) {
                    tags.push_back(&tag);
                }
            }
            std::ranges::sort(tags, [](const Json* a, const Json* b) {
                return Version::parse(str(*a, "tag")) < Version::parse(str(*b, "tag"));
            });
            for (const auto* tag : tags) {
                const auto stable = str(*tag, "tag");
                if ((!highest && tag == tags.back()) || (highest && Version::parse(stable) >= highest)) {
                    const auto admitted = admit(s, name, stable, str(*tag, "commit"));
                    if (admitted.code != 200) {
                        result = admitted;
                    }
                }
            }
        }
        if (!changedRepos.empty() || !changedTargets.empty()) {
            for (auto& item : s.rows.at("items")) {
                if (changedRepos.contains(number(repository(s, item), "id")) || changedTargets.contains(number(item, "target_id"))) {
                    if (!taken(item)) {
                        item.update({{"state", "enrolled"}, {"disposition", ""}, {"reason", ""}, {"eligible", s.pass() + 1}});
                    }
                }
            }
            edges(s);
        }
        return result;
    }
    namespace {
        const Json& document(const State& s, const Json& attempt) {
            return s.row("documents", number(attempt, "document_id"));
        }
        Id requestItem(const State& s, const Json& attempt) {
            return number(s.row("requests", number(attempt, "document_id")), "item_id");
        }
        std::vector<Id> closure(const State& s, Id request) {
            std::vector<Id> result;
            for (const auto& bound : s.rows.at("frozen_bindings")) {
                if (bound.at("request_id") == request) {
                    const auto position = number(bound, "position");
                    result.resize(std::max(result.size(), static_cast<std::size_t>(position + 1)));
                    result[position] = number(bound, "output_id");
                }
            }
            return result;
        }
        bool available(const State& s, Id output) {
            return number(s.row("outputs", output), "effective") && !s.rows.at("retention_marks").contains(std::to_string(output));
        }
        Json inventory(const State& s, Id output) {
            Json result = Json::array();
            for (const auto& split : s.rows.at("inventory")) {
                if (split.at("output_id") == output) {
                    Json native = split;
                    native.erase("id");
                    native.erase("output_id");
                    for (auto field : {"runtime_dependencies", "provides"}) {
                        native[field] = Json::parse(str(split, field));
                    }
                    result.push_back(std::move(native));
                }
            }
            return result;
        }
        Json binding(const State& s, Id id) {
            const auto request = number(s.row("outputs", id), "request_id");
            auto input = Json::parse(str(s.row("documents", request), "body"));
            input.erase("closure");
            input.erase("contract");
            input["identity"] = s.row("requests", request).at("identity");
            input["inventory"] = inventory(s, id);
            return input;
        }
        struct Pick {
            Text condition, reason, identity;
            std::map<Id, Id> direct;
            std::vector<Id> bound;
            Json inputs;
        };
        bool newer(const State& s, Id left, Id right) {
            const auto& a = s.row("requests", number(s.row("outputs", left), "request_id"));
            const auto& b = s.row("requests", number(s.row("outputs", right), "request_id"));
            const auto va = Version::parse(str(release(s, s.row("items", number(a, "item_id"))), "version"));
            const auto vb = Version::parse(str(release(s, s.row("items", number(b, "item_id"))), "version"));
            return va != vb ? va > vb : number(a, "revision") > number(b, "revision");
        }
        Pick select(const State& s, const Node& node, Id cutoff) {
            Pick pick;
            const auto& item = *node.item;
            const auto& repo = repository(s, item);
            const auto& target = s.row("targets", number(item, "target_id"));
            const auto& tag = release(s, item);
            std::map<Text, Id> chosen;
            if (repo.at("declaration").is_null() || target.at("environment").is_null()) {
                pick.condition = "blocked";
                pick.reason = "target missing";
            } else {
                const auto declaration = Json::parse(str(repo, "declaration"));
                auto env = Json::parse(str(target, "environment"));
                env.erase("runner_prefix");
                const auto family = str(env, "family");
                const bool openwrt = family == "ipk" || family == "apk";
                if (!Version::parse(str(tag, "version"))->satisfies(str(declaration, "releases"))) {
                    pick.condition = "unsupported";
                    pick.reason = "release outside declaration range";
                } else if (std::ranges::find(declaration.at("targets"), target.at("name")) == declaration.at("targets").end()) {
                    pick.condition = "blocked";
                    pick.reason = "target missing";
                } else if (!declaration.at("build").contains(openwrt ? "openwrt" : family) ||
                           (openwrt && !declaration.at("build").contains("openwrt_register"))) {
                    pick.condition = "unsupported";
                    pick.reason = "no " + family + " hook declared";
                }
                const bool supported = pick.condition.empty();
                for (const auto& dependency : declaration.at("depends_on")) {
                    if (supported && pick.condition != "waiting") {
                        Id best = 0, producer = 0;
                        std::optional<Version> pending, idle;
                        bool failed = false, unregistered = false;
                        for (const auto* child : node.dependencies) {
                            const auto& other = *child->item;
                            if (number(other, "eligible") <= cutoff && package(s, other).at("name") == dependency.at("package")) {
                                const auto ver = Version::parse(str(release(s, other), "version"));
                                if (taken(other) || child->waiting) {
                                    pending = std::max(pending, ver);
                                } else if (other.at("state") == "enrolled" && other.at("disposition") == "") {
                                    idle = std::max(idle, ver);
                                }
                                failed |= other.at("state") == "failed" || other.at("disposition") == "blocked";
                                for (auto oid : child->outputs) {
                                    const auto rid = number(s.row("outputs", oid), "request_id");
                                    if (other.at("reason") != "cycle" && available(s, oid) &&
                                        std::ranges::all_of(closure(s, rid), [&](Id bound) {
                                            return available(s, bound);
                                        })) {
                                        const auto input = Json::parse(str(s.row("documents", rid), "body"));
                                        if (openwrt && input.value("openwrt_register", "").empty()) {
                                            unregistered = true;
                                        } else if (!best || newer(s, oid, best)) {
                                            best = oid;
                                            producer = child->id;
                                        }
                                    }
                                }
                            }
                        }
                        const auto version = best ? Version::parse(str(release(s, *s.byId.at(producer)->item), "version")) : std::nullopt;
                        if (pending && pending > version) {
                            pick.condition = "waiting";
                            pick.reason = "newer prerequisite in progress";
                        } else if (idle && idle > version) {
                            if (pick.condition.empty()) {
                                pick.condition = "idle";
                            }
                        } else if (!best) {
                            pick.condition = "blocked";
                            pick.reason = failed         ? "prerequisite failed"
                                          : unregistered ? "dependency lacks openwrt_register"
                                                         : "range unsatisfiable or target missing";
                        } else {
                            pick.direct[producer] = best;
                            auto inputs = closure(s, number(s.row("outputs", best), "request_id"));
                            inputs.push_back(best);
                            for (auto bound : inputs) {
                                auto entry = binding(s, bound);
                                auto [it, inserted] = chosen.emplace(str(entry, "package"), bound);
                                if (inserted) {
                                    pick.bound.push_back(bound);
                                } else if (it->second != bound) {
                                    pick.condition = "blocked";
                                    pick.reason = "closure conflict";
                                }
                            }
                        }
                    }
                }
                if (pick.condition.empty()) {
                    Json bound = Json::array(), identities = Json::array();
                    for (auto id : pick.bound) {
                        bound.push_back(binding(s, id));
                    }
                    for (const auto& [name, id] : chosen) {
                        auto b = binding(s, id);
                        std::map<Text, Text> bytes;
                        for (const auto& split : b.at("inventory")) {
                            bytes.emplace(str(split, "path"), str(split, "served_sha256"));
                        }
                        identities.push_back(Json::array({b.at("identity"), b.at("revision"), bytes}));
                    }
                    pick.identity = sha256(Json::array({tag.at("source_commit"), repo.at("ci_tree"), env, "Y", identities}).dump());
                    pick.inputs = {{"package", package(s, item).at("name")},
                                   {"repository", repo.at("name")},
                                   {"commit", tag.at("source_commit")},
                                   {"ci_commit", repo.at("ci_commit")},
                                   {"version", tag.at("version")},
                                   {"target", env},
                                   {"closure", bound},
                                   {"contract", "Y"}};
                    if (openwrt) {
                        pick.inputs["openwrt_register"] = declaration.at("build").at("openwrt_register");
                    }
                }
            }
            if (pick.reason == "closure conflict" && std::ranges::any_of(node.dependencies, [](const auto* dep) {
                    return taken(*dep->item) || dep->waiting;
                })) {
                pick.condition = "waiting";
                pick.reason = "checking dependency refresh";
            }
            return pick;
        }

        void evaluate(State& s, Node& node, Id cutoff) {
            auto& item = *node.item;
            if ((item.at("state") == "enrolled" || (item.at("state") == "published" && !node.dependencies.empty())) &&
                item.at("reason") != "cycle" && item.at("disposition") != "unsupported" && number(item, "eligible") <= cutoff) {
                const auto pick = select(s, node, cutoff);
                node.waiting = item.at("state") != "published" && pick.condition == "waiting";
                if (item.at("state") == "published") {
                    if (pick.condition.empty() && pick.identity != str(item, "identity") &&
                        std::ranges::none_of(s.nodes, [&](const auto& ptr) {
                            const auto& other = *ptr->item;
                            return other.at("target_id") == item.at("target_id") &&
                                   release(s, other).at("package_id") == release(s, item).at("package_id") &&
                                   other.at("state") == "published" &&
                                   Version::parse(str(release(s, other), "version")) > Version::parse(str(release(s, item), "version"));
                        })) {
                        item.update({{"state", "enrolled"}, {"disposition", "queued"}, {"reason", ""}});
                    }
                } else if (!node.waiting && pick.condition != "idle") {
                    item.update({{"disposition", pick.condition.empty() ? "queued" : pick.condition}, {"reason", pick.reason}});
                } else {
                    item.update({{"disposition", ""}, {"reason", ""}});
                }
            } else {
                node.waiting = false;
            }
        }
        Text epoch(const State& s) {
            return str(s.rows.at("coreci_schema").front(), "epoch");
        }
        Id makeDocument(State& s, const Text& kind, const Text& prefix, const Json& body) {
            const auto serial = maxId(s.rows.at("documents")) + 1;
            return s.insert("documents",
                            {{"kind", kind}, {"operation", prefix + "." + epoch(s) + "." + std::to_string(serial)}, {"body", body.dump()}});
        }
        Id latest(const State& s, Id doc) {
            Id id = 0;
            for (const auto& attempt : s.rows.at("attempts")) {
                if (attempt.at("document_id") == doc) {
                    id = std::max(id, number(attempt, "id"));
                }
            }
            return id;
        }
        Id newAttempt(State& s, Id doc, Time now) {
            const auto prior = latest(s, doc);
            const auto serial = prior ? number(s.row("attempts", prior), "number") + 1 : 1;
            return s.insert("attempts",
                            {{"document_id", doc},
                             {"number", serial},
                             {"run_state", "dispatched"},
                             {"dispatch_state", "pending"},
                             {"run_id", nullptr},
                             {"claimed_at", nullptr},
                             {"started_at", nullptr},
                             {"completed_at", nullptr},
                             {"queue_seconds", nullptr},
                             {"dispatched_at", now},
                             {"poll_at", now},
                             {"retry_at", nullptr},
                             {"dispatch_failures", 0},
                             {"uncertain", 0},
                             {"cancel_requested", 0},
                             {"cancel_sent", 0},
                             {"settled", 0},
                             {"conclusion", nullptr},
                             {"report", nullptr}});
        }
        void build(State& s, Node& node, Time now) {
            auto& item = *node.item;
            auto pick = select(s, node, s.pass());
            if (!pick.condition.empty()) {
                node.waiting = pick.condition == "waiting";
                item.update({{"disposition", node.waiting || pick.condition == "idle" ? "" : pick.condition},
                             {"reason", node.waiting ? "" : pick.reason}});
            } else {
                const auto last = number(item, "attempt_id");
                Id doc = last ? number(s.row("attempts", last), "document_id") : 0;
                if (!doc || item.at("identity") != pick.identity || find(s.rows.at("outputs"), "request_id", doc)) {
                    const auto revision = number(item, "next_revision");
                    pick.inputs["revision"] = revision;
                    const auto env = Json::parse(str(s.row("targets", number(item, "target_id")), "environment"));
                    doc = makeDocument(s, "build", str(env, "runner_prefix"), pick.inputs);
                    s.rows.at("requests")[std::to_string(doc)] = {
                        {"document_id", doc}, {"item_id", node.id}, {"revision", revision}, {"identity", pick.identity}};
                    for (size_t position = 0; position < pick.bound.size(); ++position) {
                        auto bound = pick.bound[position];
                        s.rows.at("frozen_bindings")[Json::array({doc, bound}).dump()] = {
                            {"request_id", doc}, {"output_id", bound}, {"position", position}};
                    }
                    item.update({{"selected_revision", revision}, {"next_revision", revision + 1}, {"identity", pick.identity}});
                }
                for (auto* child : node.dependencies) {
                    auto& edge = s.rows.at("edges").at(Json::array({node.id, child->id}).dump());
                    edge["bound_output_id"] = pick.direct.contains(child->id) ? Json(pick.direct.at(child->id)) : Json(nullptr);
                }
                item.update({{"state", "processing"}, {"disposition", ""}, {"reason", ""}, {"attempt_id", newAttempt(s, doc, now)}});
            }
        }
    } // namespace
    const Json* State::attempt(const Text& kind, const Text& operation, Id serial) const {
        const auto doc = find(rows.at("documents"), "operation", operation);
        const Json* result = nullptr;
        if (doc && row("documents", doc).at("kind") == kind) {
            for (const auto& entry : rows.at("attempts")) {
                if (entry.at("document_id") == doc && entry.at("number") == serial) {
                    result = &entry;
                }
            }
        }
        return result;
    }
    namespace {
        void require(bool test, const Text& reason) {
            if (!test) {
                throw std::invalid_argument(reason);
            }
        }
        bool digest(const Json& value, std::size_t length) {
            return value.is_string() && value.get_ref<const Text&>().size() == length &&
                   value.get_ref<const Text&>().find_first_not_of("0123456789abcdef") == Text::npos;
        }
        Json plannedItem(const State& s, const Json& item) {
            const auto& attempt = s.row("attempts", number(item, "attempt_id"));
            const auto& doc = document(s, attempt);
            const auto report = Json::parse(str(attempt, "report")), input = Json::parse(str(doc, "body"));
            Json entry{{"item", item.at("id")},
                       {"request", doc.at("operation")},
                       {"attempt", attempt.at("number")},
                       {"run_id", attempt.at("run_id")},
                       {"identity", item.at("identity")},
                       {"package", input.at("package")},
                       {"revision", input.at("revision")},
                       {"version", input.at("version")},
                       {"target", input.at("target")},
                       {"artifact_id", report.at("artifact_id")},
                       {"artifact_digest", report.at("artifact_digest")},
                       {"inventory", report.at("inventory")}};
            const auto oid = find(s.rows.at("outputs"), "request_id", doc.at("id"));
            if (oid) {
                entry["prior_served"] = Json::object();
                for (const auto& split : inventory(s, oid)) {
                    entry["prior_served"][str(split, "path")] = split.at("served_sha256");
                }
            }
            return entry;
        }
        Json retiring(const State& s, Time now, const Json& planItems) {
            Json entries = Json::array();
            if (std::ranges::any_of(s.rows.at("outputs"), [&](const Json& out) {
                    return number(out, "effective") && out.at("published_at").get<Time>() < now - retentionWindow;
                })) {
                std::set<Id> protectedOutputs;
                for (const auto& node : s.nodes) {
                    const auto& item = *node->item;
                    const auto attempt = number(item, "attempt_id");
                    if (attempt && (item.at("state") == "processing" || item.at("state") == "built" ||
                                    ((item.at("state") == "failed" || item.at("disposition") == "queued") &&
                                     str(item, "identity") == select(s, *node, s.pass()).identity))) {
                        const auto bound = closure(s, number(s.row("attempts", attempt), "document_id"));
                        protectedOutputs.insert(bound.begin(), bound.end());
                    }
                }
                for (const auto& out : s.rows.at("outputs")) {
                    if (number(out, "effective")) {
                        auto b = binding(s, number(out, "id"));
                        b.update({{"item", s.row("requests", number(out, "request_id")).at("item_id")},
                                  {"published_at", out.at("published_at")},
                                  {"protected", protectedOutputs.contains(number(out, "id"))}});
                        entries.push_back(std::move(b));
                    }
                }
            }
            return retirements(entries, now, planItems);
        }
        Text space(const Json& item) {
            const auto& t = item.at("target");
            const auto family = str(t, "family");
            return family == "deb"   ? "apt/" + str(t, "distribution") + "/pool/main/" + str(item, "package") + "/" + str(t, "id") + "/"
                   : family == "rpm" ? "rpm/" + str(t, "distribution") + "/" + str(t, "release") + "/" + str(t, "arch") + "/"
                                     : "openwrt/" + str(t, "release") + "/" + str(t, "arch") + "/";
        }
        Json expectedInventory(const Json& item) {
            Json result = item.at("inventory");
            for (auto& split : result) {
                split["path"] = space(item) + str(split, "file");
                split.erase("file");
                split["served_sha256"] = split.at("sha256");
            }
            return result;
        }
        bool fits(const State& s, const Json& plan) {
            Json rows = Json::array();
            for (const auto& item : plan.at("items")) {
                auto splits = expectedInventory(item);
                for (auto& split : splits) {
                    for (const auto& known : s.rows.at("inventory")) {
                        if (known.at("name") == split.at("name") && known.at("version") == split.at("version") &&
                            known.at("arch") == split.at("arch") && known.at("sha256") == split.at("sha256") &&
                            str(known, "path").size() > str(split, "path").size()) {
                            split["path"] = known.at("path");
                        }
                    }
                }
                rows.push_back({{"request", item.at("request")}, {"outcome", "already published"}, {"inventory", splits}});
            }
            const auto encoded =
                Json{{"publication", plan.at("publication")}, {"items", rows}, {"retirements", plan.at("retirements")}}.dump(-1, ' ', true);
            std::size_t size = Text("id=&attempt=&run_id=&run_attempt=&status=finished&outcome=published&commit=&result=").size() +
                               str(plan, "publication").size() + 60 + 40;
            for (unsigned char c : encoded) {
                size += (std::isalnum(c) || c == '_' || c == '-' || c == '.' || c == '~' || c == ' ') ? 1 : 3;
            }
            return size <= 1024 * 1024;
        }
        Id outputFor(const State& s, const Json& row) {
            const auto& outputs = s.byId.at(number(row, "item"))->outputs;
            const auto matched = std::ranges::find_if(outputs, [&](Id id) {
                return s.row("requests", number(s.row("outputs", id), "request_id")).at("revision") == row.at("revision");
            });
            return matched == outputs.end() ? 0 : *matched;
        }
        void mark(State& s, Id pub, const Json& retire) {
            for (const auto& entry : retire) {
                const auto id = outputFor(s, entry);
                require(id && available(s, id), "retired output unavailable");
                s.rows.at("retention_marks")[std::to_string(id)] = {{"output_id", id}, {"publication_id", pub}};
            }
        }
        bool writer(const State& s) {
            return find(s.rows.at("publications"), "status", "active") || find(s.rows.at("restores"), "status", "active");
        }
        bool due(Time deadline, Time now, Result& pass) {
            if (deadline > now) {
                pass.deadline = std::min(pass.deadline, deadline);
            }
            return deadline <= now;
        }
        std::set<Id> retained(const State& s) {
            std::set<Id> recent;
            for (const auto& point : s.rows.at("rollback_points")) {
                if (!point.at("publication_id").is_null()) {
                    recent.insert(number(point, "id"));
                    if (recent.size() > 3) {
                        recent.erase(recent.begin());
                    }
                }
            }
            if (const auto pre = find(s.rows.at("rollback_points"), "name", "pre-x")) {
                recent.insert(pre);
            }
            return recent;
        }
        Json rotation(const State& s) {
            auto keep = retained(s);
            const auto pre = find(s.rows.at("rollback_points"), "name", "pre-x");
            keep.erase(pre);
            Json chosen;
            if (keep.size() >= 3) {
                for (const auto& restore : s.rows.at("restores")) {
                    if (restore.at("status") == "waiting" || restore.at("status") == "active") {
                        keep.erase(number(restore, "point_id"));
                    }
                }
                if (!keep.empty()) {
                    const auto& point = s.row("rollback_points", *keep.begin());
                    chosen = {{"name", point.at("name")}, {"commit", point.at("target_commit")}};
                }
            }
            return chosen;
        }
        void publish(State& s, Time now, const Options& options, Result& pass) {
            Json plan{{"publication", "p." + epoch(s) + "." + std::to_string(maxId(s.rows.at("documents")) + 1)},
                      {"items", Json::array()},
                      {"retirements", Json::array()}};
            for (auto& item : s.rows.at("items")) {
                if (item.at("state") == "built" && item.at("disposition") != "publication failed" && number(item, "eligible") <= s.pass()) {
                    const auto& attempt = s.row("attempts", number(item, "attempt_id"));
                    if (due(std::max<Time>(number(attempt, "completed_at") + options.batch, number(attempt, "retry_at")), now, pass)) {
                        auto added = plannedItem(s, item);
                        plan.at("items").push_back(added);
                        if (!fits(s, plan)) {
                            plan.at("items").erase(plan.at("items").end() - 1);
                            if (!fits(s,
                                      {{"publication", plan.at("publication")},
                                       {"items", Json::array({added})},
                                       {"retirements", Json::array()}})) {
                                item.update({{"state", "failed"}, {"reason", "report too large"}});
                            }
                        }
                    }
                }
            }
            const auto retire = retiring(s, now, plan.at("items"));
            for (const auto& row : retire) {
                plan.at("retirements").push_back(row);
                if (!fits(s, plan)) {
                    plan.at("retirements").erase(plan.at("retirements").end() - 1);
                }
            }
            if (plan.at("items").empty() && std::ranges::any_of(s.rows.at("publications"), [&](const Json& pub) {
                    return pub.at("status") == "failed" &&
                           Json::parse(str(s.row("documents", number(pub, "document_id")), "body")).at("retirements") ==
                               plan.at("retirements");
                })) {
                plan.at("retirements").clear();
            }
            if (!plan.at("items").empty() || !plan.at("retirements").empty()) {
                plan["rotate"] = rotation(s);
                const auto doc = makeDocument(s, "publish", "p", plan);
                const auto pub = s.insert(
                    "publications",
                    {{"document_id", doc}, {"resulting_commit", nullptr}, {"settled_at", nullptr}, {"status", "active"}, {"reason", ""}});
                mark(s, pub, plan.at("retirements"));
                newAttempt(s, doc, now);
            }
        }

        void settleWriter(State& s, Json& attempt, Time now, const Options& options, Result& pass) {
            if (!number(attempt, "settled") && attempt.at("run_state") == "completed") {
                const auto doc = number(attempt, "document_id");
                const bool missing = attempt.at("report").is_null();
                const auto delay = missing ? options.grace : std::min<Time>(900, 60 * number(attempt, "number"));
                if (due(number(attempt, "completed_at") + delay, now, pass)) {
                    const auto kind = str(document(s, attempt), "kind");
                    if (!missing && number(attempt, "number") >= 4) {
                        auto table = kind == "publish" ? "publications" : "restores";
                        const auto id = find(s.rows.at(table), "document_id", doc);
                        s.row(table, id).update({{"status", "failed"}, {"reason", Json::parse(str(attempt, "report")).at("reason")}});
                        if (kind == "publish") {
                            auto plan = Json::parse(str(document(s, attempt), "body"));
                            for (const auto& item : plan.at("items")) {
                                s.row("items", number(item, "item"))["disposition"] = "publication failed";
                            }
                            for (const auto& row : plan.at("retirements")) {
                                s.rows.at("retention_marks").erase(std::to_string(outputFor(s, row)));
                            }
                        }
                        attempt["settled"] = 1;
                    } else if (std::ranges::count_if(s.rows.at("attempts"), reserved) < options.slots) {
                        attempt["settled"] = 1;
                        newAttempt(s, doc, now);
                    }
                }
            }
        }
        void settleBuild(State& s, Json& attempt, Time now, const Options& cfg, Result& pass) {
            if (!number(attempt, "settled") && attempt.at("run_state") == "completed" &&
                (!attempt.at("report").is_null() || due(number(attempt, "completed_at") + cfg.grace, now, pass))) {
                auto& item = s.row("items", requestItem(s, attempt));
                const auto report = attempt.at("report").is_null()
                                        ? Json{{"outcome", "failed"}, {"reason", "completed without final report"}}
                                        : Json::parse(str(attempt, "report"));
                item.update({{"state", report.at("outcome")}, {"eligible", s.pass() + 1}, {"reason", report.value("reason", "")}});
                attempt["settled"] = 1;
            }
        }
    } // namespace

    Result Scheduler::turn(State& s, Time now) const {
        Result pass;
        if (s.recovered) {
            for (auto& a : s.rows.at("attempts")) {
                if (document(s, a).at("kind") == "build") {
                    settleBuild(s, a, now, config, pass);
                } else {
                    settleWriter(s, a, now, config, pass);
                }
            }
            const auto cutoff = s.pass();
            if ((!cutoff || number(s.row("passes", cutoff), "scanned")) && std::ranges::any_of(s.nodes, [&](const auto& ptr) {
                    return number(*ptr->item, "eligible") > cutoff;
                })) {
                s.insert("passes", {{"opened_at", now}, {"scanned", 0}});
            } else {
                if (cutoff) {
                    s.row("passes", cutoff)["scanned"] = 1;
                }
                std::vector<Node*> ready;
                for (auto& node : s.nodes) {
                    evaluate(s, *node, cutoff);
                    if (node->item->at("disposition") == "queued" && number(*node->item, "eligible") <= cutoff) {
                        ready.push_back(node.get());
                    }
                }
                auto used = std::ranges::count_if(s.rows.at("attempts"), reserved);
                if (used < config.slots && !writer(s)) {
                    const auto restore = find(s.rows.at("restores"), "status", "waiting");
                    if (restore && std::ranges::none_of(s.rows.at("items"), [](const Json& item) {
                            return item.at("state") == "processing";
                        })) {
                        auto& intent = s.row("restores", restore);
                        newAttempt(s, number(intent, "document_id"), now);
                        intent["status"] = "active";
                    } else if (!s.paused()) {
                        const auto retried = find(s.rows.at("publications"), "status", "retry");
                        if (retried) {
                            auto& pub = s.row("publications", retried);
                            const auto doc = number(pub, "document_id");
                            pub["status"] = "active";
                            newAttempt(s, doc, now);
                        } else {
                            publish(s, now, config, pass);
                        }
                    }
                }
                used = std::ranges::count_if(s.rows.at("attempts"), reserved);
                if (!s.paused() && used < config.slots) {
                    std::ranges::sort(ready, [](const Node* a, const Node* b) {
                        return std::pair{number(*a->item, "release_id"), a->id} < std::pair{number(*b->item, "release_id"), b->id};
                    });
                    for (auto* node : ready) {
                        if (used < config.slots) {
                            build(s, *node, now);
                            used += node->item->at("state") == "processing";
                        }
                    }
                }
            }
        }
        return pass;
    }
    namespace {
        void putOutput(State& s, const Json& item, const Json& splits, Time now) {
            const auto aid = number(item, "attempt_id");
            const auto doc = number(s.row("attempts", aid), "document_id");
            auto output = find(s.rows.at("outputs"), "request_id", doc);
            if (output) {
                auto prior = inventory(s, output);
                require(std::is_permutation(prior.begin(), prior.end(), splits.begin(), splits.end()), "republished inventory changed");
                s.row("outputs", output).update({{"effective", 1}, {"published_at", now}});
            } else {
                output = s.insert("outputs", {{"request_id", doc}, {"artifact_attempt_id", aid}, {"published_at", now}, {"effective", 1}});
                s.byId.at(number(item, "id"))->outputs.push_back(output);
                for (const auto& split : splits) {
                    auto native = split;
                    for (auto field : {"runtime_dependencies", "provides"}) {
                        native[field] = split.at(field).dump();
                    }
                    native["output_id"] = output;
                    s.insert("inventory", std::move(native));
                }
            }
        }
        void finishPublication(State& s, Json& attempt, const Json& report, Time now) {
            const auto& doc = document(s, attempt);
            const auto plan = Json::parse(str(doc, "body"));
            const auto pid = find(s.rows.at("publications"), "document_id", doc.at("id"));
            const auto& result = report.at("result");
            require(digest(report.at("commit"), 40) && result.at("publication") == doc.at("operation") &&
                        result.at("retirements") == plan.at("retirements") && result.at("items").is_array() &&
                        result.at("items").size() == plan.at("items").size(),
                    "incomplete publication result");
            std::map<Text, const Json*> results;
            for (const auto& entry : result.at("items")) {
                require(results.emplace(str(entry, "request"), &entry).second, "duplicate result");
            }
            for (const auto& entry : plan.at("items")) {
                const auto& row = *results.at(str(entry, "request"));
                auto& item = s.row("items", number(entry, "item"));
                require(item.at("state") == "built" && item.at("selected_revision") == entry.at("revision") &&
                            item.at("identity") == entry.at("identity"),
                        "stale publication item");
                const auto outcome = str(row, "outcome");
                if (outcome == "published" || outcome == "already published") {
                    const auto& splits = row.at("inventory");
                    const auto expected = expectedInventory(entry);
                    require(splits.size() == expected.size() && splits.is_array(), "split count mismatch");
                    std::set<Text> names, paths;
                    for (const auto& split : splits) {
                        auto old = std::ranges::find_if(expected, [&](const Json& value) {
                            return value.at("name") == split.at("name");
                        });
                        auto rebuilt = split;
                        const auto path = str(split, "path");
                        require(old != expected.end() && names.insert(str(split, "name")).second && paths.insert(path).second &&
                                    path.size() <= 512 && !path.starts_with('/') && path.find("..") == Text::npos &&
                                    digest(split.at("served_sha256"), 64),
                                "invalid reported split");
                        bool known = split.at("path") == old->at("path");
                        if (!known) {
                            for (const auto& prior : s.rows.at("inventory")) {
                                known |= prior.at("path") == path && prior.at("name") == split.at("name") &&
                                         prior.at("version") == split.at("version") && prior.at("arch") == split.at("arch") &&
                                         path.starts_with(entry.at("target").at("family") == "deb"
                                                              ? "apt/" + str(entry.at("target"), "distribution") + "/pool/main/"
                                                              : space(entry)) &&
                                         prior.at("sha256") == split.at("sha256") && prior.at("served_sha256") == split.at("served_sha256");
                            }
                        }
                        rebuilt["path"] = old->at("path");
                        rebuilt["served_sha256"] = old->at("sha256");
                        require(known && rebuilt == *old &&
                                    (entry.at("target").at("family") == "rpm" || split.at("served_sha256") == split.at("sha256")),
                                "inventory mismatch");
                    }
                    putOutput(s, item, splits, now);
                    item.update({{"state", "published"}, {"reason", outcome}});

                } else {
                    require(outcome == "failed" && row.at("inventory").empty() && row.at("reason").is_string(), "invalid item failure");
                    const auto failure = str(row, "failure");
                    const auto aid = number(item, "attempt_id");
                    if (failure == "artifact-unavailable") {
                        auto& build = s.row("attempts", aid);
                        const auto delay = build.at("retry_at").is_null()
                                               ? 60
                                               : std::clamp<Time>(now - build.at("completed_at").get<Time>() + 60, 60, 900);
                        build["retry_at"] = now + delay;
                    } else if (failure == "artifact-expired" || failure == "served-digest-changed") {
                        require(failure != "served-digest-changed" || entry.contains("prior_served"), "unexpected served digest failure");
                        item.update({{"state", "enrolled"}, {"disposition", "queued"}});
                    } else {
                        require(failure == "artifact-invalid" || failure == "immutable-conflict", "unknown item failure");
                        item["state"] = "failed";
                    }
                    item["reason"] = row.at("reason");
                }
                item["eligible"] = s.pass() + 1;
            }
            for (const auto& retirement : plan.at("retirements")) {
                const auto oid = outputFor(s, retirement);
                require(s.row("retention_marks", oid).at("publication_id") == pid, "retirement mark lost");
                s.row("outputs", oid)["effective"] = 0;
                s.rows.at("retention_marks").erase(std::to_string(oid));
            }
            s.row("publications", pid).update({{"status", "published"}, {"resulting_commit", report.at("commit")}, {"settled_at", now}});
            const auto point = s.insert("rollback_points",
                                        {{"name", doc.at("operation")}, {"publication_id", pid}, {"target_commit", report.at("commit")}});
            for (const auto& output : s.rows.at("outputs")) {
                if (number(output, "effective")) {
                    s.rows.at("rollback_members")[Json::array({point, output.at("id")}).dump()] = {{"point_id", point},
                                                                                                   {"output_id", output.at("id")}};
                }
            }
            auto keep = retained(s);
            if (const auto pending = find(s.rows.at("restores"), "status", "waiting")) {
                keep.insert(number(s.row("restores", pending), "point_id"));
            }
            std::erase_if(s.rows.at("rollback_members").get_ref<Json::object_t&>(), [&](const auto& member) {
                return !keep.contains(number(member.second, "point_id"));
            });
            attempt["settled"] = 1;
        }
        void finishRestore(State& s, Json& attempt, const Json& report) {
            auto& restore = s.row("restores", find(s.rows.at("restores"), "document_id", attempt.at("document_id")));
            const auto& point = s.row("rollback_points", number(restore, "point_id"));
            require(report.at("target") == point.at("name") && report.at("commit") == point.at("target_commit"), "restore result mismatch");
            for (auto& output : s.rows.at("outputs")) {
                const bool present = s.rows.at("rollback_members").contains(Json::array({point.at("id"), output.at("id")}).dump());
                output["effective"] = int(present);
                const auto& req = s.row("requests", number(output, "request_id"));
                auto& item = s.row("items", number(req, "item_id"));
                if (item.at("selected_revision") == req.at("revision") && item.at("identity") == req.at("identity")) {
                    item.update({{"state", present ? "published" : "built"},
                                 {"disposition", ""},
                                 {"eligible", s.pass() + 1},
                                 {"attempt_id", output.at("artifact_attempt_id")}});
                }
            }
            restore["status"] = "restored";
            attempt["settled"] = 1;
            s.index();
        }
    } // namespace
    Result Scheduler::claim(State& s, const Text& kind, const Text& op, const Json& who, Time now) const {
        Result result{409, "stale attempt or foreign run"};
        const auto* found = s.attempt(kind, op, number(who, "attempt"));
        if (found && number(who, "run_attempt") == 1 && number(who, "run_id") &&
            latest(s, number(*found, "document_id")) == number(*found, "id") && found->at("run_state") != "superseded" &&
            (!number(*found, "run_id") || found->at("run_id") == who.at("run_id")) && (reserved(*found) || number(*found, "claimed_at"))) {
            auto& attempt = s.row("attempts", number(*found, "id"));
            if (!number(attempt, "claimed_at")) {
                attempt.update({{"claimed_at", now}, {"run_state", "claimed"}, {"run_id", who.at("run_id")}, {"dispatch_state", "sent"}});
            }
            Json grant = who;
            grant.update({{"id", op}, {"granted", true}, {"document_sha256", sha256(str(document(s, attempt), "body"))}});
            result = {200, grant.dump()};
        }
        return result;
    }
    Result Scheduler::report(State& s, const Text& kind, const Text& op, const Json& report, Time now) const {
        Result result{409, "stale report or foreign owner"};
        const auto* found = s.attempt(kind, op, number(report, "attempt"));
        if (found && number(*found, "claimed_at") && number(report, "run_attempt") == 1 && found->at("run_id") == report.at("run_id")) {
            auto& attempt = s.row("attempts", number(*found, "id"));
            if (report.at("status") == "finished" && !attempt.at("report").is_null()) {
                if (attempt.at("report") == report.dump()) {
                    result = {};
                }
            } else if (!number(attempt, "settled") && attempt.at("run_state") != "superseded") {
                if (report.at("status") == "started") {
                    if (!number(attempt, "started_at")) {
                        attempt["started_at"] = now;
                    }
                } else {
                    require(report.at("status") == "finished", "unknown report");
                    attempt["report"] = report.dump();
                    if (report.at("outcome") == "built") {
                        require(number(report, "artifact_id") && digest(report.at("artifact_digest"), 64) &&
                                    report.at("inventory").is_array() && !report.at("inventory").empty(),
                                "invalid build inventory");
                        std::set<Text> files, names;
                        for (const auto& split : report.at("inventory")) {
                            const auto file = str(split, "file"), name = str(split, "name");
                            auto relations = [&](const char* field) {
                                const auto& list = split.at(field);
                                return list.is_array() && std::ranges::all_of(list, &Json::is_string);
                            };
                            require(digest(split.at("sha256"), 64) && !file.empty() && file != "." && file != ".." && file.size() <= 255 &&
                                        file.find('/') == Text::npos && files.insert(file).second && !name.empty() && name.size() <= 240 &&
                                        names.insert(name).second && !str(split, "version").empty() &&
                                        str(split, "version").size() <= 255 && !str(split, "arch").empty() &&
                                        str(split, "arch").size() <= 100 && relations("runtime_dependencies") && relations("provides"),
                                    "invalid split inventory");
                        }
                    } else if (report.at("outcome") != "failed") {
                        if (kind == "publish") {
                            finishPublication(s, attempt, report, now);
                        } else {
                            finishRestore(s, attempt, report);
                        }
                    }
                }
                result = {};
            } else if (report.at("status") == "started" && !attempt.at("report").is_null()) {
                result = {};
            }
        }
        return result;
    }
    Result Scheduler::dispatchFailed(State& s, Id aid, int status, Time now) const {
        auto& a = s.row("attempts", aid);
        if (!number(a, "run_id") && reserved(a)) {
            auto failures = number(a, "dispatch_failures") + 1;
            bool ambiguous = number(a, "uncertain") || status < 400 || status >= 500;
            a.update({{"dispatch_failures", failures}, {"uncertain", int(ambiguous)}});
            if (!ambiguous && failures >= 4) {
                a.update({{"run_state", "completed"},
                          {"completed_at", now},
                          {"report", Json{{"outcome", "failed"}, {"reason", "dispatch rejected " + std::to_string(status)}}.dump()}});
            } else if (now < static_cast<Time>(number(a, "dispatched_at")) + config.queue) {
                a.update({{"dispatch_state", "pending"}, {"retry_at", now + (1 << std::min<Id>(failures, 6))}});
            }
        }
        return {};
    }
    Result Scheduler::observed(State& s, Id aid, const Json& run, Time now) const {
        auto& a = s.row("attempts", aid);
        a["poll_at"] = now + config.poll;
        if (reserved(a)) {
            if (run.contains("id") && (!number(a, "run_id") || a.at("run_id") == run.at("id"))) {
                a.update({{"run_id", run.at("id")}, {"dispatch_state", "sent"}});
                if (run.contains("queue_seconds")) {
                    a["queue_seconds"] = run.at("queue_seconds");
                }
                if (run.at("status") == "completed") {
                    a.update({{"completed_at", now}, {"run_state", "completed"}, {"conclusion", run.at("conclusion")}});
                } else if (now >= static_cast<Time>(number(a, "claimed_at") ? number(a, "claimed_at") + config.execution
                                                                            : number(a, "dispatched_at") + config.queue)) {
                    a["cancel_requested"] = 1;
                }
            } else if (run.value("no_live_match", false) && !number(a, "run_id") &&
                       now >= static_cast<Time>(number(a, "dispatched_at")) + config.queue) {
                a.update({{"run_state", "superseded"}, {"settled", 1}});
                const auto replacement = newAttempt(s, number(a, "document_id"), now);
                if (document(s, a).at("kind") == "build") {
                    s.row("items", requestItem(s, a))["attempt_id"] = replacement;
                }
            }
        }
        return {};
    }
    Result Scheduler::action(State& s, const Text& name, const Json& body) const {
        Result result{400, "invalid owner action"};
        const bool restoring = find(s.rows.at("restores"), "status", "waiting") || find(s.rows.at("restores"), "status", "active");
        if (name == "dispatch-paused" && body.at("paused").is_boolean() && (body.at("paused") == true || !restoring)) {
            s.rows.at("coreci_schema").front()["paused"] = int(body.at("paused").get<bool>());
            result = {};
        } else if (name == "restore") {
            const auto point = find(s.rows.at("rollback_points"), "name", body.at("target"));
            const bool reserved = std::ranges::any_of(s.rows.at("publications"), [&](const Json& pub) {
                const bool live = pub.at("status") == "active" || pub.at("status") == "retry";
                const auto ref =
                    live ? Json::parse(str(s.row("documents", number(pub, "document_id")), "body")).value("rotate", Json()) : Json();
                return !ref.is_null() && ref.at("name") == body.at("target");
            });
            if (reserved) {
                result = {409, "rotation in progress"};
            } else if (point && !restoring && retained(s).contains(point)) {
                const auto& row = s.row("rollback_points", point);
                const auto doc = makeDocument(s, "restore", "r", {{"target", row.at("name")}, {"commit", row.at("target_commit")}});
                s.insert("restores", {{"document_id", doc}, {"point_id", point}, {"status", "waiting"}, {"reason", ""}});
                s.rows.at("coreci_schema").front()["paused"] = 1;
                result = {};
            } else {
                result = {409, "ineligible rollback point or pending restore"};
            }
        } else if (name == "retry" && body.contains("publication") && !writer(s)) {
            const auto doc = find(s.rows.at("documents"), "operation", body.at("publication"));
            const auto id = find(s.rows.at("publications"), "document_id", doc);
            if (id && s.row("publications", id).at("status") == "failed") {
                const auto plan = Json::parse(str(s.row("documents", doc), "body"));
                const auto allowed = retiring(s, std::time(nullptr), plan.at("items"));
                const bool eligible =
                    plan.value("rotate", Json()) == rotation(s) && std::ranges::all_of(plan.at("retirements"), [&](const Json& row) {
                        return std::ranges::find(allowed, row) != allowed.end();
                    });
                for (const auto& row : plan.at("items")) {
                    s.row("items", number(row, "item"))["disposition"] = "";
                }
                if (eligible) {
                    mark(s, id, plan.at("retirements"));
                }
                s.row("publications", id)["status"] = eligible ? "retry" : "ineligible";
                result = {};
            }
        } else if (name == "retry" && body.contains("item")) {
            for (auto& ptr : s.nodes) {
                auto& item = *ptr->item;
                if (key(s, item) == str(body, "item") && item.at("reason") != "cycle" &&
                    (item.at("state") == "failed" || item.at("disposition") == "blocked")) {
                    item.update({{"state", "enrolled"}, {"disposition", ""}, {"reason", ""}, {"eligible", s.pass() + 1}});
                    result = {};
                }
            }
        }
        return result;
    }
    Json itemHistory(const State& s, const Text& name) {
        Json result;
        for (const auto& item : s.rows.at("items")) {
            if (key(s, item) == name) {
                result = {{"attempts", Json::array()}, {"entries", Json::array()}};
                for (const auto& a : s.rows.at("attempts")) {
                    const auto& doc = document(s, a);
                    if (doc.at("kind") == "build" && requestItem(s, a) == number(item, "id")) {
                        const auto input = Json::parse(str(doc, "body"));
                        const auto report = a.at("report").is_null() ? Json::object() : Json::parse(str(a, "report"));
                        auto timings = report.value("timings", Json::object());
                        for (auto field : {"claimed_at", "started_at", "completed_at", "queue_seconds"}) {
                            if (!a.at(field).is_null()) {
                                timings[field] = a.at(field);
                            }
                        }
                        result["attempts"].push_back({{"attempt", a.at("number")},
                                                      {"revision", input.at("revision")},
                                                      {"run", a.at("run_id")},
                                                      {"run_state", a.at("run_state")},
                                                      {"outcome", report.value("outcome", "")},
                                                      {"reason", report.value("reason", "")},
                                                      {"timings", timings},
                                                      {"bindings", input.at("closure")}});
                    }
                }
                for (const auto& out : s.rows.at("outputs")) {
                    const auto& req = s.row("requests", number(out, "request_id"));
                    if (req.at("item_id") == item.at("id")) {
                        result["entries"].push_back(
                            {{"revision", req.at("revision")}, {"identity", req.at("identity")}, {"effective", out.at("effective")}});
                    }
                }
            }
        }
        return result;
    }

    Json view(const State& s, const Options& options, Time now) {
        Json items = Json::array(), ready = Json::array(), slots = Json::array(), pubs = Json::array(), points = Json::array(), waiting;
        Json reservations{{"slots", options.slots}, {"publication", 0}, {"running", 0}, {"queued", 0}};
        for (const auto& ptr : s.nodes) {
            const auto& node = *ptr;
            const auto& item = *node.item;
            auto condition = node.waiting ? Text("waiting") : str(item, "disposition");
            const auto stage = condition.empty() ? str(item, "state") : condition;
            Json detail{{"id", key(s, item)},
                        {"package", package(s, item).at("name")},
                        {"repo", repository(s, item).at("name")},
                        {"version", release(s, item).at("version")},
                        {"target", s.row("targets", number(item, "target_id")).at("name")},
                        {"revision", item.at("selected_revision")},
                        {"state", item.at("state")},
                        {"identity", item.at("identity")},
                        {"reason", item.at("reason")},
                        {"order", item.at("release_id")},
                        {"eligible", item.at("eligible")},
                        {"condition", condition},
                        {"stage", stage},

                        {"retryable", item.at("reason") != "cycle" && (item.at("state") == "failed" || condition == "blocked")}};
            if (condition == "waiting" || condition == "blocked") {
                const auto cause = std::ranges::find_if(node.dependencies, [](auto* child) {
                    return child->item->at("state") != "published";
                });
                detail["blocker"] = cause == node.dependencies.end() ? detail.at("id") : Json(key(s, *(*cause)->item));
            }
            if (condition == "queued") {
                ready.push_back(detail.at("id"));
            }
            if (number(item, "attempt_id")) {
                const auto& a = s.row("attempts", number(item, "attempt_id"));
                if (item.at("state") == "processing") {
                    detail["stage"] = a.at("run_state") == "completed" ? "completed_awaiting_report"
                                      : !a.at("report").is_null()      ? "report_received_awaiting_completion"
                                      : a.at("claimed_at").is_null()   ? "queued_on_github"
                                                                       : "build_running";
                }
                detail.update(
                    {{"request", document(s, a).at("operation")}, {"run", a.at("run_id")}, {"finished_at", number(a, "completed_at")}});
            }
            items.push_back(std::move(detail));
        }
        for (const auto& a : s.rows.at("attempts")) {
            const auto& doc = document(s, a);
            auto kind = str(doc, "kind");
            if (reserved(a) || (!number(a, "settled") && kind != "build")) {
                const bool claimed = number(a, "claimed_at");
                const auto* bucket = kind == "build" ? (claimed ? "running" : "queued") : "publication";
                Json slot{{"kind", kind == "publish" ? "publication" : kind},
                          {"item", doc.at("operation")},
                          {"revision", nullptr},
                          {"attempt", a.at("number")},
                          {"run", a.at("run_id")},
                          {"since", claimed ? a.at("claimed_at") : a.at("dispatched_at")},
                          {"stage", reserved(a) ? (claimed ? "running" : "queued_on_github") : "awaiting_report"}};
                if (kind == "build") {
                    const auto& item = s.row("items", requestItem(s, a));
                    slot["item"] = key(s, item);
                    slot["revision"] = item.at("selected_revision");
                }
                if (kind == "publish") {
                    slot["item_count"] = Json::parse(str(doc, "body")).at("items").size();
                }
                if (reserved(a)) {
                    reservations[bucket] = number(reservations, bucket) + 1;
                    slots.push_back(slot);
                } else {
                    waiting = slot;
                }
            }
        }
        for (const auto& p : s.rows.at("publications")) {
            pubs.push_back({{"id", s.row("documents", number(p, "document_id")).at("operation")},
                            {"reconciled", p.at("status") != "active"},
                            {"status", p.at("status")},
                            {"reason", p.at("reason")}});
        }
        for (auto point : retained(s)) {
            points.push_back(s.row("rollback_points", point).at("name"));
        }
        auto restores = s.rows.at("restores");
        for (auto& restore : restores) {
            restore["target"] = s.row("rollback_points", number(restore, "point_id")).at("name");
        }
        return {{"pass", s.pass()},
                {"paused", s.paused()},
                {"generated_at", now},
                {"discovery_ready", s.recovered && !s.rows.at("repositories").empty()},
                {"ready", ready},
                {"items", items},
                {"slots", slots},
                {"reservations", reservations},
                {"publications", pubs},
                {"rollback_points", points},
                {"restores", restores},
                {"workflow_repository", options.workflowRepository},
                {"publication_awaiting_report", waiting},
                {"dispatch_gate", s.paused() ? "paused" : "open"},
                {"publication_next", find(s.rows.at("items"), "state", "built") && !writer(s)}};
    }
} // namespace coreci
