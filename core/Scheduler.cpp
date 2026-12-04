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
            return i.disposition == Disposition::Queued || i.state == ItemState::Processing || i.state == ItemState::Built;
        }
        void enroll(Changes& s, Id rid, const Declaration& decl) {
            for (const auto& name : decl.targets) {
                const auto target = s.lookup<Target>(name);
                if (target && !s.lookup<Item>({rid, target})) {
                    SeedKey key{decl.package, s.get<Release>(rid).version, name};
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
            item.disposition = Disposition::None;
            item.reason.clear();
            item.eligible = eligible;
        }
    } // namespace
    Result Scheduler::admit(Changes& s, const Text& repo, const Text& tag, const Text& commit) const {
        Result r;
        auto id = s.lookup<Repository>(repo);
        if (!id || !stableTag(tag) || !s.get<Repository>(id).declaration) {
            r = {400, "invalid release or repository"};
        } else {
            const auto& decl = s.declaration(id);
            auto pkg = s.lookup<Package>(decl.package);
            auto version = tag.substr(1);
            auto prior = s.lookup<Release>({pkg, version});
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
            auto id = s.lookup<Target>(name);
            if (!id || !s.get<Target>(id).environment || *s.get<Target>(id).environment != env) {
                if (!id) {
                    id = s.next<Target>();
                }
                s.put(Target{id, name, std::optional{env}});
                targets.insert(id);
            }
        }
        for (const auto& [name, id] : std::get<Unique<Target>>(s.base.catalog)) {
            if (!catalog.contains(name) && s.get<Target>(id).environment) {
                auto target = s.get<Target>(id);
                target.environment.reset();
                s.put(target);
                targets.insert(id);
            }
        }
        for (const auto& [name, id] : std::get<Unique<Repository>>(s.base.catalog)) {
            if (!decls.contains(name) && s.get<Repository>(id).declaration) {
                auto repo = s.get<Repository>(id);
                repo.declaration.reset();
                s.put(repo);
                repos.insert(id);
            }
        }
        for (const auto& [name, data] : decls.items()) {
            auto id = s.lookup<Repository>(name);
            if (!id || !s.get<Repository>(id).declaration || s.get<Repository>(id).ci_tree != str(data, "tree")) {
                if (!id) {
                    id = s.next<Repository>();
                }
                repos.insert(id);
                s.put(Repository{id, name, data.at("branch"), data.at("ci_commit"), data.at("tree"), std::optional{data}});
            }
            auto pkg = s.lookup<Package>(data.at("package"));
            if (!pkg) {
                pkg = s.next<Package>();
                s.put(Package{pkg, data.at("package"), id});
            } else if (s.get<Package>(pkg).repository_id != id) {
                result = {409, "package already owned"};
            }
            std::optional<Version> highest;
            s.group<Release>(pkg, [&](const Release& release) {
                highest = std::max(highest, Version::parse(release.version));
                if (repos.contains(id) || !targets.empty()) {
                    enroll(s, release.id, s.declaration(id));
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
            auto resetNodes = [&](const auto& ids, const auto& rows) {
                for (auto id : ids) {
                    if (auto row = rows.find(id); row != rows.end()) {
                        for (const auto* node : row->second.nodes) {
                            auto item = s.item(*node);
                            if (!taken(item)) {
                                reset(item, s.pass() + 1);
                                s.put(item);
                            }
                        }
                    }
                }
            };
            resetNodes(targets, s.base.rows<Target>());
            resetNodes(repos, s.base.rows<Repository>());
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
        bool available(const Changes& s, Id id) {
            return s.get<Output>(id).effective && !s.find<Mark>(id);
        }
        bool bindable(const Changes& s, Id output) {
            return available(s, output) && std::ranges::all_of((*s.base.rows<Output>().at(output).request).bound, [&](Bound b) {
                       return available(s, b.output->id);
                   });
        }
        Json inventory(const Changes& s, Id output) {
            auto result = Json::array();
            for (const auto* r : s.base.rows<Output>().at(output).inventory) {
                result.push_back({{"name", r->name},
                                  {"version", r->version},
                                  {"arch", r->arch},
                                  {"sha256", r->sha256},
                                  {"served_sha256", r->served_sha256},
                                  {"path", r->path},
                                  {"provides", r->provides},
                                  {"runtime_dependencies", r->runtime_dependencies}});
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
        bool later(const Version* a, const Version* b) {
            return a && (!b || *a > *b);
        }
        Pick prerequisite(const Changes& s, const Node& n, const Text& package, Id cutoff, Bound& best) {
            Pick pick;
            Id revision{};
            const Version *published = nullptr, *pending = nullptr, *idle = nullptr;
            bool failed = false, unregistered = false;
            for (const auto* child : n.dependencies) {
                const auto& c = s.item(*child);
                const auto* v = &child->version;
                if (c.eligible <= cutoff && child->package.name == package) {
                    if ((taken(c) || s.waiting(*child)) && later(v, pending)) {
                        pending = v;
                    } else if (c.state == ItemState::Enrolled && c.disposition == Disposition::None && later(v, idle)) {
                        idle = v;
                    }
                    failed |= c.state == ItemState::Failed || c.disposition == Disposition::Blocked;
                    auto out = child->outputs.begin();
                    bool chosen = false;
                    while (c.reason != "cycle" && !chosen && out != child->outputs.end() &&
                           (later(v, published) || (*v == *published && out->first > revision))) {
                        const auto& output = s.get<Output>(out->second);
                        if (bindable(s, output.id)) {
                            if (n.openwrt && !s.base.rows<Request>().at(output.request_id).registered) {
                                unregistered = true;
                            } else {
                                published = v;
                                revision = out->first;
                                best = {&output, child};
                                chosen = true;
                            }
                        }
                        ++out;
                    }
                }
            }
            if (later(pending, published)) {
                pick = {Disposition::None, Cause::Waiting};
            } else if (later(idle, published)) {
                pick = {Disposition::None};
            } else if (!best.output) {
                pick = {Disposition::Blocked, failed ? Cause::Failed : unregistered ? Cause::Unregistered : Cause::Range};
            }
            return pick;
        }
        Pick select(const Changes& s, const Item& enrollment, Id cutoff) {
            if (enrollment.state != ItemState::Enrolled) {
                throw std::logic_error("selection requires enrollment");
            }
            const auto& n = *s.base.byId.at(enrollment.id);
            auto& bound = s.base.plan.bound;
            bound.clear();
            auto pick = enrollment.eligible <= cutoff ? n.support : Pick{Disposition::None};
            if (pick.disposition == Disposition::Queued) {
                for (const auto& dep : n.declaration->requirements) {
                    if (pick.cause != Cause::Waiting) {
                        Bound best{};
                        auto part = prerequisite(s, n, dep.package, cutoff, best);
                        if (part.disposition != Disposition::Queued) {
                            if (part.cause != Cause::None || pick.disposition == Disposition::Queued) {
                                pick = part;
                            }
                        } else {
                            auto include = [&](Bound b) {
                                auto at = std::ranges::find_if(bound, [&](Bound other) {
                                    return b.producer->package.id == other.producer->package.id;
                                });
                                if (at == bound.end()) {
                                    bound.push_back(b);
                                } else if (at->output != b.output) {
                                    pick = {Disposition::Blocked, Cause::Conflict};
                                }
                            };
                            for (auto b : s.base.rows<Request>().at(best.output->request_id).bound) {
                                include(b);
                            }
                            include(best);
                        }
                    }
                }
            }
            if (pick.cause == Cause::Conflict && std::ranges::any_of(n.dependencies, [&](auto* c) {
                    return taken(s.item(*c)) || s.waiting(*c);
                })) {
                pick = {Disposition::None, Cause::Waiting};
            }
            return pick;
        }
        // Frozen wire identity uses package-name order, independent of post-order binding positions.
        Json environment(const State& state, const Node& n) {
            auto env = *state.get<Target>(n.item.target_id).environment;
            env.erase("runner_prefix");
            return env;
        }
        Text identity(const State& state, const Node& n, const Json& env, const std::vector<Bound>& bindings) {
            Json identities = Json::array();
            std::map<Text, Json> byPackage;
            for (auto [out, producer] : bindings) {
                const auto& r = state.get<Request>(out->request_id);
                std::map<Text, Text> bytes;
                for (const auto* split : state.rows<Output>().at(out->id).inventory) {
                    bytes.emplace(split->path, split->served_sha256);
                }
                byPackage.emplace(producer->package.name, Json::array({r.identity, r.revision, bytes}));
            }
            for (auto& [name, value] : byPackage) {
                identities.push_back(std::move(value));
            }
            return sha256(Json::array({state.get<Release>(n.item.release_id).source_commit,
                                       state.get<Repository>(n.package.repository_id).ci_tree,
                                       env,
                                       "Y",
                                       identities})
                              .dump());
        }
        std::pair<Text, Json> freeze(const Changes& s, const Node& n) {
            const auto& repo = repository(s, n.item);
            const auto& tag = release(s, n.item);
            const auto env = environment(s.base, n);
            Json closure = Json::array();
            for (auto b : s.base.plan.bound) {
                closure.push_back(binding(s, b.output->id));
            }
            Json inputs{{"package", n.package.name},
                        {"repository", repo.name},
                        {"commit", tag.source_commit},
                        {"ci_commit", repo.ci_commit},
                        {"version", tag.version},
                        {"target", env},
                        {"closure", std::move(closure)},
                        {"contract", "Y"}};
            if (n.openwrt) {
                inputs["openwrt_register"] = n.declaration->openwrtRegister;
            }
            return {identity(s.base, n, env, s.base.plan.bound), std::move(inputs)};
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
        bool changedBindings(const Changes& s, const Node& n, Id cutoff) {
            bool changed = false;
            if (n.request() && !n.dependencies.empty()) {
                const auto& bound = n.request()->bound;
                if (bound.size() == 1 && n.dependencies.size() == 1) {
                    changed = n.dependencies.front()->newest != bound.front().output;
                } else {
                    changed = std::ranges::any_of(n.dependencies, [&](const Node* dep) {
                        auto old = std::ranges::find_if(bound, [&](Bound b) {
                            return b.producer->package.id == dep->package.id;
                        });
                        return old != bound.end() && old->producer == dep
                                   ? old->output != dep->newest
                                   : dep->newest && dep->item.eligible <= cutoff &&
                                         (old == bound.end() || dep->version > old->producer->version);
                    });
                    // An unavailable transitive input can invalidate the direct output that froze it.
                    if (!changed) {
                        changed = std::ranges::any_of(bound, [&](Bound b) {
                            return b.producer->newest != b.output && !available(s, b.output->id);
                        });
                    }
                }
            }
            return changed;
        }
        void condition(Changes& s, const Node& n, bool waiting, Disposition disposition) {
            Id blocker{};
            if (waiting || disposition == Disposition::Blocked) {
                const auto cause = std::ranges::find_if(n.dependencies, [&](auto* c) {
                    return std::ranges::none_of(c->outputs, [&](const auto& output) {
                        return bindable(s, output.second);
                    });
                });
                blocker = cause == n.dependencies.end() ? n.item.id : (*cause)->item.id;
            }
            s.wait(n, waiting, blocker);
        }
        void evaluate(Changes& s, const Node& n, Id cutoff, bool refresh) {
            const auto& prior = s.item(n);
            bool waiting = false;
            if ((refresh || prior.state == ItemState::Enrolled) && prior.reason != "cycle" &&
                prior.disposition != Disposition::Unsupported && prior.eligible <= cutoff) {
                // Y5 proposes enrollment locally. Persist it only if Y4 can bind a different closure.
                const Item proposal{.id = prior.id, .state = ItemState::Enrolled, .eligible = prior.eligible};
                const auto pick = select(s, refresh ? proposal : prior, cutoff);
                waiting = !refresh && (pick.cause == Cause::Waiting);
                if (refresh) {
                    if (pick.disposition == Disposition::Queued && s.base.plan.bound != n.request()->bound) {
                        auto i = prior;
                        reset(i, prior.eligible);
                        i.disposition = Disposition::Queued;
                        s.put(i);
                    }
                } else if (prior.disposition != pick.disposition || prior.reason != pick.reason()) {
                    auto i = prior;
                    i.disposition = pick.disposition;
                    i.reason = pick.reason();
                    s.put(i);
                }
            }
            condition(s, n, waiting, s.item(n).disposition);
        }
        Text operation(const Changes& s, const Text& prefix) {
            return prefix + "." + s.get<Control>(controlName).epoch + "." + std::to_string(s.next<Document>());
        }
        Id makeDocument(Changes& s, Kind kind, const Text& prefix, const Json& input) {
            auto id = s.next<Document>();
            s.put(Document{id, operation(s, prefix), kind, input});
            return id;
        }
        Id newAttempt(Changes& s, Id doc, Time now) {
            const auto previous = s.base.rows<Document>().find(doc);
            auto id = s.next<Attempt>();
            s.put(Attempt{.id = id,
                          .document_id = doc,
                          .number = previous == s.base.rows<Document>().end() ? 1U : unsigned(previous->second.attempts.size() + 1),
                          .dispatched_at = now,
                          .poll_at = now});
            return id;
        }
        void build(Changes& s, const Node& n, Time now) {
            auto i = s.item(n);
            const auto pick = select(s, i, s.pass());
            if (pick.disposition != Disposition::Queued) {
                condition(s, n, pick.cause == Cause::Waiting, pick.disposition);
                i.disposition = pick.disposition;
                i.reason = pick.reason();
            } else {
                auto [identity, inputs] = freeze(s, n);
                Id doc = i.attempt_id ? s.get<Attempt>(*i.attempt_id).document_id : 0;
                if (!doc || i.identity != identity || n.request()->output) {
                    inputs["revision"] = i.next_revision;
                    const auto& env = *s.get<Target>(i.target_id).environment;
                    doc = makeDocument(s, Kind::Build, str(env, "runner_prefix"), inputs);
                    i.selected_revision = i.next_revision++;
                    i.identity = identity;
                    s.put(Request{doc, i.id, i.selected_revision, identity});
                    for (std::uint32_t pos = 0; pos < s.base.plan.bound.size(); ++pos) {
                        s.put(Binding{doc, s.base.plan.bound[pos].output->id, pos});
                    }
                }
                i.state = ItemState::Processing;
                i.disposition = Disposition::None;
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
            if (const auto* prior = s.base.rows<Request>().at(d.id).output) {
                entry["prior_served"] = Json::object();
                for (const auto& split : inventory(s, prior->id)) {
                    entry["prior_served"][str(split, "path")] = split.at("served_sha256");
                }
            }
            return entry;
        }
        bool retryEligible(const Changes& s, const Node& n) {
            return n.retryConfigMatches && std::ranges::all_of(n.declaration->requirements, [&](const auto& dep) {
                       Bound best{};
                       return prerequisite(s, n, dep.package, s.pass(), best).disposition == Disposition::Queued &&
                              std::ranges::find(n.request()->bound, best) != n.request()->bound.end();
                   });
        }
        Json retiring(const Changes& s, Time now, const Json& planned) {
            std::set<Id> protect;
            if (!s.base.ages.empty() && s.base.ages.begin()->first < now - retentionWindow) {
                for (const auto& n : s.base.nodes) {
                    const auto& i = s.item(*n);
                    if (i.attempt_id &&
                        (i.state == ItemState::Processing || i.state == ItemState::Built ||
                         ((i.state == ItemState::Failed || i.disposition == Disposition::Queued) && retryEligible(s, *n)))) {
                        for (auto b : n->request()->bound) {
                            protect.insert(b.output->id);
                        }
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
        Id inState(const Changes& s, const std::set<Id>& ids, decltype(R::status) state) {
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
            return s.writerRun || inState<Publication>(s, s.base.writers, PublicationStatus::Active) ||
                   inState<Restore>(s, s.base.intents, RestoreStatus::Active);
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
                s.put(Publication{.id = pub, .document_id = doc, .status = PublicationStatus::Active});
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
                            auto pub = s.get<Publication>(s.base.rows<Document>().at(d.id).publication->id);
                            pub.status = PublicationStatus::Failed;
                            pub.reason = reason;
                            s.put(pub);
                            const auto& plan = d.body;
                            for (const auto& entry : plan.at("items")) {
                                auto i = s.get<Item>(entry.at("item"));
                                i.disposition = Disposition::PublicationFailed;
                                s.put(i);
                            }
                            for (const auto& row : plan.at("retirements")) {
                                s.erase<Mark>(outputFor(s, row));
                            }
                        } else {
                            auto r = s.get<Restore>(s.base.rows<Document>().at(d.id).restore->id);
                            r.status = RestoreStatus::Failed;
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
    void State::checkRetry(Node& n) const {
        n.retryConfigMatches = n.request() && n.support.disposition == Disposition::Queued &&
                               (n.item.state == ItemState::Failed || n.item.state == ItemState::Enrolled) &&
                               identity(*this, n, environment(*this, n), n.request()->bound) == n.item.identity;
    }
    Result Scheduler::turn(Changes& s, Time now) const {
        Result result;
        if (s.recovered) {
            for (auto aid : s.base.open) {
                settle(s, s.get<Attempt>(aid), now, config, result);
            }
            if (!s.durable()) {
                auto cutoff = s.pass();
                if ((!cutoff || s.get<Pass>(cutoff).scanned) && s.base.lastEligible > cutoff) {
                    s.put(Pass{cutoff + 1, now, false});
                } else {
                    if (cutoff && !s.get<Pass>(cutoff).scanned) {
                        auto p = s.get<Pass>(cutoff);
                        p.scanned = true;
                        s.put(p);
                    }
                    auto& ready = s.base.plan.ready;
                    auto& built = s.base.plan.built;
                    ready.clear();
                    built.clear();
                    bool processing = false;
                    for (const auto& n : s.base.nodes) {
                        const bool published = n->item.state == ItemState::Published;
                        const bool refresh = published && changedBindings(s, *n, cutoff) && newestAvailable(s, *n);
                        if (!published || refresh || n->waiting) {
                            evaluate(s, *n, cutoff, refresh);
                            const auto& i = s.item(*n);
                            processing |= i.state == ItemState::Processing;
                            if (i.eligible <= cutoff) {
                                if (i.disposition == Disposition::Queued) {
                                    ready.push_back(n.get());
                                } else if (i.state == ItemState::Built && i.disposition != Disposition::PublicationFailed) {
                                    built.push_back(i.id);
                                }
                            }
                        }
                    }
                    if (s.slots < config.slots && !writer(s)) {
                        if (auto id = inState<Restore>(s, s.base.intents, RestoreStatus::Waiting); id && !processing) {
                            auto r = s.get<Restore>(id);
                            newAttempt(s, r.document_id, now);
                            r.status = RestoreStatus::Active;
                            s.put(r);
                        } else if (!s.paused()) {
                            if (auto id = inState<Publication>(s, s.base.writers, PublicationStatus::Retry)) {
                                auto p = s.get<Publication>(id);
                                p.status = PublicationStatus::Active;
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
            if (const auto* output = s.base.rows<Request>().at(doc).output) {
                auto prior = inventory(s, output->id);
                require(std::is_permutation(prior.begin(), prior.end(), splits.begin(), splits.end()), "republished inventory changed");
                auto o = static_cast<const Output&>(*output);
                o.effective = true;
                o.published_at = now;
                s.put(o);
            } else {
                const auto oid = s.next<Output>();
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
            const auto pid = s.base.rows<Document>().at(d.id).publication->id;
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
                        i.disposition = Disposition::Queued;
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
            pub.status = PublicationStatus::Published;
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
            auto r = s.get<Restore>(s.base.rows<Document>().at(attempt.document_id).restore->id);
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
                    i.disposition = Disposition::None;
                    i.eligible = s.pass() + 1;
                    i.attempt_id = o.artifact_attempt_id;
                    s.put(i);
                }
            }
            r.status = RestoreStatus::Restored;
            s.put(r);
            attempt.settled = true;
        }
    } // namespace
    Result Scheduler::claim(Changes& s, const Text& kind, const Text& op, const Json& who, Time now) const {
        Result result{409, "stale attempt or foreign run"};
        auto* found = s.base.attempt(kind, op, who.at("attempt"));
        const Id run = who.at("run_id");
        if (found && who.at("run_attempt") == 1 && run && s.base.rows<Document>().at(found->document_id).attempts.back() == found &&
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
            auto schema = s.get<Control>(controlName);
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
                s.put(Restore{s.next<Restore>(), doc, point, RestoreStatus::Waiting, {}});
                auto schema = s.get<Control>(controlName);
                schema.paused = true;
                s.put(schema);
                r = {};
            } else {
                r = {409, "ineligible rollback point"};
            }
        } else if (name == "retry" && body.contains("publication") && !writer(s)) {
            auto doc = lookup(s.base.documents, str(body, "publication"));
            auto* publication = doc ? s.base.rows<Document>().at(doc).publication : nullptr;
            if (publication && publication->status == PublicationStatus::Failed) {
                const auto id = publication->id;
                const auto& plan = s.get<Document>(doc).body;
                auto allowed = retiring(s, std::time(nullptr), plan.at("items"));
                bool eligible = plan.at("predecessor") == wire(s.base.predecessor) && plan.value("rotate", Json()) == rotation(s) &&
                                std::ranges::all_of(plan.at("retirements"), [&](const auto& r) {
                                    return std::ranges::find(allowed, r) != allowed.end();
                                });
                for (const auto& entry : plan.at("items")) {
                    auto i = s.get<Item>(entry.at("item"));
                    i.disposition = Disposition::None;
                    s.put(i);
                }
                if (eligible) {
                    mark(s, id, plan.at("retirements"));
                }
                auto pub = s.get<Publication>(id);
                pub.status = eligible ? PublicationStatus::Retry : PublicationStatus::Ineligible;
                s.put(pub);
                r = {};
            }
        } else if (name == "retry" && body.contains("item")) {
            if (auto id = lookup(s.base.itemsByName, str(body, "item"))) {
                auto i = s.get<Item>(id);
                if (i.reason != "cycle" && (i.state == ItemState::Failed || i.disposition == Disposition::Blocked)) {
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
            for (const auto* request : state.byId.at(id)->requests) {
                for (const auto* attempt : request->document->attempts) {
                    const auto& a = *attempt;
                    const auto& input = request->document->body;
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
                if (const auto* out = request->output) {
                    result["entries"].push_back(
                        {{"revision", request->revision}, {"identity", request->identity}, {"effective", int(out->effective)}});
                }
            }
        }
        return result;
    }
    namespace {
        Json itemView(const Changes& s, const Node* n, bool full = true) {
            const auto& i = n->item;
            auto condition = n->waiting ? "waiting" : label(i.disposition);
            Json detail{{"id", key(s, i)}, {"revision", i.selected_revision}, {"stage", condition.empty() ? label(i.state) : condition}};
            if (full) {
                detail.update({{"package", n->package.name},
                               {"repo", repository(s, i).name},
                               {"version", release(s, i).version},
                               {"target", s.get<Target>(i.target_id).name},
                               {"identity", wire(i.identity)},
                               {"order", i.release_id},
                               {"eligible", i.eligible},
                               {"condition", condition}});
            }
            if (full || i.state == ItemState::Failed || i.state == ItemState::Built) {
                detail.update(
                    {{"state", label(i.state)},
                     {"reason", i.reason},
                     {"retryable", i.reason != "cycle" && (i.state == ItemState::Failed || i.disposition == Disposition::Blocked)}});
            }
            if (n->blocker) {
                detail["blocker"] = key(s, s.get<Item>(n->blocker));
            }
            if (i.attempt_id) {
                const auto& a = s.get<Attempt>(*i.attempt_id);
                if (i.state == ItemState::Processing) {
                    detail["stage"] = a.run_state == RunState::Completed ? "completed_awaiting_report"
                                      : a.report                         ? "report_received_awaiting_completion"
                                      : a.claimed_at                     ? "build_running"
                                                                         : "queued_on_github";
                }
                if (full || i.state == ItemState::Failed) {
                    detail.update(
                        {{"request", document(s, a).operation}, {"run", wire(a.run_id)}, {"finished_at", a.completed_at.value_or(0)}});
                }
            }
            return detail;
        }
        Json slotView(const Changes& s, const Attempt& a) {
            const auto& d = document(s, a);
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
            return slot;
        }
        Json publicationView(const Changes& s, const Publication& p) {
            return {{"id", s.get<Document>(p.document_id).operation},
                    {"reconciled", p.status != PublicationStatus::Active},
                    {"status", label(p.status)},
                    {"reason", p.reason}};
        }
        Json restoreView(const Changes& s, const Restore& r) {
            return {{"id", r.id},
                    {"document_id", r.document_id},
                    {"point_id", r.point_id},
                    {"reason", r.reason},
                    {"status", label(r.status)},
                    {"target", s.get<Point>(r.point_id).name}};
        }
        Json rollbackPoints(const State& state) {
            Json points = Json::array();
            auto retained = state.retained;
            if (auto pre = lookup(state.points, Text("pre-x"))) {
                retained.insert(pre);
            }
            for (auto id : retained) {
                points.push_back(state.get<Point>(id).name);
            }
            return points;
        }
    } // namespace
    Json repositoryPage(const State& state, const Text& name) {
        Changes s(state);
        Json rows = Json::array();
        for (const auto& node : state.nodes) {
            if (repository(s, node->item).name == name) {
                rows.push_back(itemView(s, node.get()));
            }
        }
        return rows;
    }
    void dashboardRows(Json& patch, const State& state, const Changes* changes) {
        Changes s(state);
        auto visit = [&]<class R>(auto project) {
            if (changes) {
                for (const auto& [id, edit] : changes->delta<R>()) {
                    project(state.get<R>(id));
                }
            } else {
                for (const auto& [id, row] : state.rows<R>()) {
                    project(row);
                }
            }
        };
        auto node = [&](Id id) {
            const auto* n = state.byId.at(id);
            if (changes || n->waiting || n->item.disposition == Disposition::Blocked || n->item.disposition == Disposition::Queued ||
                n->item.state == ItemState::Failed || n->item.state == ItemState::Built || n->item.state == ItemState::Processing) {
                patch["items"][std::to_string(id)] = itemView(s, n, changes != nullptr);
            }
        };
        visit.template operator()<Item>([&](const Item& i) {
            node(i.id);
        });
        auto attempt = [&](const Attempt& a) {
            const auto kind = document(s, a).kind;
            patch["attempts"][std::to_string(a.id)] = reserved(a) || (!a.settled && kind != Kind::Build) ? slotView(s, a) : Json();
            if (changes && kind == Kind::Build) {
                node(requestItem(s, a));
            }
        };
        if (changes) {
            static const auto polling = [] {
                uint64_t mask{};
                Attempt::bind([&](unsigned index, std::string_view column, auto) {
                    if (column == "poll_at") {
                        mask = uint64_t{1} << index;
                    }
                });
                return mask;
            }();
            for (const auto& [id, edit] : changes->delta<Attempt>()) {
                if (edit.columns != polling) {
                    attempt(state.get<Attempt>(id));
                }
            }
            for (const auto& [id, condition] : changes->waits) {
                node(id);
            }
        } else {
            for (Id id : state.open) {
                attempt(state.get<Attempt>(id));
            }
        }
        visit.template operator()<Package>([&](const Package& p) {
            patch["packages"][p.name] = state.get<Repository>(p.repository_id).name;
        });
        visit.template operator()<Publication>([&](const Publication& p) {
            if (changes || p.status == PublicationStatus::Failed) {
                patch["publications"][std::to_string(p.id)] = p.status == PublicationStatus::Failed ? publicationView(s, p) : Json();
            }
        });
        visit.template operator()<Restore>([&](const Restore& r) {
            patch["restores"][std::to_string(r.id)] = restoreView(s, r);
        });
        if (!changes || !changes->delta<Point>().empty()) {
            patch["rollback_points"] = rollbackPoints(state);
        }
        if (!changes || !changes->delta<Attempt>().empty() || !changes->delta<Restore>().empty() ||
            !changes->delta<Publication>().empty()) {
            patch["writer"] = writer(s);
        }
        if (!changes || !changes->delta<Pass>().empty()) {
            patch["pass"] = state.pass();
        }
        if (!changes || !changes->delta<Control>().empty()) {
            patch["paused"] = state.paused();
        }
        if (!changes || !changes->delta<Repository>().empty() || (!changes->durable() && changes->waits.empty())) {
            patch["discovery_ready"] = state.recovered && !state.rows<Repository>().empty();
        }
    }
    Json view(const State& state, const Options& options, Time now) {
        Changes s(state);
        Json items = Json::array(), ready = Json::array(), slots = Json::array(), pubs = Json::array(), waiting, restores = Json::object();
        Json reservations{{"slots", options.slots}, {"publication", 0}, {"running", 0}, {"queued", 0}};
        bool built = false;
        for (const auto& n : state.nodes) {
            auto row = itemView(s, n.get());
            if (n->item.disposition == Disposition::Queued && !n->waiting) {
                ready.push_back(row.at("id"));
            }
            built |= n->item.state == ItemState::Built;
            items.push_back(std::move(row));
        }
        for (auto id : state.open) {
            const auto& a = state.get<Attempt>(id);
            if (reserved(a)) {
                auto bucket = document(s, a).kind != Kind::Build ? "publication" : a.claimed_at ? "running" : "queued";
                reservations[bucket] = reservations.at(bucket).get<Id>() + 1;
                slots.push_back(slotView(s, a));
            } else if (document(s, a).kind != Kind::Build) {
                waiting = slotView(s, a);
            }
        }
        for (const auto& [id, p] : state.rows<Publication>()) {
            pubs.push_back(publicationView(s, p));
        }
        for (const auto& [id, r] : state.rows<Restore>()) {
            restores[std::to_string(id)] = restoreView(s, r);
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
                {"rollback_points", rollbackPoints(state)},
                {"restores", restores},
                {"workflow_repository", options.workflowRepository},
                {"publication_awaiting_report", waiting},
                {"dispatch_gate", s.paused() ? "paused" : "open"},
                {"publication_next", built && !writer(s)}};
    }
} // namespace coreci
