#include "Scheduler.h"

#include "Version.h"

#include <openssl/sha.h>
#include <ranges>

namespace coreci {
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
    Scheduler::Scheduler(Options options)
        : config(std::move(options)) {
    }
    const Options& Scheduler::options() const {
        return config;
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
        const Text& str(const Json& j, const char* key) {
            return j.at(key).get_ref<const Text&>();
        }
        template <class M, class K>
        Id lookup(const M& map, const K& key) {
            const auto it = map.find(key);
            return it == map.end() ? 0 : it->second;
        }
        template <class T>
        Json wire(const std::optional<T>& v) {
            return v ? Json(*v) : Json(nullptr);
        }
        const Release& release(const Changes& s, const Item& i) {
            return s.get<Release>(i.release_id);
        }
        const Package& package(const Changes& s, const Item& i) {
            return s.get<Package>(release(s, i).package_id);
        }
        const Repository& repository(const Changes& s, const Item& i) {
            return s.get<Repository>(package(s, i).repository_id);
        }
        Text key(const Changes& s, const Item& i) {
            return package(s, i).name + "/" + release(s, i).version + "/" + s.get<Target>(i.target_id).name;
        }
        bool taken(const Item& i) {
            return i.disposition == "queued" || i.state == ItemState::Processing || i.state == ItemState::Built;
        }
        template <class R>
        Id named(const Changes& s, const Text& name) {
            return s.match<R>([&](const R& r) {
                return r.name == name;
            });
        }
        void enroll(Changes& s, Id rid, const Json& decl) {
            for (const auto& name : decl.at("targets")) {
                const auto target = named<Target>(s, name);
                if (target && !s.match<Item>([&](const Item& i) {
                        return i.release_id == rid && i.target_id == target;
                    })) {
                    SeedKey key{decl.at("package"), s.get<Release>(rid).version, name};
                    auto* seed = s.find<Seed>(key);
                    Item item{.id = s.next<Item>(),
                              .release_id = rid,
                              .target_id = target,
                              .eligible = s.pass() + 1,
                              .next_revision = seed ? seed->next_revision : 1};
                    s.put(item);
                    if (seed) {
                        s.erase<Seed>(key);
                    }
                    s.graphChanged = true;
                }
            }
        }
        void reset(Item& item, Id eligible) {
            item.state = ItemState::Enrolled;
            item.disposition = "";
            item.reason.clear();
            item.eligible = eligible;
        }
    } // namespace
    Result Scheduler::admit(Changes& s, const Text& repo, const Text& tag, const Text& commit) const {
        Result r;
        auto id = named<Repository>(s, repo);
        if (!id || !stableTag(tag) || !s.get<Repository>(id).declaration) {
            r = {400, "invalid release or repository"};
        } else {
            auto decl = (s.get<Repository>(id).declaration.value());
            auto pkg = named<Package>(s, decl.at("package"));
            auto version = tag.substr(1);
            auto prior = s.match<Release>([&](const Release& r) {
                return r.package_id == pkg && r.version == version;
            });
            if (!prior) {
                auto rid = s.next<Release>();
                s.put(Release{rid, pkg, version, commit});
                enroll(s, rid, decl);
            } else if (s.get<Release>(prior).source_commit != commit) {
                r = {409, "retag conflict"};
            }
        }
        return r;
    }
    Result Scheduler::declarations(Changes& s, const Json& catalog, const Json& decls, const Json& releases) const {
        Result result;
        std::set<Id> targets, repos;
        for (const auto& [name, env] : catalog.items()) {
            auto id = named<Target>(s, name);
            if (!id || !s.get<Target>(id).environment || *s.get<Target>(id).environment != env) {
                if (!id) {
                    id = s.next<Target>();
                }
                s.put(Target{id, name, std::optional{env}});
                targets.insert(id);
            }
        }
        s.each<Target>([&](Target t) {
            if (t.environment && !catalog.contains(t.name)) {
                targets.insert(t.id);
                t.environment.reset();
                s.put(t);
            }
        });
        s.each<Repository>([&](Repository r) {
            if (r.declaration && !decls.contains(r.name)) {
                repos.insert(r.id);
                r.declaration.reset();
                s.put(r);
            }
        });
        for (const auto& [name, data] : decls.items()) {
            auto id = named<Repository>(s, name);
            if (!id || !s.get<Repository>(id).declaration || s.get<Repository>(id).ci_tree != str(data, "tree")) {
                if (!id) {
                    id = s.next<Repository>();
                }
                repos.insert(id);
                s.put(Repository{id, name, data.at("branch"), data.at("ci_commit"), data.at("tree"), std::optional{data}});
            }
            auto pkg = named<Package>(s, data.at("package"));
            if (!pkg) {
                pkg = s.next<Package>();
                s.put(Package{pkg, data.at("package"), id});
            } else if (s.get<Package>(pkg).repository_id != id) {
                result = {409, "package already owned"};
            }
            std::optional<Version> highest;
            s.each<Release>([&](const Release& r) {
                if (r.package_id == pkg) {
                    highest = std::max(highest, Version::parse(r.version));
                    if (repos.contains(id) || !targets.empty()) {
                        enroll(s, r.id, data);
                    }
                }
            });
            std::vector<const Json*> tags;
            for (const auto& tag : releases) {
                if (tag.at("repo") == name && stableTag(str(tag, "tag"))) {
                    tags.push_back(&tag);
                }
            }
            std::ranges::sort(tags, {}, [](const auto* tag) {
                return Version::parse(str(*tag, "tag"));
            });
            for (auto* tag : tags) {
                if ((!highest && tag == tags.back()) || (highest && Version::parse(str(*tag, "tag")) >= highest)) {
                    auto admitted = admit(s, name, str(*tag, "tag"), str(*tag, "commit"));
                    if (admitted.code != 200) {
                        result = admitted;
                    }
                }
            }
        }
        if (!targets.empty() || !repos.empty()) {
            s.each<Item>([&](Item i) {
                if (!taken(i) && (targets.contains(i.target_id) || repos.contains(repository(s, i).id))) {
                    reset(i, s.pass() + 1);
                    s.put(i);
                }
            });
            s.graphChanged = true;
        }
        return result;
    }
    namespace {
        const Document& document(const Changes& s, const Attempt& a) {
            return s.get<Document>(a.document_id);
        }
        Id requestItem(const Changes& s, const Attempt& a) {
            return s.get<Request>(a.document_id).item_id;
        }
        const std::vector<Id>& closure(const Changes& s, Id req) {
            static const std::vector<Id> empty;
            const auto at = s.base.bindings.find(req);
            return at == s.base.bindings.end() ? empty : at->second;
        }
        bool available(const Changes& s, Id id) {
            return s.get<Output>(id).effective && !s.find<Mark>(id);
        }
        bool bindable(const Changes& s, Id output) {
            return available(s, output) && std::ranges::all_of(closure(s, s.get<Output>(output).request_id), [&](Id id) {
                       return available(s, id);
                   });
        }
        Json inventory(const Changes& s, Id output) {
            auto result = Json::array();
            auto i = s.base.inventories.find(output);
            if (i != s.base.inventories.end()) {
                for (auto id : i->second) {
                    const auto& r = s.get<Inventory>(id);
                    result.push_back({{"name", r.name},
                                      {"version", r.version},
                                      {"arch", r.arch},
                                      {"sha256", r.sha256},
                                      {"served_sha256", r.served_sha256},
                                      {"path", r.path},
                                      {"provides", r.provides},
                                      {"runtime_dependencies", r.runtime_dependencies}});
                }
            }
            return result;
        }
        Json binding(const Changes& s, Id out) {
            auto req = s.get<Output>(out).request_id;
            auto b = s.get<Document>(req).body;
            b.erase("closure");
            b.erase("contract");
            b["identity"] = s.get<Request>(req).identity;
            b["inventory"] = inventory(s, out);
            return b;
        }
        struct Pick {
            Text condition, reason, identity;
            std::vector<Id> bound;
            Json inputs;
        };
        bool later(const Version* a, const Version* b) {
            return a && (!b || *a > *b);
        }
        Pick select(const Changes& s, const Node& n, Id cutoff, bool freeze = false) {
            Pick p;
            const auto& i = s.item(n);
            const auto& repo = repository(s, i);
            const auto& t = s.get<Target>(i.target_id);
            std::map<Text, Id> chosen;
            if (!repo.declaration || !t.environment) {
                p.condition = "blocked";
                p.reason = "target missing";
            } else {
                const auto& decl = *repo.declaration;
                const auto& family = str(*t.environment, "family");
                bool ow = family == "apk" || family == "ipk";
                if (i.state != ItemState::Published) {
                    if (!n.version.satisfies(str(decl, "releases"))) {
                        p.condition = "unsupported";
                        p.reason = "release outside declaration range";
                    } else if (std::ranges::find(decl.at("targets"), Json(t.name)) == decl.at("targets").end()) {
                        p.condition = "blocked";
                        p.reason = "target missing";
                    } else if (!decl.at("build").contains(ow ? "openwrt" : family) ||
                               (ow && !decl.at("build").contains("openwrt_register"))) {
                        p.condition = "unsupported";
                        p.reason = "no " + family + " hook declared";
                    }
                }
                const bool supported = p.condition.empty();
                for (const auto& dep : decl.at("depends_on")) {
                    if (supported && p.condition != "waiting") {
                        Id best{}, revision{};
                        const Version *published = nullptr, *pending = nullptr, *idle = nullptr;
                        bool failed = false, unregistered = false;
                        for (const auto* child : n.dependencies) {
                            const auto& c = s.item(*child);
                            const auto* v = &child->version;
                            if (c.eligible <= cutoff && child->package.name == str(dep, "package")) {
                                if ((taken(c) || s.waiting(*child)) && later(v, pending)) {
                                    pending = v;
                                } else if (c.state == ItemState::Enrolled && c.disposition.empty() && later(v, idle)) {
                                    idle = v;
                                }
                                failed |= c.state == ItemState::Failed || c.disposition == "blocked";
                                auto out = child->outputs.begin();
                                bool chosenChild = false;
                                while (c.reason != "cycle" && !chosenChild && out != child->outputs.end() &&
                                       (later(v, published) || (*v == *published && out->first > revision))) {
                                    const auto req = s.get<Output>(out->second).request_id;
                                    if (bindable(s, out->second)) {
                                        if (ow && s.get<Document>(req).body.value("openwrt_register", "").empty()) {
                                            unregistered = true;
                                        } else {
                                            published = v;
                                            revision = out->first;
                                            best = out->second;
                                            chosenChild = true;
                                        }
                                    }
                                    ++out;
                                }
                            }
                        }
                        if (later(pending, published)) {
                            p.condition = "waiting";
                            p.reason = "newer prerequisite in progress";
                        } else if (later(idle, published)) {
                            if (p.condition.empty()) {
                                p.condition = "idle";
                            }
                        } else if (!best) {
                            p.condition = "blocked";
                            p.reason = failed         ? "prerequisite failed"
                                       : unregistered ? "dependency lacks openwrt_register"
                                                      : "range unsatisfiable or target missing";
                        } else {
                            auto deps = closure(s, s.get<Output>(best).request_id);
                            deps.push_back(best);
                            for (auto id : deps) {
                                const auto& owner = s.get<Item>(s.get<Request>(s.get<Output>(id).request_id).item_id);
                                auto [at, added] = chosen.emplace(package(s, owner).name, id);
                                if (added) {
                                    p.bound.push_back(id);
                                } else if (at->second != id) {
                                    p.condition = "blocked";
                                    p.reason = "closure conflict";
                                }
                            }
                        }
                    }
                }
                if (freeze && p.condition.empty()) {
                    auto env = *t.environment;
                    env.erase("runner_prefix");
                    Json bound = Json::array(), identities = Json::array();
                    for (auto id : p.bound) {
                        bound.push_back(binding(s, id));
                    }
                    for (const auto& [name, id] : chosen) {
                        const auto& r = s.get<Request>(s.get<Output>(id).request_id);
                        std::map<Text, Text> bytes;
                        for (auto sid : s.base.inventories.at(id)) {
                            const auto& split = s.get<Inventory>(sid);
                            bytes.emplace(split.path, split.served_sha256);
                        }
                        identities.push_back(Json::array({r.identity, r.revision, bytes}));
                    }
                    const auto& tag = release(s, i);
                    p.identity = sha256(Json::array({tag.source_commit, repo.ci_tree, env, "Y", identities}).dump());
                    p.inputs = {{"package", package(s, i).name},
                                {"repository", repo.name},
                                {"commit", tag.source_commit},
                                {"ci_commit", repo.ci_commit},
                                {"version", tag.version},
                                {"target", env},
                                {"closure", bound},
                                {"contract", "Y"}};
                    if (ow) {
                        p.inputs["openwrt_register"] = decl.at("build").at("openwrt_register");
                    }
                }
            }
            if (p.reason == "closure conflict" && std::ranges::any_of(n.dependencies, [&](auto* c) {
                    return taken(s.item(*c)) || s.waiting(*c);
                })) {
                p.condition = "waiting";
                p.reason = "checking dependency refresh";
            }
            return p;
        }
        bool newestAvailable(const Changes& s, const Node& n) {
            const auto group = s.base.ranks.find({n.package.id, n.item.target_id});
            bool newest = false;
            if (group != s.base.ranks.end()) {
                const auto& outputs = group->second;
                auto it = std::find_if(outputs.rbegin(), outputs.rend(), [&](const auto& rank) {
                    return available(s, std::get<2>(rank));
                });
                newest = it != outputs.rend() && std::get<0>(*it) == n.version;
            }
            return newest;
        }
        void evaluate(Changes& s, const Node& n, Id cutoff) {
            const auto& prior = s.item(n);
            bool waiting = false;
            if ((prior.state == ItemState::Enrolled || (prior.state == ItemState::Published && !n.dependencies.empty())) &&
                prior.reason != "cycle" && prior.disposition != "unsupported" && prior.eligible <= cutoff) {
                const auto p = select(s, n, cutoff);
                waiting = prior.state != ItemState::Published && p.condition == "waiting";
                if (prior.state == ItemState::Published) {
                    if (p.condition.empty() && p.bound != closure(s, s.get<Attempt>(*prior.attempt_id).document_id) &&
                        newestAvailable(s, n)) {
                        auto i = prior;
                        reset(i, prior.eligible);
                        i.disposition = "queued";
                        s.put(i);
                    }
                } else {
                    const auto condition = p.condition.empty() ? "queued" : waiting || p.condition == "idle" ? "" : p.condition;
                    const Text reason = condition == "" ? Text{} : p.reason;
                    if (prior.disposition != condition || prior.reason != reason) {
                        auto i = prior;
                        i.disposition = condition;
                        i.reason = reason;
                        s.put(i);
                    }
                }
            }
            s.wait(n, waiting);
        }
        Text operation(const Changes& s, const Text& prefix) {
            return prefix + "." + s.get<Schema>(12).epoch + "." + std::to_string(s.next<Document>());
        }
        Id makeDocument(Changes& s, Kind kind, const Text& prefix, const Json& input) {
            auto id = s.next<Document>();
            s.put(Document{id, operation(s, prefix), kind, input});
            return id;
        }
        Id newAttempt(Changes& s, Id doc, Time now) {
            const auto prior = lookup(s.base.latest, doc);
            auto id = s.next<Attempt>();
            s.put(Attempt{.id = id,
                          .document_id = doc,
                          .number = prior ? s.get<Attempt>(prior).number + 1 : 1,
                          .dispatched_at = now,
                          .poll_at = now});
            return id;
        }
        void build(Changes& s, const Node& n, Time now) {
            auto i = s.item(n);
            auto p = select(s, n, s.pass(), true);
            if (!p.condition.empty()) {
                bool waits = p.condition == "waiting";
                s.wait(n, waits);
                i.disposition = waits || p.condition == "idle" ? "" : p.condition;
                i.reason = waits ? "" : p.reason;
            } else {
                Id doc = i.attempt_id ? s.get<Attempt>(*i.attempt_id).document_id : 0;
                if (!doc || i.identity != p.identity || s.base.outputByRequest.contains(doc)) {
                    p.inputs["revision"] = i.next_revision;
                    const auto& env = *s.get<Target>(i.target_id).environment;
                    doc = makeDocument(s, Kind::Build, str(env, "runner_prefix"), p.inputs);
                    i.selected_revision = i.next_revision++;
                    i.identity = p.identity;
                    s.put(Request{doc, i.id, i.selected_revision, p.identity});
                    for (std::uint32_t pos = 0; pos < p.bound.size(); ++pos) {
                        s.put(Binding{doc, p.bound[pos], pos});
                    }
                }
                i.state = ItemState::Processing;
                i.disposition = "";
                i.reason.clear();
                i.attempt_id = newAttempt(s, doc, now);
            }
            s.put(i);
        }
        Json plannedItem(const Changes& s, const Item& i) {
            const auto& a = s.get<Attempt>(*i.attempt_id);
            const auto& d = document(s, a);
            const auto& report = a.report.value();
            const auto& input = d.body;
            Json entry{{"item", i.id},
                       {"request", d.operation},
                       {"attempt", a.number},
                       {"run_id", a.run_id.value()},
                       {"identity", i.identity.value()},
                       {"package", input.at("package")},
                       {"revision", input.at("revision")},
                       {"version", input.at("version")},
                       {"target", input.at("target")},
                       {"artifact_id", report.at("artifact_id")},
                       {"artifact_digest", report.at("artifact_digest")},
                       {"inventory", report.at("inventory")}};
            if (auto oid = lookup(s.base.outputByRequest, d.id)) {
                entry["prior_served"] = Json::object();
                for (const auto& split : inventory(s, oid)) {
                    entry["prior_served"][str(split, "path")] = split.at("served_sha256");
                }
            }
            return entry;
        }
        Json retiring(const Changes& s, Time now, const Json& planned) {
            std::set<Id> protect;
            if (!s.base.ages.empty() && s.base.ages.begin()->first < now - retentionWindow) {
                for (const auto& n : s.base.nodes) {
                    const auto& i = s.item(*n);
                    if (i.attempt_id && (i.state == ItemState::Processing || i.state == ItemState::Built ||
                                         ((i.state == ItemState::Failed || i.disposition == "queued") &&
                                          i.identity == select(s, *n, s.pass(), true).identity))) {
                        const auto refs = closure(s, s.get<Attempt>(*i.attempt_id).document_id);
                        protect.insert(refs.begin(), refs.end());
                    }
                }
            }
            return retirements(s, now, planned, protect);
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
        bool fits(const Changes& s, const Json& plan) {
            Json rows = Json::array();
            for (const auto& item : plan.at("items")) {
                auto splits = expectedInventory(item);
                for (auto& split : splits) {
                    const auto [first, last] =
                        s.base.native.equal_range({str(split, "name"), str(split, "version"), str(split, "arch"), str(split, "sha256")});
                    for (auto it = first; it != last; ++it) {
                        const auto& known = s.get<Inventory>(it->second);
                        if (known.path.size() > str(split, "path").size()) {
                            split["path"] = known.path;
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
        Id outputFor(const Changes& s, const Json& row) {
            return lookup(s.base.byId.at(row.at("item"))->outputs, row.at("revision").get<Id>());
        }
        void mark(Changes& s, Id pub, const Json& retire) {
            for (const auto& row : retire) {
                auto id = outputFor(s, row);
                require(id && available(s, id), "retired output unavailable");
                s.put(Mark{id, pub});
            }
        }
        template <class R>
        Id inState(const Changes& s, const std::set<Id>& ids, std::string_view state) {
            Id result{};
            for (auto id : ids) {
                if (!result && s.get<R>(id).status == state) {
                    result = id;
                }
            }
            for (const auto& [id, edit] : s.delta<R>()) {
                const auto& r = edit.row;
                if ((!result || id < result) && r && r->status == state) {
                    result = id;
                }
            }
            return result;
        }
        bool writer(const Changes& s) {
            return s.writerRun || inState<Publication>(s, s.base.writers, "active") || inState<Restore>(s, s.base.intents, "active");
        }
        bool due(Time t, Time now, Result& result) {
            if (t > now) {
                result.deadline = std::min(result.deadline, t);
            }
            return t <= now;
        }
        Json rotation(const Changes& s) {
            auto refs = s.base.retained;
            Json target;
            if (refs.size() >= 3) {
                for (auto id : s.base.intents) {
                    refs.erase(s.get<Restore>(id).point_id);
                }
                if (!refs.empty()) {
                    const auto& p = s.get<Point>(*refs.begin());
                    target = {{"name", p.name}, {"commit", p.target_commit}};
                }
            }
            return target;
        }
        void publish(Changes& s, Time now, const Options& options, Result& result, const std::vector<Id>& built) {
            Json plan{{"publication", operation(s, "p")}, {"items", Json::array()}, {"retirements", Json::array()}};
            for (auto id : built) {
                auto i = s.get<Item>(id);
                const auto& a = s.get<Attempt>(*i.attempt_id);
                if (due(std::max(a.completed_at.value_or(0) + options.batch, a.retry_at.value_or(0)), now, result)) {
                    auto entry = plannedItem(s, i);
                    plan["items"].push_back(entry);
                    if (!fits(s, plan)) {
                        plan["items"].erase(plan["items"].end() - 1);
                        if (!fits(s,
                                  {{"publication", plan.at("publication")},
                                   {"items", Json::array({entry})},
                                   {"retirements", Json::array()}})) {
                            i.state = ItemState::Failed;
                            i.reason = "report too large";
                            s.put(i);
                        }
                    }
                }
            }
            auto retire = retiring(s, now, plan.at("items"));
            for (const auto& r : retire) {
                plan["retirements"].push_back(r);
                if (!fits(s, plan)) {
                    plan["retirements"].erase(plan["retirements"].end() - 1);
                }
            }
            if (plan["items"].empty() && !plan["retirements"].empty() && s.base.failedRetirements.contains(plan.at("retirements").dump())) {
                plan["retirements"].clear();
            }
            if (!plan["items"].empty() || !plan["retirements"].empty()) {
                plan["rotate"] = rotation(s);
                plan["predecessor"] = wire(s.base.predecessor);
                auto doc = makeDocument(s, Kind::Publish, "p", plan);
                auto pub = s.next<Publication>();
                s.put(Publication{.id = pub, .document_id = doc, .status = "active"});
                mark(s, pub, plan.at("retirements"));
                newAttempt(s, doc, now);
            }
        }
        void settle(Changes& s, const Attempt& a, Time now, const Options& opts, Result& result) {
            auto settled = [&] {
                auto update = attemptFields(a);
                update.settled = true;
                s.put(std::move(update));
            };
            const auto& d = document(s, a);
            if (!a.settled && a.run_state == RunState::Completed) {
                if (d.kind == Kind::Build) {
                    if (a.report || due(a.completed_at.value() + opts.grace, now, result)) {
                        const Json r =
                            a.report ? (a.report.value()) : Json{{"outcome", "failed"}, {"reason", "completed without final report"}};
                        auto i = s.get<Item>(requestItem(s, a));
                        i.state = parseEnum<ItemState>(str(r, "outcome"));
                        i.eligible = s.pass() + 1;
                        i.reason = r.value("reason", "");
                        s.put(i);
                        settled();
                    }
                } else if (due(*a.completed_at + (a.report ? std::min<Time>(900, 60 * a.number) : opts.grace), now, result)) {
                    if (a.report && a.number >= 4) {
                        const auto reason = a.report->at("reason").get<Text>();
                        if (d.kind == Kind::Publish) {
                            auto pub = s.get<Publication>(s.base.publicationByDoc.at(d.id));
                            pub.status = "failed";
                            pub.reason = reason;
                            s.put(pub);
                            const auto& plan = d.body;
                            for (const auto& entry : plan.at("items")) {
                                auto i = s.get<Item>(entry.at("item"));
                                i.disposition = "publication failed";
                                s.put(i);
                            }
                            for (const auto& row : plan.at("retirements")) {
                                s.erase<Mark>(outputFor(s, row));
                            }
                        } else {
                            auto r = s.get<Restore>(s.base.restoreByDoc.at(d.id));
                            r.status = "failed";
                            r.reason = reason;
                            s.put(r);
                        }
                        settled();
                    } else if (s.slots < opts.slots) {
                        settled();
                        newAttempt(s, d.id, now);
                    }
                }
            }
        }
    } // namespace
    Result Scheduler::turn(Changes& s, Time now) const {
        Result result;
        if (s.recovered) {
            for (auto aid : s.base.open) {
                settle(s, s.get<Attempt>(aid), now, config, result);
            }
            if (!s.durable()) {
                auto cutoff = s.pass();
                if ((!cutoff || s.get<Pass>(cutoff).scanned) && std::ranges::any_of(s.base.nodes, [&](const auto& n) {
                        return s.item(*n).eligible > cutoff;
                    })) {
                    s.put(Pass{cutoff + 1, now, false});
                } else {
                    if (cutoff && !s.get<Pass>(cutoff).scanned) {
                        auto p = s.get<Pass>(cutoff);
                        p.scanned = true;
                        s.put(p);
                    }
                    std::vector<const Node*> ready;
                    std::vector<Id> built;
                    bool processing = false;
                    for (const auto& n : s.base.nodes) {
                        evaluate(s, *n, cutoff);
                        const auto& i = s.item(*n);
                        processing |= i.state == ItemState::Processing;
                        if (i.eligible <= cutoff) {
                            if (i.disposition == "queued") {
                                ready.push_back(n.get());
                            } else if (i.state == ItemState::Built && i.disposition != "publication failed") {
                                built.push_back(i.id);
                            }
                        }
                    }
                    if (s.slots < config.slots && !writer(s)) {
                        if (auto id = inState<Restore>(s, s.base.intents, "waiting"); id && !processing) {
                            auto r = s.get<Restore>(id);
                            newAttempt(s, r.document_id, now);
                            r.status = "active";
                            s.put(r);
                        } else if (!s.paused()) {
                            if (auto id = inState<Publication>(s, s.base.writers, "retry")) {
                                auto p = s.get<Publication>(id);
                                p.status = "active";
                                s.put(p);
                                newAttempt(s, p.document_id, now);
                            } else if ((!s.base.ages.empty() && due(s.base.ages.begin()->first + retentionWindow + 1, now, result)) ||
                                       !built.empty()) {
                                publish(s, now, config, result, built);
                            }
                        }
                    }
                    if (!s.paused() && s.slots < config.slots) {
                        std::ranges::sort(ready, {}, [&](const Node* n) {
                            return Pair{s.item(*n).release_id, n->item.id};
                        });
                        for (auto* n : ready) {
                            if (s.slots < config.slots) {
                                build(s, *n, now);
                            }
                        }
                    }
                }
            }
        }
        return result;
    }
    namespace {
        void putOutput(Changes& s, const Item& i, const Json& splits, Time now) {
            const auto aid = *i.attempt_id, doc = s.get<Attempt>(aid).document_id;
            if (auto oid = lookup(s.base.outputByRequest, doc)) {
                auto prior = inventory(s, oid);
                require(std::is_permutation(prior.begin(), prior.end(), splits.begin(), splits.end()), "republished inventory changed");
                auto o = s.get<Output>(oid);
                o.effective = true;
                o.published_at = now;
                s.put(o);
            } else {
                oid = s.next<Output>();
                s.put(Output{oid, doc, aid, now, true});
                for (const auto& r : splits) {
                    s.put(Inventory{s.next<Inventory>(),
                                    oid,
                                    r.at("path"),
                                    r.at("name"),
                                    r.at("version"),
                                    r.at("arch"),
                                    r.at("sha256"),
                                    r.at("served_sha256"),
                                    r.at("runtime_dependencies"),
                                    r.at("provides")});
                }
            }
        }
        void finishPublication(Changes& s, Attempt& attempt, const Json& report, Time now) {
            const auto& d = document(s, attempt);
            const auto& plan = d.body;
            const auto pid = s.base.publicationByDoc.at(d.id);
            const auto& result = report.at("result");
            require(digest(report.at("commit"), 40) && result.at("publication") == d.operation &&
                        result.at("retirements") == plan.at("retirements") && result.at("items").is_array() &&
                        result.at("items").size() == plan.at("items").size(),
                    "incomplete publication result");
            std::map<Text, const Json*> results;
            for (const auto& r : result.at("items")) {
                require(results.emplace(str(r, "request"), &r).second, "duplicate result");
            }
            for (const auto& entry : plan.at("items")) {
                const auto& row = *results.at(str(entry, "request"));
                auto i = s.get<Item>(entry.at("item"));
                require(i.state == ItemState::Built && i.selected_revision == entry.at("revision") && i.identity == str(entry, "identity"),
                        "stale publication item");
                const auto outcome = str(row, "outcome");
                if (outcome == "published" || outcome == "already published") {
                    const auto& splits = row.at("inventory");
                    auto expected = expectedInventory(entry);
                    require(splits.size() == expected.size() && splits.is_array(), "split count mismatch");
                    std::set<Text> names, paths;
                    for (const auto& split : splits) {
                        auto old = std::ranges::find_if(expected, [&](const auto& r) {
                            return r.at("name") == split.at("name");
                        });
                        auto rebuilt = split;
                        const auto path = str(split, "path");
                        require(old != expected.end() && names.insert(str(split, "name")).second && paths.insert(path).second &&
                                    path.size() <= 512 && !path.starts_with('/') && path.find("..") == Text::npos &&
                                    digest(split.at("served_sha256"), 64),
                                "invalid reported split");
                        bool known = path == str(*old, "path");
                        if (!known) {
                            const auto [first, last] = s.base.native.equal_range(
                                {str(split, "name"), str(split, "version"), str(split, "arch"), str(split, "sha256")});
                            for (auto it = first; it != last; ++it) {
                                const auto& bin = s.get<Inventory>(it->second);
                                known |= bin.path == path && bin.served_sha256 == str(split, "served_sha256") &&
                                         path.starts_with(entry.at("target").at("family") == "deb"
                                                              ? "apt/" + str(entry.at("target"), "distribution") + "/pool/main/"
                                                              : space(entry));
                            }
                        }
                        rebuilt["path"] = old->at("path");
                        rebuilt["served_sha256"] = old->at("sha256");
                        require(known && rebuilt == *old &&
                                    (entry.at("target").at("family") == "rpm" || split.at("served_sha256") == split.at("sha256")),
                                "inventory mismatch");
                    }
                    putOutput(s, i, splits, now);
                    i.state = ItemState::Published;
                    i.reason = outcome;
                } else {
                    require(outcome == "failed" && row.at("inventory").empty() && row.at("reason").is_string(), "invalid item failure");
                    const auto failure = str(row, "failure");
                    if (failure == "artifact-unavailable") {
                        auto a = attemptFields(s.get<Attempt>(*i.attempt_id));
                        a.retry_at = now + (a.retry_at ? std::clamp<Time>(now - *a.completed_at + 60, 60, 900) : 60);
                        s.put(a);
                    } else if (failure == "artifact-expired" || failure == "served-digest-changed") {
                        require(failure != "served-digest-changed" || entry.contains("prior_served"), "unexpected served digest failure");
                        i.state = ItemState::Enrolled;
                        i.disposition = "queued";
                    } else {
                        require(failure == "artifact-invalid" || failure == "immutable-conflict", "unknown item failure");
                        i.state = ItemState::Failed;
                    }
                    i.reason = row.at("reason");
                }
                i.eligible = s.pass() + 1;
                s.put(i);
            }
            for (const auto& r : plan.at("retirements")) {
                auto oid = outputFor(s, r);
                require(s.get<Mark>(oid).publication_id == pid, "retirement mark lost");
                auto o = s.get<Output>(oid);
                o.effective = false;
                s.put(o);
                s.erase<Mark>(oid);
            }
            auto pub = s.get<Publication>(pid);
            pub.status = "published";
            pub.resulting_commit = str(report, "commit");
            pub.settled_at = now;
            s.put(pub);
            Id point = s.next<Point>();
            s.put(Point{point, d.operation, pid, str(report, "commit")});
            for (auto id : s.base.effective) {
                if (s.get<Output>(id).effective) {
                    s.put(Member{point, id});
                }
            }
            for (const auto& [id, edit] : s.delta<Output>()) {
                const auto& o = edit.row;
                if (o && o->effective && !s.base.effective.contains(id)) {
                    s.put(Member{point, id});
                }
            }
            if (const auto rotate = plan.value("rotate", Json()); !rotate.is_null()) {
                auto removed = s.base.points.at(str(rotate, "name"));
                const auto& members = s.base.rows<Member>();
                for (auto it = members.lower_bound({removed, 0}); it != members.end() && it->first.first == removed; ++it) {
                    s.erase<Member>(it->first);
                }
            }
            attempt.settled = true;
        }
        void finishRestore(Changes& s, Attempt& attempt, const Json& report) {
            auto r = s.get<Restore>(s.base.restoreByDoc.at(attempt.document_id));
            const auto& p = s.get<Point>(r.point_id);
            require(report.at("target") == p.name && report.at("commit") == p.target_commit, "restore result mismatch");
            const auto& members = s.base.rows<Member>();
            std::set<Id> outputs = s.base.effective;
            for (auto it = members.lower_bound({p.id, 0}); it != members.end() && it->first.first == p.id; ++it) {
                outputs.insert(it->first.second);
            }
            for (auto id : outputs) {
                auto o = s.get<Output>(id);
                const bool has = members.contains({p.id, id});
                if (o.effective != has) {
                    o.effective = has;
                    s.put(o);
                }
                const auto& req = s.get<Request>(o.request_id);
                auto i = s.get<Item>(req.item_id);
                if (i.selected_revision == req.revision && i.identity == req.identity) {
                    i.state = has ? ItemState::Published : ItemState::Built;
                    i.disposition = "";
                    i.eligible = s.pass() + 1;
                    i.attempt_id = o.artifact_attempt_id;
                    s.put(i);
                }
            }
            r.status = "restored";
            s.put(r);
            attempt.settled = true;
        }
    } // namespace
    Result Scheduler::claim(Changes& s, const Text& kind, const Text& op, const Json& who, Time now) const {
        Result result{409, "stale attempt or foreign run"};
        auto* found = s.base.attempt(kind, op, who.at("attempt"));
        const Id run = who.at("run_id");
        if (found && who.at("run_attempt") == 1 && run && s.base.latest.at(found->document_id) == found->id &&
            found->run_state != RunState::Superseded && (!found->run_id || *found->run_id == run) &&
            (reserved(*found) || found->claimed_at)) {
            if (!found->claimed_at) {
                auto a = attemptFields(*found);
                a.claimed_at = now;
                a.run_state = RunState::Claimed;
                a.run_id = run;
                a.dispatch_state = Dispatch::Sent;
                s.put(a);
            }
            Json grant = who;
            grant.update({{"id", op}, {"granted", true}, {"document_sha256", sha256(document(s, *found).body.dump())}});
            result = {200, grant.dump()};
        }
        return result;
    }
    Result Scheduler::report(Changes& s, const Text& kind, const Text& op, const Json& report, Time now) const {
        Result result{409, "stale report or foreign owner"};
        auto* found = s.base.attempt(kind, op, report.at("attempt"));
        if (found && found->claimed_at && report.at("run_attempt") == 1 && found->run_id == report.at("run_id").get<Id>()) {
            auto a = attemptFields(*found);
            if (report.at("status") == "finished" && found->report) {
                if (*found->report == report) {
                    result = {};
                }
            } else if (!a.settled && a.run_state != RunState::Superseded) {
                if (report.at("status") == "started") {
                    if (!a.started_at) {
                        a.started_at = now;
                    }
                } else {
                    require(report.at("status") == "finished", "unknown report");
                    a.report = report;
                    if (report.at("outcome") == "built") {
                        require(report.at("artifact_id").get<Id>() && digest(report.at("artifact_digest"), 64) &&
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
                            finishPublication(s, a, report, now);
                        } else {
                            finishRestore(s, a, report);
                        }
                    }
                }
                s.put(a);
                result = {};
            } else if (report.at("status") == "started" && found->report) {
                result = {};
            }
        }
        return result;
    }
    Result Scheduler::dispatchFailed(Changes& s, Id aid, int status, Time now) const {
        auto a = attemptFields(s.get<Attempt>(aid));
        if (!a.run_id && reserved(a)) {
            ++a.dispatch_failures;
            a.uncertain |= status < 400 || status >= 500;
            if (!a.uncertain && a.dispatch_failures >= 4) {
                a.run_state = RunState::Completed;
                a.completed_at = now;
                a.report = Json{{"outcome", "failed"}, {"reason", "dispatch rejected " + std::to_string(status)}};
            } else if (now < a.dispatched_at + config.queue) {
                a.dispatch_state = Dispatch::Pending;
                a.retry_at = now + (1 << std::min<Id>(a.dispatch_failures, 6));
            }
            s.put(a);
        }
        return {};
    }
    Result Scheduler::observed(Changes& s, Id aid, const Json& run, Time now) const {
        auto a = attemptFields(s.get<Attempt>(aid));
        a.poll_at = now + config.poll;
        if (reserved(a)) {
            if (run.contains("id") && (!a.run_id || *a.run_id == run.at("id"))) {
                a.run_id = run.at("id").get<Id>();
                a.dispatch_state = Dispatch::Sent;
                if (run.contains("queue_seconds")) {
                    a.queue_seconds = run.at("queue_seconds").get<Time>();
                }
                if (run.at("status") == "completed") {
                    a.completed_at = now;
                    a.run_state = RunState::Completed;
                    a.conclusion = str(run, "conclusion");
                } else if (now >= (a.claimed_at ? *a.claimed_at + config.execution : a.dispatched_at + config.queue)) {
                    a.cancel_requested = true;
                }
            } else if (run.value("no_live_match", false) && !a.run_id && now >= a.dispatched_at + config.queue) {
                a.run_state = RunState::Superseded;
                a.settled = true;
                s.put(a);
                auto next = newAttempt(s, a.document_id, now);
                if (document(s, a).kind == Kind::Build) {
                    auto i = s.get<Item>(requestItem(s, a));
                    i.attempt_id = next;
                    s.put(i);
                }
            }
        }
        s.put(a);
        return {};
    }
    Result Scheduler::action(Changes& s, const Text& name, const Json& body) const {
        Result r{400, "invalid owner action"};
        const bool restoring = !s.base.intents.empty();
        if (name == "dispatch-paused" && body.at("paused").is_boolean() && (body.at("paused") == true || !restoring)) {
            auto schema = s.get<Schema>(12);
            schema.paused = body.at("paused");
            s.put(schema);
            r = {};
        } else if (name == "restore") {
            const auto& target = str(body, "target");
            auto point = lookup(s.base.points, target);
            const bool rotating = std::ranges::any_of(s.base.writers, [&](Id id) {
                auto ref = s.get<Document>(s.get<Publication>(id).document_id).body.value("rotate", Json());
                return !ref.is_null() && ref.at("name") == target;
            });
            if (rotating) {
                r = {409, "rotation in progress"};
            } else if (point && (target == "pre-x" || s.base.retained.contains(point))) {
                auto doc = makeDocument(s, Kind::Restore, "r", {{"target", target}, {"commit", s.get<Point>(point).target_commit}});
                s.put(Restore{s.next<Restore>(), doc, point, "waiting", {}});
                auto schema = s.get<Schema>(12);
                schema.paused = true;
                s.put(schema);
                r = {};
            } else {
                r = {409, "ineligible rollback point"};
            }
        } else if (name == "retry" && body.contains("publication") && !writer(s)) {
            auto doc = lookup(s.base.documents, str(body, "publication"));
            auto id = lookup(s.base.publicationByDoc, doc);
            if (id && s.get<Publication>(id).status == "failed") {
                const auto& plan = s.get<Document>(doc).body;
                auto allowed = retiring(s, std::time(nullptr), plan.at("items"));
                bool eligible = plan.at("predecessor") == wire(s.base.predecessor) && plan.value("rotate", Json()) == rotation(s) &&
                                std::ranges::all_of(plan.at("retirements"), [&](const auto& r) {
                                    return std::ranges::find(allowed, r) != allowed.end();
                                });
                for (const auto& entry : plan.at("items")) {
                    auto i = s.get<Item>(entry.at("item"));
                    i.disposition = "";
                    s.put(i);
                }
                if (eligible) {
                    mark(s, id, plan.at("retirements"));
                }
                auto pub = s.get<Publication>(id);
                pub.status = eligible ? "retry" : "ineligible";
                s.put(pub);
                r = {};
            }
        } else if (name == "retry" && body.contains("item")) {
            if (auto id = lookup(s.base.itemsByName, str(body, "item"))) {
                auto i = s.get<Item>(id);
                if (i.reason != "cycle" && (i.state == ItemState::Failed || i.disposition == "blocked")) {
                    reset(i, s.pass() + 1);
                    s.put(i);
                    r = {};
                }
            }
        }
        return r;
    }
    Json itemHistory(const State& state, const Text& name) {
        Json result;
        if (auto id = lookup(state.itemsByName, name)) {
            const Json empty = Json::object();
            result = {{"attempts", Json::array()}, {"entries", Json::array()}};
            for (Id request : state.byId.at(id)->requests) {
                const auto& d = state.get<Document>(request);
                const auto& numbers = state.attemptNumbers;
                for (auto it = numbers.lower_bound({request, 0}); it != numbers.end() && it->first.first == request; ++it) {
                    const auto& a = state.get<Attempt>(it->second);
                    const auto& input = d.body;
                    const auto& report = a.report ? *a.report : empty;
                    auto timings = report.value("timings", Json::object());
                    for (const auto& [field, v] :
                         std::initializer_list<std::pair<Text, std::optional<Time>>>{{"claimed_at", a.claimed_at},
                                                                                     {"started_at", a.started_at},
                                                                                     {"completed_at", a.completed_at},
                                                                                     {"queue_seconds", a.queue_seconds}}) {
                        if (v) {
                            timings[field] = *v;
                        }
                    }
                    result["attempts"].push_back({{"attempt", a.number},
                                                  {"revision", input.at("revision")},
                                                  {"run", wire(a.run_id)},
                                                  {"run_state", label(a.run_state)},
                                                  {"outcome", report.value("outcome", "")},
                                                  {"reason", report.value("reason", "")},
                                                  {"timings", timings},
                                                  {"bindings", input.at("closure")}});
                }
                if (auto out = lookup(state.outputByRequest, request)) {
                    const auto& req = state.get<Request>(request);
                    result["entries"].push_back(
                        {{"revision", req.revision}, {"identity", req.identity}, {"effective", int(state.get<Output>(out).effective)}});
                }
            }
        }
        return result;
    }
    Json view(const State& state, const Options& options, Time now) {
        Changes s(state);
        Json items = Json::array(), ready = Json::array(), slots = Json::array(), pubs = Json::array(), points = Json::array(), waiting,
             restores = Json::object();
        Json reservations{{"slots", options.slots}, {"publication", 0}, {"running", 0}, {"queued", 0}};
        bool built = false;
        for (const auto& n : state.nodes) {
            const auto& i = s.item(*n);
            auto condition = n->waiting ? "waiting" : i.disposition;
            built |= i.state == ItemState::Built;
            Json detail{{"id", key(s, i)},
                        {"package", package(s, i).name},
                        {"repo", repository(s, i).name},
                        {"version", release(s, i).version},
                        {"target", s.get<Target>(i.target_id).name},
                        {"revision", i.selected_revision},
                        {"state", label(i.state)},
                        {"identity", wire(i.identity)},
                        {"reason", i.reason},
                        {"order", i.release_id},
                        {"eligible", i.eligible},
                        {"condition", condition},
                        {"stage", condition.empty() ? label(i.state) : condition},
                        {"retryable", i.reason != "cycle" && (i.state == ItemState::Failed || i.disposition == "blocked")}};
            if (condition == "waiting" || condition == "blocked") {
                auto cause = std::ranges::find_if(n->dependencies, [&](auto* c) {
                    return std::ranges::none_of(c->outputs, [&](const auto& output) {
                        return bindable(s, output.second);
                    });
                });
                detail["blocker"] = cause == n->dependencies.end() ? detail.at("id") : Json(key(s, s.item(**cause)));
            }
            if (condition == "queued") {
                ready.push_back(detail.at("id"));
            }
            if (i.attempt_id) {
                const auto& a = s.get<Attempt>(*i.attempt_id);
                if (i.state == ItemState::Processing) {
                    detail["stage"] = a.run_state == RunState::Completed ? "completed_awaiting_report"
                                      : a.report                         ? "report_received_awaiting_completion"
                                      : a.claimed_at                     ? "build_running"
                                                                         : "queued_on_github";
                }
                detail.update(
                    {{"request", document(s, a).operation}, {"run", wire(a.run_id)}, {"finished_at", a.completed_at.value_or(0)}});
            }
            items.push_back(std::move(detail));
        }
        for (auto id : state.open) {
            const auto& a = s.get<Attempt>(id);
            const auto& d = document(s, a);
            if (reserved(a) || (!a.settled && d.kind != Kind::Build)) {
                const auto* bucket = d.kind == Kind::Build ? (a.claimed_at ? "running" : "queued") : "publication";
                Json slot{{"kind", d.kind == Kind::Publish ? "publication" : label(d.kind)},
                          {"item", d.operation},
                          {"revision", nullptr},
                          {"attempt", a.number},
                          {"run", wire(a.run_id)},
                          {"since", a.claimed_at.value_or(a.dispatched_at)},
                          {"stage", reserved(a) ? (a.claimed_at ? "running" : "queued_on_github") : "awaiting_report"}};
                if (d.kind == Kind::Build) {
                    const auto& i = s.get<Item>(requestItem(s, a));
                    slot["item"] = key(s, i);
                    slot["revision"] = i.selected_revision;
                }
                if (d.kind == Kind::Publish) {
                    slot["item_count"] = d.body.at("items").size();
                }
                if (reserved(a)) {
                    reservations[bucket] = reservations.at(bucket).get<Id>() + 1;
                    slots.push_back(std::move(slot));
                } else {
                    waiting = std::move(slot);
                }
            }
        }
        for (const auto& [id, p] : state.rows<Publication>()) {
            pubs.push_back({{"id", s.get<Document>(p.document_id).operation},
                            {"reconciled", p.status != "active"},
                            {"status", p.status},
                            {"reason", p.reason}});
        }
        auto retained = state.retained;
        if (auto pre = lookup(state.points, Text("pre-x"))) {
            retained.insert(pre);
        }
        for (auto id : retained) {
            points.push_back(s.get<Point>(id).name);
        }
        for (const auto& [id, r] : state.rows<Restore>()) {
            restores[std::to_string(id)] = {{"id", id},
                                            {"document_id", r.document_id},
                                            {"point_id", r.point_id},
                                            {"reason", r.reason},
                                            {"status", r.status},
                                            {"target", s.get<Point>(r.point_id).name}};
        }
        return {{"pass", s.pass()},
                {"paused", s.paused()},
                {"generated_at", now},
                {"discovery_ready", s.recovered && !state.rows<Repository>().empty()},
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
                {"publication_next", built && !writer(s)}};
    }
} // namespace coreci
