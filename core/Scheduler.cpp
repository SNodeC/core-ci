#include "Scheduler.h"

#include "Model.h"
#include "Rows.h"
#include "Version.h"

#include <algorithm>
#include <cctype>
#include <compare>
#include <cstdint>
#include <functional>
#include <memory>
#include <openssl/sha.h>
#include <ranges>
#include <span>
#include <stdexcept>
#include <string_view>
#include <tuple>
#include <unordered_map>
#include <utility>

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
    bool buildTag(const Text& tag) {
        const auto stable = tag.starts_with("check/") ? tag.substr(6) : tag;
        const auto ver = Version::parse(stable);
        return stable.starts_with('v') && ver && !ver->prerelease() && stable.find('+') == Text::npos;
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
        bool digest(const Text& value, std::size_t length) {
            return value.size() == length && value.find_first_not_of("0123456789abcdef") == Text::npos;
        }
        const Text& str(const Json& j, const char* key) {
            return j.at(key).get_ref<const Text&>();
        }
        Id namedItem(const Changes& s, const Text& name) {
            Id result{};
            const auto first = name.find('/'), last = name.rfind('/');
            if (first < last) {
                const auto version = name.substr(first + 1, last - first - 1);
                const auto release = s.lookup<Release>(
                    {s.lookup<Package>(name.substr(0, first)), {Version::parse(version.substr(0, version.find('+'))), version}});
                if (release) {
                    result = s.lookup<Item>({release, s.lookup<Target>(name.substr(last + 1))});
                }
            }
            return result;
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
            return package(s, i).name + "/" + releaseName(release(s, i)) + "/" + s.get<Target>(i.target_id).name;
        }
        bool taken(const Item& i) {
            return i.disposition == Disposition::Queued || i.state == ItemState::Processing || i.state == ItemState::Built;
        }

        std::set<Pair> directDependencies(const Changes& s) {
            std::set<Pair> result;
            const auto collect = [&](Id consumer, const Declaration& declaration) {
                for (const auto& dep : declaration.requirements) {
                    if (const auto* provider = s.find<Package>(s.lookup<Package>(dep.package))) {
                        result.emplace(consumer, provider->repository_id);
                    }
                }
            };

            for (const auto& [id, repo] : s.base.rows<Repository>()) {
                collect(id, Declaration(repo.declaration));
            }
            for (const auto& [id, release] : s.base.rows<Release>()) {
                collect(s.get<Package>(release.package_id).repository_id, release.parsed);
            }

            return result;
        }

        Id recordEvent(Changes& s, WaveEvent& event) {
            if (!event.id) {
                event.id = s.next<WaveEvent>();
                s.put(event);
            }
            return event.id;
        }
        void enroll(Changes& s, Id rid, const Declaration& decl, const WaveEvent& event) {
            for (const auto& name : decl.targets) {
                const auto target = s.lookup<Target>(name);
                if (target && !s.lookup<Item>({rid, target})) {
                    SeedKey key{decl.package, s.get<Release>(rid).version, name};
                    auto* seed = s.find<Seed>(key);
                    Item item{.id = s.next<Item>(),
                              .release_id = rid,
                              .target_id = target,
                              .eligible = s.pass() + 1,
                              .next_revision = seed ? seed->next_revision : 1,
                              .enrolled_at = event.at,
                              .pending_event_id = event.id};
                    s.put(item);
                    if (seed) {
                        s.erase<Seed>(key);
                    }
                    s.graphChanged = true;
                }
            }
        }
        Json buildEnvironment(Json target) {
            for (const auto* key : {"distribution_label", "distribution_browse_path", "runner_prefix", "runner", "emulated"}) {
                target.erase(key);
            }
            return target;
        }
        void reset(Changes& s, Item& item, Id eligible) {
            item.state = ItemState::Enrolled;
            item.disposition = Disposition::None;
            item.reason.clear();
            s.parents<PendingParent>(item.id, {});
            item.eligible = eligible;
        }
    } // namespace
    Result Scheduler::admit(Changes& s, const Text& repo, const Text& tag, const Text& commit, const Text& source) const {
        Result r;
        auto id = s.lookup<Repository>(repo);
        const bool check = tag.starts_with("check/");
        const auto stable = check ? tag.substr(6) : tag;
        if (!id || !buildTag(tag) || !s.get<Repository>(id).declaration) {
            r = {400, "invalid release or repository"};
        } else {
            const auto& data = s.get<Repository>(id).declaration;
            auto pkg = s.lookup<Package>(data->at("package"));
            auto version = stable.substr(1);
            Id number = 0;
            Id prior = s.lookup<Release>({pkg, {Version::parse(version), version}});
            if (check) {
                number = 1;
                prior = 0;
                s.group<Release>(pkg, [&](const Release& run) {
                    if (run.version == version && run.check_number) {
                        number = std::max(number, run.check_number + 1);
                        if (run.source_commit == commit) {
                            prior = run.id;
                        }
                    }
                });
            }
            if (!prior) {
                auto rid = s.next<Release>();
                WaveEvent admission{.at = std::time(nullptr), .kind = WaveKind::Admission, .release_id = rid};
                s.put(Release{rid, pkg, version, commit, data, admission.at, source, number, check});
                recordEvent(s, admission);
                enroll(s, rid, s.declaration(rid), admission);
            } else if (s.get<Release>(prior).source_commit != commit) {
                r = {409, "retag conflict"};
                r.details = {{"code", "retag_conflict"}};
            }
        }
        return r;
    }
    Result Scheduler::declarations(Changes& s, const LoadedDeclarations& loaded, const Text& source, const Text& selectedTag) const {
        Result result;
        WaveEvent catalogChange{
            .at = std::time(nullptr), .kind = WaveKind::CatalogOrRegistrationChange, .catalog_commit = loaded.catalogCommit};
        const auto& targets = s.delta<WaveTarget>();
        for (const auto& [name, env] : loaded.catalog.items()) {
            auto id = s.lookup<Target>(name);
            const auto* prior = id ? &s.get<Target>(id) : nullptr;
            if (!prior || !prior->environment || *prior->environment != env) {
                if (!id) {
                    id = s.next<Target>();
                }
                if (!prior || !prior->environment || buildEnvironment(*prior->environment) != buildEnvironment(env)) {
                    s.put(WaveTarget{recordEvent(s, catalogChange), id});
                }
                s.put(Target{id, name, std::optional{env}});
            }
        }
        for (const auto& [name, id] : std::get<Unique<Target>>(s.base.catalog)) {
            if (!loaded.catalog.is_null() && !loaded.catalog.contains(name) && s.get<Target>(id).environment) {
                auto target = s.get<Target>(id);
                target.environment.reset();
                s.put(target);
                s.put(WaveTarget{recordEvent(s, catalogChange), id});
            }
        }
        for (const auto& [name, id] : std::get<Unique<Repository>>(s.base.catalog)) {
            if (selectedTag.empty() && !loaded.declarations.contains(name) && s.get<Repository>(id).declaration) {
                auto repo = s.get<Repository>(id);
                repo.declaration.reset();
                s.put(repo);
                s.put(WaveRegistration{recordEvent(s, catalogChange), id, false});
            }
        }
        const auto enrollTargets = [&](Id pkg) {
            if (!targets.empty()) {
                s.group<Release>(pkg, [&](const Release& release) {
                    if (!release.check_number) {
                        enroll(s, release.id, s.declaration(release.id), catalogChange);
                    }
                });
            }
        };
        if (!selectedTag.empty() && !targets.empty()) {
            for (const auto& [id, repo] : s.base.rows<Repository>()) {
                if (repo.declaration && !loaded.declarations.contains(repo.name)) {
                    enrollTargets(s.lookup<Package>(repo.declaration->at("package")));
                }
            }
        }
        for (const auto& [name, data] : loaded.declarations.items()) {
            auto id = s.lookup<Repository>(name);
            const auto* prior = s.find<Repository>(id);
            if (!prior || !prior->declaration || prior->ci_tree != str(data, "tree") ||
                (!selectedTag.empty() && prior->ci_commit != str(data, "ci_commit"))) {
                if (!id) {
                    id = s.next<Repository>();
                }
                if (!prior || !prior->declaration) {
                    s.put(WaveRegistration{recordEvent(s, catalogChange), id, true});
                }
                const bool paused = prior && prior->propagation_paused;
                s.put(Repository{id, name, data.at("branch"), data.at("ci_commit"), data.at("tree"), std::optional{data}, paused});
            }
            auto pkg = s.lookup<Package>(data.at("package"));
            if (!pkg) {
                pkg = s.next<Package>();
                s.put(Package{pkg, data.at("package"), id});
            } else if (s.get<Package>(pkg).repository_id != id) {
                result = {409, "package already owned"};
                result.details = {{"code", "package_already_owned"}};
            }
            const auto highest = s.highestRelease(pkg);
            enrollTargets(pkg);
            std::vector<const Json*> tags;
            for (const auto& tag : loaded.releases) {
                if (tag.at("repo") == name && (selectedTag.empty() ? buildTag(str(tag, "tag")) : tag.at("tag") == selectedTag)) {
                    tags.push_back(&tag);
                }
            }
            std::ranges::sort(tags, {}, [](const auto* tag) {
                return Version::parse(str(*tag, "tag"));
            });
            if (!selectedTag.empty() && tags.empty()) {
                result = {404, "Tag not found"};
            }
            for (auto* tag : tags) {
                const auto& tagName = str(*tag, "tag");
                if (!selectedTag.empty() || tagName.starts_with("check/") || (!highest && tag == tags.back()) ||
                    (highest && Version::parse(tagName) >= highest)) {
                    auto admitted = admit(s, name, tagName, str(*tag, "commit"), source);
                    if (admitted.code != 200) {
                        result = admitted;
                    }
                }
            }
        }
        if (!targets.empty() || !s.delta<WaveRegistration>().empty()) {
            auto resetNodes = [&](const auto& ids, const auto& rows) {
                for (auto id : ids) {
                    if (auto row = rows.find(id); row != rows.end()) {
                        for (const auto* node : row->second.nodes) {
                            auto item = s.item(*node);
                            if (release(s, item).check_number) {
                                // Never extend a Check or replace the original admission or explicit retry.
                                if (!item.attempt_id && item.pending_event_id && item.state == ItemState::Enrolled &&
                                    s.waves.policy(s.pending(item.id), item.id) != WaveDispatch::Canceled) {
                                    reset(s, item, s.pass() + 1);
                                }
                            } else if (!taken(item)) {
                                reset(s, item, s.pass() + 1);
                                item.pending_event_id = catalogChange.id;
                            } else if (node->current && targets.contains({catalogChange.id, item.target_id})) {
                                // A taken build keeps its inputs. A later retry may need the changed environment.
                                const auto* pending = item.pending_event_id ? s.find<WaveEvent>(*item.pending_event_id) : nullptr;
                                if (!pending || pending->kind == WaveKind::CatalogOrRegistrationChange) {
                                    const auto& env = s.get<Target>(item.target_id).environment;
                                    const auto frozen = Json::parse(node->current->document->body).at("target");
                                    item.pending_event_id =
                                        env && buildEnvironment(*env) == frozen ? std::nullopt : std::optional{catalogChange.id};
                                }
                            }
                            s.put(item);
                        }
                    }
                }
            };
            resetNodes(targets | std::views::keys | std::views::values, s.base.rows<Target>());
            resetNodes(s.delta<WaveRegistration>() | std::views::keys | std::views::values, s.base.rows<Repository>());
            s.graphChanged = true;
        }
        return result;
    }
    namespace {
        bool available(const Changes& s, Id id) {
            return s.get<Output>(id).effective && !s.find<Mark>(id);
        }
        bool bindable(const Changes& s, const Stored<Output>& output) {
            return available(s, output.id) && std::ranges::all_of(output.request->bound, [&](Bound b) {
                       return !release(s, b.producer->item).check_number && available(s, b.output->id);
                   });
        }
        Json splitWire(const Artifact& r) {
            return {{"name", r.name},
                    {"version", r.version},
                    {"arch", r.arch},
                    {"sha256", r.sha256},
                    {"provides", r.provides},
                    {"runtime_dependencies", r.runtime_dependencies}};
        }
        Json inventory(const Changes& s, Id output) {
            auto result = Json::array();
            for (const auto* r : s.base.rows<Output>().at(output).inventory) {
                auto split = splitWire(*r->split);
                split.update({{"path", r->path}, {"served_sha256", r->served_sha256}});
                result.push_back(std::move(split));
            }
            return result;
        }
        Json binding(const Changes& s, Id out) {
            auto req = s.get<Output>(out).request_id;
            auto b = Json::parse(s.get<Document>(req).body);
            b.erase("closure");
            b.erase("contract");
            b["identity"] = s.get<Request>(req).identity;
            b["inventory"] = inventory(s, out);
            return b;
        }
        bool later(const Version* a, const Version* b) {
            return a && (!b || *a > *b);
        }
        Pick prerequisite(const Changes& s, const Node& n, const Declaration::Requirement& requirement, Id cutoff, Bound& best) {
            Pick pick;
            Id revision{};
            const Version *published = nullptr, *pending = nullptr, *idle = nullptr;
            const Node* newest = nullptr;
            bool failed = false;
            const Node* unregistered = nullptr;
            for (const auto* child : n.dependencies) {
                const auto& c = s.item(*child);
                const auto* v = &child->version;
                if (c.eligible <= cutoff && child->package.name == requirement.package) {
                    if (!newest || child->version > newest->version) {
                        newest = child;
                    }
                    if ((taken(c) || s.waiting(*child)) && later(v, pending)) {
                        pending = v;
                    } else if (c.state == ItemState::Enrolled && c.disposition == Disposition::None && later(v, idle)) {
                        idle = v;
                    }
                    failed |= c.state == ItemState::Failed || c.disposition == Disposition::Blocked;
                    auto out = child->outputs.begin();
                    bool chosen = false;
                    bool missingHook = n.openwrt && child->declaration.openwrt && child->declaration.openwrtRegister.empty();
                    while (c.reason != "cycle" && !chosen && out != child->outputs.end() &&
                           (later(v, published) || (*v == *published && out->first > revision))) {
                        const auto& output = *out->second;
                        if (bindable(s, output)) {
                            if (n.openwrt && !output.request->registered) {
                                missingHook = true;
                            } else {
                                published = v;
                                revision = out->first;
                                best = {&output, child};
                                chosen = true;
                            }
                        }
                        ++out;
                    }
                    if (missingHook && (!unregistered || child->version > unregistered->version)) {
                        unregistered = child;
                    }
                }
            }
            if (later(pending, published)) {
                pick = {Disposition::None, Cause::Waiting, newest->item.id};
            } else if (later(idle, published)) {
                pick = {Disposition::None};
            } else if (!best.output) {
                pick = {Disposition::Blocked,
                        failed         ? Cause::Failed
                        : unregistered ? Cause::Unregistered
                                       : Cause::Range,
                        newest ? newest->item.id : 0};
                if (pick.cause == Cause::Unregistered) {
                    pick.blocker = unregistered->item.id;
                } else if (!newest) {
                    pick.cause = Cause::NoProducer;
                    s.group<Release>(s.lookup<Package>(requirement.package), [&](const Release& release) {
                        if (!release.check_number && requirement.range.contains(*Version::parse(release.version))) {
                            if (s.lookup<Item>({release.id, n.item.target_id})) {
                                pick.cause = Cause::Range;
                            } else if (pick.cause == Cause::NoProducer) {
                                pick.cause = Cause::Missing;
                            }
                        }
                    });
                    pick.subject = requirement.package;
                }
            }
            return pick;
        }
        const char* contract(const Release& release) {
            return release.verification_only ? "Y-check-1" : "Y";
        }
        bool reusable(const Changes& s, const Node& n) {
            bool valid = n.retryConfigMatches;
            if (valid) {
                const auto input = Json::parse(n.current->document->body);
                const auto& tag = release(s, n.item);
                const auto& closure = input.at("closure");
                valid = input.at("contract") == contract(tag) && input.at("commit") == tag.source_commit &&
                        input.at("ci_commit") == n.declaration.ciCommit && input.at("package") == n.package.name &&
                        input.at("version") == tag.version && input.at("repository") == repository(s, n.item).name &&
                        input.at("revision") == n.current->revision &&
                        input.at("target") == buildEnvironment(*s.get<Target>(n.item.target_id).environment) &&
                        closure.size() == n.current->bound.size();
                for (size_t k = 0; valid && k < closure.size(); ++k) {
                    auto [out, producer] = n.current->bound[k];
                    valid = !release(s, producer->item).check_number && available(s, out->id) && closure[k] == binding(s, out->id);
                }
            }
            return valid;
        }
        void selection(Changes& s, const Node& n, const Text& package, Pair binding) {
            const auto prior = n.selections.find(package);
            if (n.item.state != ItemState::Enrolled || prior == n.selections.end() ||
                prior->second->producer_id.value_or(0) != binding.first || prior->second->output_id.value_or(0) != binding.second ||
                s.selections.contains(n.item.id)) {
                s.selections[n.item.id][package] = binding;
            }
        }
        Pick select(Changes& s, const Item& enrollment, Id cutoff) {
            if (enrollment.state != ItemState::Enrolled) {
                throw std::logic_error("selection requires enrollment");
            }
            const auto& n = *s.base.byId.at(enrollment.id);
            auto& bound = s.base.plan.bound;
            bound.clear();
            auto pick = enrollment.eligible <= cutoff ? n.support : Pick{Disposition::None};
            if (enrollment.attempt_id && release(s, n.item).check_number) {
                bound = n.current->bound;
                for (auto [out, producer] : bound) {
                    if (std::ranges::any_of(n.declaration.requirements, [&](const auto& dep) {
                            return dep.package == producer->package.name;
                        })) {
                        selection(s, n, producer->package.name, {producer->item.id, out->id});
                    }
                }
            } else if (pick.disposition == Disposition::Queued) {
                for (const auto& dep : n.declaration.requirements) {
                    Bound best{};
                    auto part = prerequisite(s, n, dep, cutoff, best);
                    selection(s,
                              n,
                              dep.package,
                              part.disposition == Disposition::Queued && best.output ? Pair{best.producer->item.id, best.output->id}
                                                                                     : Pair{part.blocker, 0});
                    if (pick.cause != Cause::Waiting) {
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
                                    pick = {Disposition::Blocked,
                                            Cause::Conflict,
                                            0,
                                            Json::array({std::min(at->output->id, b.output->id), std::max(at->output->id, b.output->id)})};
                                }
                            };
                            for (auto b : best.output->request->bound) {
                                include(b);
                            }
                            include(best);
                        }
                    }
                }
            }
            if (pick.cause == Cause::Conflict) {
                const auto pending = std::ranges::find_if(n.dependencies, [&](auto* c) {
                    return taken(s.item(*c)) || s.waiting(*c);
                });
                if (pending != n.dependencies.end()) {
                    pick = {Disposition::None, Cause::Waiting, (*pending)->item.id};
                }
            }
            return pick;
        }
        // Frozen wire identity uses package-name order, independent of post-order binding positions.
        Text identity(const State& state, const Node& n, const Json& env, const std::vector<Bound>& bindings) {
            Json identities = Json::array();
            std::map<Text, Json> byPackage;
            for (auto [out, producer] : bindings) {
                const auto& r = *out->request;
                std::map<Text, Text> bytes;
                for (const auto* split : out->inventory) {
                    bytes.emplace(split->path, split->served_sha256);
                }
                byPackage.emplace(producer->package.name, Json::array({r.identity, r.revision, bytes}));
            }
            for (auto& [name, value] : byPackage) {
                identities.push_back(std::move(value));
            }
            const auto& tag = state.get<Release>(n.item.release_id);
            return sha256(Json::array({tag.source_commit, n.declaration.ciTree, env, contract(tag), identities}).dump());
        }
        std::pair<Text, Json> freeze(const Changes& s, const Node& n) {
            const auto& repo = repository(s, n.item);
            const auto& tag = release(s, n.item);
            const auto env = buildEnvironment(*s.get<Target>(n.item.target_id).environment);
            Json closure = Json::array();
            for (auto b : s.base.plan.bound) {
                closure.push_back(binding(s, b.output->id));
            }
            Json inputs{{"package", n.package.name},
                        {"repository", repo.name},
                        {"commit", tag.source_commit},
                        {"ci_commit", n.declaration.ciCommit},
                        {"version", tag.version},
                        {"target", env},
                        {"closure", std::move(closure)},
                        {"contract", contract(tag)}};
            if (n.openwrt) {
                inputs["openwrt_register"] = n.declaration.openwrtRegister;
            }
            return {identity(s.base, n, env, s.base.plan.bound), std::move(inputs)};
        }

        bool allowsRebuild(const Changes& s, const Pair& pair) {
            return !s.find<DisabledRebuild>(pair) && !s.get<Repository>(pair.second).propagation_paused;
        }

        bool reenabled(const Changes& s, const Pair& pair) {
            return (s.delta<DisabledRebuild>().contains(pair) || s.delta<Repository>().contains(pair.second)) && allowsRebuild(s, pair);
        }

        bool refreshable(const Changes& s, const Node& n) {
            const bool changed = std::ranges::any_of(n.dependencies, [&](const Node* dep) {
                const Pair pair{n.package.repository_id, dep->package.repository_id};
                return reenabled(s, pair) || s.delta<Pass>().contains(dep->item.eligible);
            });

            bool newest = false;
            if (!release(s, n.item).check_number && n.item.state == ItemState::Published && n.current &&
                (changed || !s.parents<PendingParent>(n.item.id).empty())) {
                s.base.ranked(n, [&](const Node& owner, const Output& output) {
                    const bool found = owner.item.state == ItemState::Published && owner.current && owner.current->output == &output &&
                                       available(s, output.id);
                    newest = found && &owner == &n;
                    return !found;
                });
            }

            return newest;
        }

        Pair queueOrder(const Item& item) {
            return {item.release_id, item.id};
        }

        void evaluate(Changes& s, const Node& n, Id cutoff, bool refresh, Time now, WaveEvent* enabled = nullptr) {
            const auto& prior = s.item(n);
            if (prior.state == ItemState::Enrolled && (prior.reason == "cycle" || prior.disposition == Disposition::Unsupported ||
                                                       prior.eligible > cutoff || n.support.disposition != Disposition::Queued)) {
                for (const auto& requirement : n.declaration.requirements) {
                    selection(s, n, requirement.package, {});
                }
            }
            Pick condition{};
            if (prior.state == ItemState::Enrolled && prior.attempt_id && release(s, prior).check_number && !reusable(s, n)) {
                auto invalid = prior;
                invalid.state = ItemState::Failed;
                invalid.disposition = Disposition::None;
                invalid.reason = "Frozen Check inputs no longer eligible";
                invalid.pending_event_id.reset();
                s.parents<PendingParent>(prior.id, {});
                s.put(invalid);
            } else if ((refresh || prior.state == ItemState::Enrolled) && prior.reason != "cycle" &&
                       prior.disposition != Disposition::Unsupported && prior.eligible <= cutoff) {
                // Y5 proposes enrollment locally. Persist it only if Y4 can bind a different closure.
                const Item proposal{.id = prior.id, .state = ItemState::Enrolled, .eligible = prior.eligible};
                const auto pick = select(s, refresh ? proposal : prior, cutoff);
                if (refresh) {
                    std::set<Id> origins;
                    const auto& bound = n.current->bound;
                    for (const auto& [producer, output] : s.selections[prior.id] | std::views::values) {
                        const auto* selected = s.find<Output>(output);
                        if (selected && std::ranges::find(bound, selected, &Bound::output) == bound.end()) {
                            const Id parent = selected->artifact_attempt_id;
                            const auto& dep = *s.base.byId.at(producer);
                            const Pair pair{n.package.repository_id, dep.package.repository_id};
                            const bool published = dep.item.state == ItemState::Published && s.delta<Pass>().contains(dep.item.eligible);
                            const bool trigger = published || s.find<PendingParent>({prior.id, parent});
                            if ((enabled ? reenabled(s, pair)
                                         : trigger && allowsRebuild(s, pair) && s.waves.policy({{}, {parent}}) != WaveDispatch::Canceled)) {
                                origins.insert(parent);
                            }
                        }
                    }

                    if (!origins.empty() && pick.disposition == Disposition::Queued) {
                        auto i = prior;
                        reset(s, i, enabled ? cutoff + 1 : prior.eligible);
                        i.disposition = Disposition::Queued;
                        i.pending_event_id = enabled ? std::optional{recordEvent(s, *enabled)} : prior.pending_event_id;
                        s.put(i);
                    }
                    if (!enabled) {
                        // A conflicting provider may itself be queued later in this pass.
                        const bool pending = !s.delta<Pass>().empty() || pick.cause == Cause::Waiting;
                        s.parents<PendingParent>(prior.id, pending || pick.disposition == Disposition::Queued ? origins : std::set<Id>{});
                    }
                } else {
                    condition = pick;
                    if (pick.cause != Cause::None) {
                        s.classifications[prior.id] = pick.code();
                    }
                    if (prior.disposition != pick.disposition || prior.reason != pick.reason()) {
                        auto i = prior;
                        i.disposition = pick.disposition;
                        i.reason = pick.reason();
                        s.put(i);
                    }
                }
            }
            if (const auto& current = s.item(n); current.disposition == Disposition::Unsupported && current.pending_event_id) {
                s.recordItemState(current.id, now);
                auto terminal = current;
                terminal.pending_event_id.reset();
                s.parents<PendingParent>(terminal.id, {});
                s.put(terminal);
            }
            if (condition.disposition == Disposition::Blocked) {
                s.subjects[prior.id] = condition.subject;
            }
            s.wait(n, condition.cause == Cause::Waiting, condition.blocker);
        }

        Text operation(const Changes& s, const Text& prefix) {
            return prefix + "." + s.get<Control>(controlName).epoch + "." + std::to_string(s.next<Document>());
        }
        Id makeDocument(Changes& s, Kind kind, const Text& prefix, const Json& input) {
            auto id = s.next<Document>();
            s.put(Document{id, operation(s, prefix), kind, input.dump()});
            return id;
        }
        Id newAttempt(Changes& s, Id doc, Time now, Origins origin = {}) {
            const auto previous = s.base.rows<Document>().find(doc);
            auto id = s.next<Attempt>();
            s.put(Attempt{.id = id,
                          .document_id = doc,
                          .number = previous == s.base.rows<Document>().end() ? 1U : unsigned(previous->second.attempts.size() + 1),
                          .dispatched_at = now,
                          .poll_at = now,
                          .event_id = origin.event});
            s.parents<AttemptParent>(id, origin.parents);

            auto& roots = s.waves.attempts[id];
            const auto slot = [&](const PlanItem& entry) {
                roots.merge(s.waves.cause(entryOrigin(s.base, origin, entry.attempt_id, entry.first_publication == true)));
            };
            const auto* pub = previous == s.base.rows<Document>().end() ? nullptr : previous->second.publication;
            if (pub && !pub->plan.empty()) {
                for (const auto* entry : pub->itemsByAttempt | std::views::values) {
                    slot(*entry);
                }
            } else if (s.get<Document>(doc).kind == Kind::Publish && !s.delta<PlanItem>().empty()) {
                for (const auto& entry : s.delta<PlanItem>() | std::views::values) {
                    slot(*entry.row);
                }
            } else {
                roots = s.waves.cause(origin);
            }
            std::erase_if(roots, [&](Id root) {
                const auto* change = s.waves.change(root);
                return change && change->dispatch != WaveDispatch::Active;
            });
            return id;
        }
        Text space(const Json& item) {
            const auto& t = item.at("target");
            const auto family = str(t, "family");
            return family == "deb"   ? "apt/" + str(t, "distribution") + "/pool/main/" + str(item, "package") + "/" + str(t, "id") + "/"
                   : family == "rpm" ? "rpm/" + str(t, "distribution") + "/" + str(t, "release") + "/" + str(t, "arch") + "/"
                                     : "openwrt/" + str(t, "release") + "/" + str(t, "arch") + "/";
        }
        void build(Changes& s, const Node& n, Time now) {
            auto i = s.item(n);
            const auto pick = select(s, i, s.pass());
            if (pick.disposition != Disposition::Queued) {
                s.subjects[i.id] = pick.subject;
                s.classifications[i.id] = pick.code();
                s.wait(n, pick.cause == Cause::Waiting, pick.blocker);
                i.disposition = pick.disposition;
                i.reason = pick.reason();
            } else {
                auto [identity, inputs] = freeze(s, n);
                Id doc = n.current ? n.current->document_id : 0;
                const bool rebuild = i.pending_event_id &&
                                     s.get<WaveEvent>(*i.pending_event_id).requested_action == RequestedAction::Rebuild &&
                                     s.get<WaveEvent>(*i.pending_event_id).repeated_attempt_id == i.attempt_id;
                if (i.attempt_id && release(s, i).check_number) {
                    require(reusable(s, n) && i.identity == identity && !n.current->output && !rebuild,
                            "Check request is no longer reusable");
                } else if (!doc || i.identity != identity || n.current->output || rebuild) {
                    s.base.versions(n, [&](const Node& peer) {
                        if (peer.version == n.version) {
                            i.next_revision = std::max(i.next_revision, s.item(peer).next_revision);
                        }
                        return peer.version >= n.version;
                    });
                    inputs["revision"] = i.next_revision;
                    const auto& env = *s.get<Target>(i.target_id).environment;
                    doc = makeDocument(s, Kind::Build, "b", inputs);
                    i.selected_revision = i.next_revision++;
                    i.identity = identity;
                    s.put(Request{doc, i.id, i.selected_revision, identity, space(inputs), str(env, "family"), n.openwrt});
                    for (std::uint32_t pos = 0; pos < s.base.plan.bound.size(); ++pos) {
                        const auto bound = s.base.plan.bound[pos];
                        s.put(Binding{doc, bound.output->id, pos});
                    }
                }
                s.recordItemState(i.id, now);
                i.state = ItemState::Processing;
                i.disposition = Disposition::None;
                i.reason.clear();
                auto origin = s.pending(i.id);
                if (origin.event) {
                    origin.parents.clear();
                }
                i.attempt_id = newAttempt(s, doc, now, origin);
                i.pending_event_id.reset();
                s.parents<PendingParent>(i.id, {});
            }
            s.put(i);
        }
        Json plannedItem(const Stored<Attempt>& a) {
            const auto& req = *a.document->request;
            const auto wire = Json::parse(a.document->body);
            Json entry{{"item", req.item_id},
                       {"request", a.document->operation},
                       {"attempt", a.number},
                       {"run_id", *a.run_id},
                       {"identity", req.identity},
                       {"revision", req.revision},
                       {"repository", wire.at("repository")},
                       {"package", wire.at("package")},
                       {"version", wire.at("version")},
                       {"target", wire.at("target")},
                       {"artifact_id", *a.artifact_id},
                       {"artifact_digest", *a.artifact_digest},
                       {"inventory", Json::array()}};
            for (const auto* split : a.artifacts) {
                auto row = splitWire(*split);
                row["file"] = split->file;
                entry["inventory"].push_back(std::move(row));
            }
            if (req.output) {
                for (const auto* split : req.output->inventory) {
                    entry["prior_served"][split->path] = split->served_sha256;
                }
            }
            return entry;
        }
        bool retryEligible(const Changes& s, const Node& n) {
            return release(s, n.item).check_number
                       ? reusable(s, n)
                       : n.retryConfigMatches && std::ranges::all_of(n.declaration.requirements, [&](const auto& dep) {
                             Bound best{};
                             return prerequisite(s, n, dep, s.pass(), best).disposition == Disposition::Queued &&
                                    std::ranges::find(n.current->bound, best) != n.current->bound.end();
                         });
        }
        Retirements retiring(const Changes& s, Time now, const Plan& planned) {
            std::set<Id> protect;
            if (!s.base.ages.empty() && s.base.ages.begin()->first < now - retentionWindow) {
                for (const auto& n : s.base.nodes) {
                    const auto& i = s.item(*n);
                    if (release(s, i).check_number) {
                        for (const auto* out : n->outputs | std::views::values) {
                            for (auto b : out->request->bound) {
                                protect.insert(b.output->id);
                            }
                        }
                    }
                    if (i.attempt_id && (i.state == ItemState::Processing || i.state == ItemState::Built ||
                                         ((i.state == ItemState::Failed || (i.state == ItemState::Enrolled && release(s, i).check_number) ||
                                           i.disposition == Disposition::Queued) &&
                                          retryEligible(s, *n)))) {
                        for (auto b : n->current->bound) {
                            protect.insert(b.output->id);
                        }
                    }
                }
            }
            return retirements(s, now, planned, protect);
        }
        RetiredOutput retired(const Stored<Output>& out) {
            RetiredOutput row{out.request->item_id, out.request->revision, {}};
            for (const auto* split : out.inventory) {
                row.paths.push_back(split->path);
            }
            return row;
        }
        std::size_t encoded(const Json& wire) {
            std::size_t size = 0;
            for (unsigned char c : wire.dump(-1, ' ', true)) {
                size += (std::isalnum(c) || c == '_' || c == '-' || c == '.' || c == '~' || c == ' ') ? 1 : 3;
            }
            return size;
        }
        std::size_t successBytes(const State& state, const Stored<Attempt>& a) {
            Json rows = Json::array();
            for (const auto* split : a.artifacts) {
                auto wire = splitWire(*split);
                Text path = a.document->request->path_prefix + split->file;
                const auto [first, last] = state.native.equal_range({split->name, split->version, split->arch, split->sha256});
                for (auto it = first; it != last; ++it) {
                    const auto& known = it->second->path;
                    if (encoded(known) > encoded(path)) {
                        path = known;
                    }
                }
                wire.update({{"path", path}, {"served_sha256", split->sha256}});
                rows.push_back(std::move(wire));
            }
            return encoded({{"request", a.document->operation}, {"outcome", "already published"}, {"inventory", rows}});
        }
        void mark(Changes& s, Id pub, const Retirements& retire) {
            for (const auto* out : retire) {
                require(available(s, out->id), "retired output unavailable");
                s.put(Mark{out->id, pub});
            }
        }
        Id retryPublication(const Changes& s) {
            const auto& writers = s.base.writers;
            const auto found = std::ranges::find_if(writers, [&](Id id) {
                const auto& p = s.get<Publication>(id);
                return p.status == PublicationStatus::Retry && s.waves.policy({p.pending_event_id, {}}) == WaveDispatch::Active;
            });

            return found == writers.end() ? 0 : *found;
        }
        bool due(Time t, Time now, Result& result) {
            if (t > now) {
                result.deadline = std::min(result.deadline, t);
            }
            return t <= now;
        }
        const Point* rotation(const Changes& s) {
            const Point* target{};
            const auto& points = s.base.retained;
            if (std::ranges::count_if(points, [](const Point* p) {
                    return p->publication_id.has_value();
                }) >= 3) {
                auto restores = s.base.pendingRestores();
                auto it = std::ranges::find_if(points, [&](const Point* p) {
                    return p->publication_id && std::ranges::find(restores, p->id, &Restore::point_id) == restores.end();
                });
                if (it != points.end()) {
                    target = *it;
                }
            }
            return target;
        }
        bool legacyPlan(const Changes& s, const Stored<Publication>& p) {
            return std::ranges::any_of(p.plan,
                                       [&](const auto* a) {
                                           return release(s, a->document->request->node->item).check_number != 0;
                                       }) ||
                   std::ranges::any_of(p.retirements, [&](const auto* out) {
                       return release(s, out->request->node->item).check_number != 0;
                   });
        }
        bool definitive(const Attempt* a) {
            return a->outcome == Outcome::Failed || (a->run_state == RunState::Superseded && !a->claimed_at);
        }
        void archive(Changes& s, Item i) {
            i.state = ItemState::Archived;
            i.reason = "Legacy Check publication discontinued";
            i.pending_event_id.reset();
            i.disposition = Disposition::None;
            s.parents<PendingParent>(i.id, {});
            s.put(i);
        }
        void releaseEntries(Changes& s, const Stored<Publication>& p) {
            for (const auto* build : p.plan) {
                auto i = s.get<Item>(build->document->request->item_id);
                if (i.attempt_id == build->id && i.disposition == Disposition::PublicationFailed && build->entry->publication_id == p.id) {
                    i.disposition = Disposition::None;
                    s.put(i);
                }
            }
        }
        bool retryEligible(const Changes& s, const Stored<Publication>& p) {
            const auto allowed = retiring(s, std::time(nullptr), p.plan);
            return p.predecessor == s.base.predecessor() && p.rotates == rotation(s) &&
                   std::ranges::all_of(p.retirements, [&](const auto* out) {
                       return std::ranges::find(allowed, out) != allowed.end();
                   });
        }

        void publish(Changes& s, Time now, const Options& options, Result& result, const std::vector<Id>& built) {
            const auto op = operation(s, "p");
            const auto empty = encoded({{"publication", op}, {"items", Json::array()}, {"retirements", Json::array()}}) +
                               Text("id=&attempt=&run_id=&run_attempt=&status=finished&outcome=published&commit=&result=").size() +
                               op.size() + 100;
            constexpr std::size_t limit = 1024 * 1024;
            std::size_t bytes = empty;
            Plan plan;
            for (auto id : built) {
                auto item = s.get<Item>(id);
                const auto* a = &s.base.rows<Attempt>().at(*item.attempt_id);
                if (due(std::max(a->completed_at.value_or(0) + options.batch, a->retry_at.value_or(0)), now, result)) {
                    const auto row = successBytes(s.base, *a);
                    const auto extra = row + (plan.empty() ? 0 : 3);
                    if (bytes + extra <= limit) {
                        plan.push_back(a);
                        bytes += extra;
                    } else if (empty + row > limit) {
                        item.state = ItemState::Failed;
                        item.reason = "report too large";
                        s.classifications[item.id] = "report_too_large";
                        s.put(item);
                    }
                }
            }
            Retirements removals;
            Json retiredRows = Json::array();
            for (const auto* out : retiring(s, now, plan)) {
                Json row = retired(*out);
                const auto extra = encoded(row) + (removals.empty() ? 0 : 3);
                if (bytes + extra <= limit) {
                    removals.push_back(out);
                    retiredRows.push_back(std::move(row));
                    bytes += extra;
                }
            }
            if (!removals.empty() && s.base.failedRetirements.contains(removals)) {
                removals.clear();
                retiredRows.clear();
            }
            if (!plan.empty() || !removals.empty()) {
                const auto pub = s.next<Publication>();
                const auto* rotate = rotation(s);
                Json entries = Json::array();
                Origins origin;
                for (const auto* a : plan) {
                    s.put(PlanItem{.publication_id = pub,
                                   .position = std::uint32_t(entries.size()),
                                   .attempt_id = a->id,
                                   .first_publication = !a->document->request->output});
                    entries.push_back(plannedItem(*a));
                    const auto* node = a->document->request->node;
                    for (Id parent : s.parents<PendingParent>(node->item.id)) {
                        if (s.get<Document>(s.get<Attempt>(parent).document_id).kind != Kind::Build) {
                            origin.parents.insert(parent);
                        }
                    }
                }
                for (const auto* out : removals) {
                    s.put(Retirement{pub, out->id});
                }
                auto doc =
                    makeDocument(s,
                                 Kind::Publish,
                                 "p",
                                 {{"publication", op},
                                  {"items", std::move(entries)},
                                  {"retirements", std::move(retiredRows)},
                                  {"predecessor", wire(s.base.predecessor())},
                                  {"rotate", rotate ? Json{{"name", rotate->name}, {"commit", rotate->target_commit}} : Json(nullptr)}});
                s.put(Publication{.id = pub,
                                  .document_id = doc,
                                  .predecessor = s.base.predecessor(),
                                  .rotate_point = rotate ? std::optional{rotate->id} : std::nullopt,
                                  .status = PublicationStatus::Active});
                mark(s, pub, removals);
                newAttempt(s, doc, now, origin);
            }
        }
        void settleBuild(Changes& s, Attempt& attempt, Id item) {
            auto build = s.get<Item>(item);
            const auto& tag = release(s, build);
            build.state = attempt.outcome != Outcome::Built ? ItemState::Failed
                          : tag.verification_only           ? ItemState::Passed
                          : tag.check_number                ? ItemState::Archived
                                                            : ItemState::Built;
            if (!attempt.outcome) {
                attempt.reason = "run ended without final report";
            }
            build.reason = build.state == ItemState::Archived ? "Legacy Check completed without publication" : attempt.reason;
            s.parents<PendingParent>(build.id, build.state == ItemState::Built ? std::set<Id>{attempt.id} : std::set<Id>{});
            build.eligible = s.pass() + 1;
            s.put(build);
            attempt.settled = true;
        }
        void withdraw(Changes& s, const Stored<Attempt>& a, Time now) {
            Attempt finished = a;
            if (reserved(a)) {
                finished.run_state = RunState::Superseded;
                finished.completed_at = now;
                finished.reason = "Wave dispatch withdrawn";
            }
            finished.settled = true;
            s.put(finished);
            const auto& d = *a.document;
            if (d.request) {
                auto i = s.get<Item>(d.request->item_id);
                reset(s, i, s.pass() + 1);
                i.disposition = Disposition::Queued;
                i.pending_event_id = a.event_id;
                s.parents<PendingParent>(i.id, a.event_id ? std::set<Id>{} : std::set<Id>{a.id});
                s.put(i);
            } else if (const auto previous = std::ranges::find_if(d.attempts | std::views::reverse,
                                                                  [&](const auto* old) {
                                                                      return old->id < a.id && old->run_state == RunState::Completed &&
                                                                             old->claimed_at;
                                                                  });
                       !a.claimed_at && previous != d.attempts.rend() && !(*previous)->outcome) {
                // An unsent retry can yield to the original writer if its report arrives late.
                Attempt unresolved = **previous;
                unresolved.settled = false;
                s.put(unresolved);
            } else if (d.publication) {
                auto pub = s.get<Publication>(d.publication->id);
                pub.status = PublicationStatus::Ineligible;
                pub.reason = "Wave dispatch withdrawn";
                s.put(pub);
                for (const auto* out : d.publication->retirements) {
                    s.erase<Mark>(out->id);
                }
                for (const auto* entry : d.publication->plan) {
                    const auto& item = s.get<Item>(entry->document->request->item_id);
                    if (release(s, item).check_number) {
                        archive(s, item);
                    } else {
                        s.parents<PendingParent>(item.id, {a.id});
                    }
                }
            } else {
                auto r = s.get<Restore>(d.restore->id);
                r.status = s.waves.policy({{}, {a.id}}) == WaveDispatch::Canceled ? RestoreStatus::Canceled : RestoreStatus::Waiting;
                s.put(r);
            }
        }

        WaveDispatch itemPolicy(const Changes& s, const Item& i) {
            auto result = WaveDispatch::Active;
            if (!s.base.rows<WaveChange>().empty()) {
                result = s.waves.policy(s.pending(i.id), i.id);
            }

            return result;
        }

        void settle(Changes& s, const Stored<Attempt>& a, Time now, const Options& opts, Result& result) {
            auto settled = [&] {
                Attempt update = a;
                update.settled = true;
                s.put(std::move(update));
            };
            const auto& d = *a.document;
            if (!a.settled && !d.request && a.run_state == RunState::Completed &&
                due(*a.completed_at + (a.outcome ? std::min<Time>(900, 60 * a.number) : opts.grace), now, result)) {
                const bool obsolete = d.publication && legacyPlan(s, *d.publication);
                if (a.outcome && a.number >= 4 && (!obsolete || std::ranges::all_of(d.attempts, definitive))) {
                    const auto reason = a.reason;
                    s.actor = {{}, {a.id}};
                    if (d.kind == Kind::Publish) {
                        auto pub = s.get<Publication>(d.publication->id);
                        pub.status = PublicationStatus::Failed;
                        pub.reason = reason;
                        s.put(pub);
                        const auto* frozen = d.publication;
                        for (const auto* build : frozen->plan) {
                            auto i = s.get<Item>(build->document->request->item_id);
                            if (!obsolete) {
                                i.disposition = Disposition::PublicationFailed;
                                s.classifications[i.id] = "publication_failed";
                                s.put(i);
                            } else if (release(s, i).check_number) {
                                archive(s, i);
                            }
                        }
                        for (const auto* out : frozen->retirements) {
                            s.erase<Mark>(out->id);
                        }
                    } else {
                        auto r = s.get<Restore>(d.restore->id);
                        r.status = RestoreStatus::Failed;
                        r.reason = reason;
                        s.put(r);
                    }
                    settled();
                } else if (!s.waves.allows(a)) {
                    // A missing writer report leaves the leased feed mutation unresolved.
                    if (a.outcome) {
                        withdraw(s, a, now);
                    }
                } else if (s.slots < opts.slots) {
                    settled();
                    newAttempt(s, d.id, now, Origins{{}, {a.id}});
                }
            }
        }
    } // namespace
    void State::checkRetry(Node& n) const {
        n.current = n.item.attempt_id ? rows<Attempt>().at(*n.item.attempt_id).document->request : nullptr;
        n.retryConfigMatches =
            n.current && n.support.disposition == Disposition::Queued &&
            (n.item.state == ItemState::Failed || n.item.state == ItemState::Enrolled) &&
            identity(*this, n, buildEnvironment(*get<Target>(n.item.target_id).environment), n.current->bound) == n.item.identity;
    }
    void Scheduler::recover(Changes& s, Time now) const {
        std::set<Id> committed;
        for (const auto& [id, p] : s.base.rows<Publication>()) {
            if (p.status == PublicationStatus::Failed && legacyPlan(s, p) &&
                std::ranges::all_of(s.base.rows<Document>().at(p.document_id).attempts, definitive)) {
                releaseEntries(s, p);
            }
        }
        for (auto id : s.base.writers) {
            const auto& p = s.base.rows<Publication>().at(id);
            const auto& attempts = s.base.rows<Document>().at(p.document_id).attempts;
            const auto pending = [](const Attempt* a) {
                return a->dispatch_state == Dispatch::Pending && !a->run_id && !a->uncertain && !a->claimed_at && !a->outcome;
            };
            const auto* last = attempts.back();
            const bool manual =
                p.status == PublicationStatus::Retry ||
                (last->event_id && s.get<WaveEvent>(*last->event_id).requested_action == RequestedAction::Retry && pending(last));
            const bool unsent = std::ranges::all_of(attempts, pending);
            if ((legacyPlan(s, p) && (unsent || (manual && std::ranges::all_of(attempts,
                                                                               [&](const auto* a) {
                                                                                   return (a == last && pending(a)) ||
                                                                                          (a->settled && definitive(a));
                                                                               })))) ||
                (unsent && !p.retirements.empty() && !retryEligible(s, p))) {
                Publication stopped = p;
                stopped.status = PublicationStatus::Ineligible;
                stopped.pending_event_id.reset();
                stopped.reason = "Unsent publication ineligible after Check transition";
                for (const auto* a : attempts) {
                    if (reserved(*a)) {
                        Attempt fenced = *a;
                        fenced.run_state = RunState::Superseded;
                        fenced.settled = true;
                        fenced.completed_at = now;
                        fenced.reason = stopped.reason;
                        s.put(fenced);
                    }
                }
                for (const auto* out : p.retirements) {
                    if (auto mark = s.find<Mark>(out->id); mark && mark->publication_id == id) {
                        s.erase<Mark>(out->id);
                    }
                }
                releaseEntries(s, p);
                s.put(stopped);
            } else {
                for (const auto* a : p.plan) {
                    committed.insert(a->id);
                }
            }
        }

        for (const auto& n : s.base.nodes) {
            auto i = s.item(*n);
            for (const auto* dep : n->dependencies) {
                if (release(s, dep->item).check_number) {
                    s.links[{i.id, dep->item.id}] = false;
                }
            }
            const auto& tag = release(s, i);
            if (tag.check_number && !tag.verification_only && i.attempt_id && !committed.contains(*i.attempt_id)) {
                const auto& a = s.base.rows<Attempt>().at(*i.attempt_id);
                const auto* event = i.pending_event_id ? s.find<WaveEvent>(*i.pending_event_id) : nullptr;
                const bool obsolete = i.state == ItemState::Enrolled && a.run_state != RunState::Superseded &&
                                      (!event || event->requested_action != RequestedAction::Retry);
                if (obsolete || (i.state == ItemState::Built && i.disposition != Disposition::PublicationFailed)) {
                    if (a.outcome != Outcome::Built || (a.entry && a.entry->result == PublicationItemResult::Rejected) ||
                        (obsolete && n->current->output && n->current->output->effective)) {
                        i.state = n->current->output && n->current->output->effective ? ItemState::Published : ItemState::Failed;
                        i.reason = "Obsolete automatic Check work withdrawn";
                        i.pending_event_id.reset();
                        i.disposition = Disposition::None;
                        s.parents<PendingParent>(i.id, {});
                        s.put(i);
                    } else {
                        archive(s, i);
                    }
                }
            }
        }
        s.cycles();
        s.recovered = true;
    }
    Result Scheduler::turn(Changes& s, Time now) const {
        Result result;
        for (auto aid : s.base.open) {
            const auto& attempt = s.base.rows<Attempt>().at(aid);
            if (reserved(attempt) && !attempt.run_id && attempt.dispatch_state == Dispatch::Pending && !attempt.uncertain &&
                !s.waves.allows(attempt)) {
                withdraw(s, attempt, now);
            } else if (reserved(attempt) && !attempt.claimed_at && due(attempt.dispatched_at + config.queue, now, result)) {
                Attempt fenced = attempt;
                fenced.run_state = RunState::Superseded;
                fenced.settled = true;
                s.put(fenced);
                if (attempt.run_id) {
                    result.fencedRuns.push_back(*attempt.run_id);
                }
                if (s.waves.allows(attempt)) {
                    auto next = newAttempt(s, attempt.document_id, now, Origins{{}, {attempt.id}});
                    if (const auto* request = attempt.document->request) {
                        auto item = s.get<Item>(request->item_id);
                        item.attempt_id = next;
                        s.put(item);
                    }
                } else {
                    withdraw(s, attempt, now);
                }
            } else if (s.recovered) {
                settle(s, attempt, now, config, result);
            }
        }
        if (s.recovered) {
            if (!s.durable()) {
                auto cutoff = s.pass();
                if ((!cutoff || s.get<Pass>(cutoff).scanned) && s.base.lastEligible > cutoff) {
                    s.put(Pass{cutoff + 1, now, false});
                    for (const auto& node : s.base.nodes) {
                        if (node->item.eligible == cutoff + 1 && node->item.pending_event_id) {
                            s.put(PassEvent{cutoff + 1, *node->item.pending_event_id});
                        }
                    }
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
                    const bool triggers = !s.base.rows<PendingParent>().empty() || !s.delta<Pass>().empty();
                    for (const auto& n : s.base.nodes) {
                        const bool published = n->item.state == ItemState::Published;
                        const bool refresh = triggers && refreshable(s, *n);
                        if (triggers && published && !refresh) {
                            s.parents<PendingParent>(n->item.id, {});
                        }
                        if ((!published || refresh || n->waiting) &&
                            (n->item.state != ItemState::Enrolled || itemPolicy(s, n->item) != WaveDispatch::Canceled)) {
                            evaluate(s, *n, cutoff, refresh, now);
                            const auto& i = s.item(*n);
                            processing |= i.state == ItemState::Processing;
                            if (i.eligible <= cutoff && (i.disposition == Disposition::Queued || i.state == ItemState::Built) &&
                                itemPolicy(s, i) == WaveDispatch::Active) {
                                if (i.disposition == Disposition::Queued) {
                                    ready.push_back(n.get());
                                } else if (i.state == ItemState::Built && !release(s, i).check_number &&
                                           i.disposition != Disposition::PublicationFailed) {
                                    built.push_back(i.id);
                                }
                            }
                        }
                    }
                    if (s.slots < config.slots && !s.base.writerOccupied(s.writerRun)) {
                        auto intents = s.base.pendingRestores();
                        const auto intent = std::ranges::find_if(intents, [&](const Restore& r) {
                            const auto* event = s.base.rows<Document>().at(r.document_id).restoreEvent;
                            return !event || s.waves.policy({event->id, {}}) == WaveDispatch::Active;
                        });
                        if (intent != intents.end() && !processing) {
                            Restore r = *intent;
                            Origins origin;
                            if (const auto* event = s.base.rows<Document>().at(r.document_id).restoreEvent) {
                                origin.event = event->id;
                            }
                            newAttempt(s, r.document_id, now, origin);
                            r.status = RestoreStatus::Active;
                            s.put(r);
                        } else if (!s.paused()) {
                            if (auto id = retryPublication(s)) {
                                auto p = s.get<Publication>(id);
                                const auto& frozen = s.base.rows<Publication>().at(id);
                                releaseEntries(s, frozen);
                                const bool resumed = p.pending_event_id && s.waves.change(*p.pending_event_id);
                                if (resumed && !retryEligible(s, frozen)) {
                                    p.status = PublicationStatus::Ineligible;
                                } else {
                                    if (resumed) {
                                        mark(s, id, frozen.retirements);
                                    }
                                    p.status = PublicationStatus::Active;
                                    const auto aid = newAttempt(s, p.document_id, now, Origins{p.pending_event_id, {}});
                                    for (const auto* build : s.base.rows<Document>().at(p.document_id).publication->plan) {
                                        const auto first = s.base.rows<Document>()
                                                               .at(p.document_id)
                                                               .publication->itemsByAttempt.at(build->id)
                                                               ->first_publication;
                                        s.parents<PendingParent>(build->document->request->item_id, {first == true ? build->id : aid});
                                    }
                                }
                                p.pending_event_id.reset();
                                s.put(p);
                            } else if ((!s.base.ages.empty() && due(s.base.ages.begin()->first + retentionWindow + 1, now, result)) ||
                                       !built.empty()) {
                                publish(s, now, config, result, built);
                            }
                        }
                    }
                    if (!s.paused() && s.slots < config.slots) {
                        std::ranges::sort(ready, {}, [&](const Node* n) {
                            return queueOrder(s.item(*n));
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
        void publishOutput(Changes& s, const Stored<Attempt>& a, const ItemResult& row, Time now, Id publication, Id writer) {
            const auto& req = *a.document->request;
            require(a.artifacts.size() == row.inventory.size(), "split count mismatch");
            const auto* prior = req.output;
            const auto id = prior ? prior->id : s.next<Output>();
            if (!prior || !prior->effective) {
                s.put(AvailabilityChange{s.next<AvailabilityChange>(), id, now, true, publication, {}, writer});
            }
            s.put(Output{id, req.document_id, a.id, now, true});
            std::set<Text> names, paths;
            for (const auto& split : row.inventory) {
                const auto found = std::ranges::find(a.artifacts, split.name, &Artifact::name);
                require(found != a.artifacts.end() && names.insert(split.name).second && paths.insert(split.path).second,
                        "unexpected reported split");
                const auto& src = **found;
                require(src.arch == split.arch && src.version == split.version && src.sha256 == split.sha256 &&
                            std::ranges::equal(src.declaredProvides, split.provides) &&
                            std::ranges::equal(src.declaredDependencies, split.dependencies) &&
                            (req.family == "rpm" || split.served == src.sha256),
                        "inventory mismatch");
                bool known = split.path == req.path_prefix + src.file;
                if (!known) {
                    const auto boundary =
                        req.family == "deb" ? req.path_prefix.substr(0, req.path_prefix.find("/pool/main/") + 11) : req.path_prefix;
                    const auto [first, last] = s.base.native.equal_range({src.name, src.version, src.arch, src.sha256});
                    for (auto it = first; it != last; ++it) {
                        const auto& bin = *it->second;
                        known |= bin.path == split.path && bin.served_sha256 == split.served && split.path.starts_with(boundary);
                    }
                }
                require(known, "invalid split namespace");
                if (prior) {
                    require(std::ranges::any_of(prior->inventory,
                                                [&](const auto* bin) {
                                                    return bin->split_id == src.id && bin->path == split.path &&
                                                           bin->served_sha256 == split.served;
                                                }),
                            "republished inventory changed");
                } else {
                    s.put(Inventory{s.next<Inventory>(), id, split.path, src.id, split.served});
                }
            }
        }
        void finishPublication(Changes& s, Attempt& attempt, const Report& report, Time now) {
            const auto& doc = s.base.rows<Document>().at(attempt.document_id);
            const auto& frozen = *doc.publication;
            const auto pid = frozen.id;
            WaveEvent repair{.at = now, .kind = WaveKind::PublicationRepair, .publication_document_id = doc.id};
            require(report.publication == doc.operation && report.items.size() == frozen.plan.size() &&
                        std::ranges::equal(frozen.retirements,
                                           report.retired,
                                           {},
                                           [](const auto* out) {
                                               return retired(*out);
                                           }),
                    "incomplete publication result");
            std::uint32_t position = 0;
            for (const auto* a : frozen.plan) {
                const auto& req = *a->document->request;
                const auto& row = report.items.at(a->document->operation);
                auto i = s.get<Item>(req.item_id);
                require(i.state == ItemState::Built && i.selected_revision == req.revision && i.identity == req.identity,
                        "stale publication item");
                auto planItem = s.get<PlanItem>({pid, position++});
                const bool published = row.outcome == "published" || row.outcome == "already published";
                planItem.result = published ? PublicationItemResult::Published : PublicationItemResult::Rejected;
                planItem.failure = row.failure;
                planItem.reason = row.reason;
                s.put(planItem);
                if (published) {
                    publishOutput(s, *a, row, now, pid, attempt.id);
                    i.state = ItemState::Published;
                    i.pending_event_id.reset();
                    s.parents<PendingParent>(i.id, {});
                    i.reason = row.outcome;
                } else {
                    const auto& failure = row.failure;
                    s.classifications[i.id] = failure;
                    if (release(s, i).check_number) {
                        require(failure == "artifact-invalid" || failure == "immutable-conflict" || failure == "artifact-unavailable" ||
                                    failure == "artifact-expired" || (failure == "served-digest-changed" && req.output),
                                "unknown item failure");
                        i.state = ItemState::Failed;
                        s.parents<PendingParent>(i.id, {});
                    } else if (failure == "artifact-unavailable") {
                        auto a = s.get<Attempt>(*i.attempt_id);
                        a.retry_at = now + (a.retry_at ? std::clamp<Time>(now - *a.completed_at + 60, 60, 900) : 60);
                        s.put(a);
                    } else if (failure == "artifact-expired" || failure == "served-digest-changed") {
                        require(failure != "served-digest-changed" || req.output, "unexpected served digest failure");
                        const auto origin = publicationOrigin(s.base, attempt.id, a->id);
                        if (s.waves.policy(origin) != WaveDispatch::Active) {
                            i.pending_event_id = origin.event;
                            s.parents<PendingParent>(i.id, origin.parents);
                        } else if (req.output) {
                            i.pending_event_id = recordEvent(s, repair);
                        }
                        i.state = ItemState::Enrolled;
                        i.disposition = Disposition::Queued;
                    } else {
                        require(failure == "artifact-invalid" || failure == "immutable-conflict", "unknown item failure");
                        i.state = ItemState::Failed;
                        s.parents<PendingParent>(i.id, {});
                    }
                    i.reason = row.reason;
                }
                i.eligible = s.pass() + 1;
                s.put(i);
            }
            for (const auto* out : frozen.retirements) {
                auto oid = out->id;
                require(s.get<Mark>(oid).publication_id == pid, "retirement mark lost");
                auto o = s.get<Output>(oid);
                if (o.effective) {
                    s.put(AvailabilityChange{s.next<AvailabilityChange>(), oid, now, false, pid, {}, attempt.id});
                }
                o.effective = false;
                s.put(o);
                s.erase<Mark>(oid);
            }
            auto pub = s.get<Publication>(pid);
            pub.status = PublicationStatus::Published;
            pub.resulting_commit = report.commit;
            pub.settled_at = now;
            s.put(pub);
            Id point = s.next<Point>();
            s.put(Point{point, doc.operation, pid, report.commit});
            s.base.eachEffective([&](Id id) {
                if (!s.delta<Output>().contains(id)) {
                    s.put(Member{point, id});
                }
            });
            for (const auto& [id, edit] : s.delta<Output>()) {
                if (edit.row && edit.row->effective) {
                    s.put(Member{point, id});
                }
            }
            attempt.settled = true;
        }
        void finishRestore(Changes& s, Attempt& attempt, const Report& report, Time now) {
            auto r = s.get<Restore>(s.base.rows<Document>().at(attempt.document_id).restore->id);
            const auto& p = s.get<Point>(r.point_id);
            require(report.target == p.name && report.commit == p.target_commit, "restore result mismatch");
            const auto& members = s.base.rows<Member>();
            std::set<Id> outputs;
            s.base.eachEffective([&](Id id) {
                outputs.insert(id);
            });
            for (auto it = members.lower_bound({p.id, 0}); it != members.end() && it->first.first == p.id; ++it) {
                outputs.insert(it->first.second);
            }
            for (auto id : outputs) {
                auto o = s.get<Output>(id);
                const bool has = members.contains({p.id, id});
                if (o.effective != has) {
                    s.put(AvailabilityChange{s.next<AvailabilityChange>(), id, now, has, {}, r.id, attempt.id});
                    o.effective = has;
                    s.put(o);
                }
                const auto& req = s.get<Request>(o.request_id);
                auto i = s.get<Item>(req.item_id);
                if (i.selected_revision == req.revision && i.identity == req.identity) {
                    const bool legacy = release(s, i).check_number;
                    i.state = has ? ItemState::Published : legacy ? ItemState::Archived : ItemState::Built;
                    if (legacy) {
                        i.pending_event_id.reset();
                        i.reason = has ? "Restored legacy publication" : "Legacy publication excluded by restore";
                    }
                    i.disposition = Disposition::None;
                    i.eligible = s.pass() + 1;
                    i.attempt_id = o.artifact_attempt_id;
                    s.parents<PendingParent>(i.id, has || legacy ? std::set<Id>{} : std::set<Id>{attempt.id});
                    s.put(i);
                }
            }
            r.status = RestoreStatus::Restored;
            s.put(r);
            attempt.settled = true;
        }
        bool failure(const Item& i) {
            return i.state == ItemState::Failed || i.disposition == Disposition::Blocked || i.disposition == Disposition::PublicationFailed;
        }
        struct Decision {
            Text retry{"not_retryable"}, rebuild{"not_rebuildable"}, acknowledge{"not_actionable"};
            Id expected{}, head{};
            bool acknowledged{}, terminal{};
            const Item *replacement{}, *superseded{};

            void project(Json& out, bool detail, bool onlyRetry = false) const {
                auto& actions = out["actions"] = Json::array();
                if (detail) {
                    out["refusals"] = Json::object();
                }
                auto offer = [&](const Text& verb, const Text& denial) {
                    if (denial.empty()) {
                        actions.push_back(verb);
                    } else if (detail) {
                        out["refusals"][verb] = {{"code", denial}};
                    }
                };

                offer("retry", retry);
                if (!onlyRetry) {
                    offer("rebuild", rebuild);
                    offer("acknowledge", acknowledge);
                }
                if (detail && expected && !actions.empty()) {
                    out["expected_canceled_event_id"] = expected;
                }
            }
        };

        Id canceledIntent(const Changes& s, const Stored<Attempt>& a) {
            const auto* change = a.repeat ? s.waves.change(a.repeat->id) : nullptr;

            return change && change->dispatch == WaveDispatch::Canceled && a.repeat->requested_action ? a.repeat->id : 0;
        }

        Decision itemDecision(const Changes& s, const Node& n) {
            Decision d;
            const auto& i = n.item;
            if (failure(i)) {
                s.base.versions(n, [&](const Node& peer) {
                    const bool newer = peer.version > n.version;
                    if (newer && peer.everPublished) {
                        d.superseded = &peer.item;
                    } else if (newer && !d.replacement) {
                        d.replacement = &peer.item;
                    }
                    return newer && !peer.everPublished;
                });
                if (!n.history.empty()) {
                    const auto& last = *n.history.back();
                    d.head = last.id;
                    d.acknowledged = s.find<StateAcknowledgement>(last.id);
                    if (!d.acknowledged && !d.superseded &&
                        s.waves.policy({last.event_id, s.parents<StateParent>(last.id)}, i.id) != WaveDispatch::Canceled) {
                        d.acknowledge.clear();
                    }
                }
            }

            if (i.attempt_id) {
                const auto& a = s.base.rows<Attempt>().at(*i.attempt_id);
                const auto* entry = a.entry;
                const bool supported = n.support.disposition == Disposition::Queued && !n.waiting &&
                                       i.disposition != Disposition::Blocked && i.disposition != Disposition::Unsupported;
                const auto guard = canceledIntent(s, a);
                const bool repeat = guard && i.pending_event_id == guard && i.state == ItemState::Enrolled && supported &&
                                    itemPolicy(s, i) == WaveDispatch::Canceled;
                const bool failed = i.state == ItemState::Failed;
                d.terminal = a.outcome == Outcome::Built && entry && entry->result == PublicationItemResult::Rejected &&
                             (entry->failure == "artifact-invalid" || entry->failure == "immutable-conflict") &&
                             s.get<Publication>(entry->publication_id).status == PublicationStatus::Published;
                if (a.outcome != Outcome::Built && (!release(s, i).check_number || reusable(s, n)) &&
                    (failed || (repeat && a.repeat->requested_action == RequestedAction::Retry))) {
                    d.retry.clear();
                }
                if (!release(s, i).check_number && supported &&
                    (i.state == ItemState::Published || (failed && d.terminal) ||
                     (repeat && a.repeat->requested_action == RequestedAction::Rebuild && (a.document->request->output || d.terminal)))) {
                    d.rebuild.clear();
                }
                if (repeat && (d.retry.empty() || d.rebuild.empty())) {
                    d.expected = guard;
                }
            }

            return d;
        }

        Decision writerDecision(const Changes& s, const Stored<Publication>& p) {
            Decision d;
            d.retry = p.status != PublicationStatus::Failed || legacyPlan(s, p) ? "not_failed"
                      : s.base.writerOccupied(s.writerRun)                      ? "writer_busy"
                                                                                : "";
            if (d.retry.empty()) {
                const auto& attempts = s.base.rows<Document>().at(p.document_id).attempts;
                if (!attempts.empty()) {
                    d.expected = canceledIntent(s, *attempts.back());
                }
            }

            return d;
        }

        struct RestoreDecision {
            Id writer{};
            Text denial;
        };

        RestoreDecision restoreDecision(const State& state, Id point) {
            RestoreDecision result;
            if (std::ranges::find(state.retained, point, &Point::id) == state.retained.end()) {
                result.denial = "ineligible_rollback_point";
            } else {
                auto match = std::ranges::find_if(state.writers, [&](Id id) {
                    return state.get<Publication>(id).rotate_point == point;
                });
                if (match != state.writers.end()) {
                    result = {*match, "rotation_in_progress"};
                }
            }

            return result;
        }

        Json itemView(const Changes& s, const Node* n, bool full = true, bool owner = true) {
            const auto decision = itemDecision(s, *n);
            const auto& i = n->item;
            auto condition = n->waiting ? "waiting" : label(i.disposition);
            Json detail{{"id", key(s, i)}, {"revision", i.selected_revision}, {"stage", condition.empty() ? label(i.state) : condition}};
            if (full) {
                detail.update({{"package", n->package.name},
                               {"repo", repository(s, i).name},
                               {"version", release(s, i).version},
                               {"check_number", release(s, i).check_number},
                               {"verification_only", release(s, i).verification_only},
                               {"source_commit", release(s, i).source_commit},
                               {"target", s.get<Target>(i.target_id).name},
                               {"identity", wire(i.identity)},
                               {"order", i.release_id},
                               {"eligible", i.eligible},
                               {"condition", condition}});
            }
            if (full || i.state == ItemState::Failed || i.state == ItemState::Built || i.disposition == Disposition::Blocked) {
                detail.update({{"state", label(i.state)}, {"reason", i.reason}, {"retryable", decision.retry.empty()}});
            }
            if ((i.state == ItemState::Enrolled || i.state == ItemState::Built) && !failure(i)) {
                const auto policy = itemPolicy(s, i);
                if (policy != WaveDispatch::Active) {
                    detail["stage"] = label(policy);
                }
            }
            if (i.disposition == Disposition::Queued && detail.at("stage") == "queued") {
                detail["queue_order"] = queueOrder(i);
            }
            if (n->blocker) {
                detail["blocker"] = key(s, s.get<Item>(n->blocker));
            }
            if (i.attempt_id) {
                const auto& a = s.base.rows<Attempt>().at(*i.attempt_id);
                if (i.state == ItemState::Processing) {
                    detail["stage"] = a.claimed_at ? "build_running" : "queued_on_github";
                }
                if (full || i.state == ItemState::Failed || i.disposition == Disposition::Blocked) {
                    detail.update({{"request", a.document->operation},
                                   {"attempt", a.number},
                                   {"run", wire(a.run_id)},
                                   {"finished_at", a.completed_at.value_or(0)}});
                }
            }
            detail["attention"] = decision.acknowledge.empty();
            if (decision.head) {
                detail["state_change"] = decision.head;
                detail["acknowledged"] = decision.acknowledged;
            }
            if (decision.superseded) {
                detail["superseded_by"] = key(s, *decision.superseded);
            }
            if (decision.replacement) {
                detail["replacement"] = key(s, *decision.replacement);
            }
            if (owner) {
                decision.project(detail, false);
            }
            return detail;
        }
    } // namespace
    void decisions(Json& detail, const State& state, const Text& entity, Id id) {
        const Changes s(state);
        if (entity == "publications") {
            const auto& pub = state.rows<Publication>().at(id);
            writerDecision(s, pub).project(detail, true, true);
            for (const auto& [key, point] : state.rows<Point>()) {
                if (point.publication_id == id) {
                    const auto decision = restoreDecision(state, key);
                    auto& restore = detail["restore"] = {{"point_id", key}, {"allowed", decision.denial.empty()}};
                    if (!decision.denial.empty()) {
                        restore["code"] = decision.denial;
                        if (decision.writer) {
                            restore["publication_id"] = decision.writer;
                        }
                    }
                }
            }
        } else if (entity == "builds") {
            itemDecision(s, *state.byId.at(id)).project(detail, true);
        } else if (entity == "tries") {
            if (const auto* request = state.rows<Attempt>().at(id).document->request) {
                auto decision = itemDecision(s, *request->node);
                if (request->node->item.attempt_id != id) {
                    decision.retry = "stale_attempt";
                }
                decision.project(detail, true, true);
            } else {
                detail["actions"] = Json::array();
                detail["refusals"] = Json::object();
            }
        }
    }

    Result Scheduler::claim(Changes& s, const Text& kind, const Text& op, const Json& who, Time now) const {
        Result result{409, "stale attempt or foreign run"};
        auto* found = s.base.attempt(kind, op, who.at("attempt"));
        const Id run = who.at("run_id");
        if (found && who.at("run_attempt") == 1 && run && found->document->attempts.back() == found &&
            found->run_state != RunState::Superseded && (!found->run_id || *found->run_id == run) &&
            (reserved(*found) || found->claimed_at)) {
            if (!found->claimed_at) {
                Attempt a = *found;
                a.claimed_at = now;
                a.run_state = RunState::Claimed;
                a.run_id = run;
                a.dispatch_state = Dispatch::Sent;
                s.put(a);
            }
            Json grant = who;
            grant.update(
                {{"id", op}, {"granted", true}, {"document", found->document->body}, {"document_sha256", sha256(found->document->body)}});
            result = {200, grant.dump()};
        }
        return result;
    }
    Report::Report(const Json& wire)
        : attempt(wire.at("attempt"))
        , run(wire.at("run_id"))
        , runAttempt(wire.at("run_attempt")) {
        require(str(wire, "status") == "finished", "invalid report status");
        digest = sha256(wire.dump());
        if (wire.contains("verification")) {
            verification = str(wire, "verification");
        }
        outcome = parseEnum<Outcome>(str(wire, "outcome"));
        reason = wire.value("reason", "");
        if (wire.contains("timings")) {
            for (const auto& [name, seconds] : wire.at("timings").items()) {
                require(wire.at("timings").is_object() && !name.empty() && name.size() <= 100 && seconds.is_number_integer(),
                        "invalid timing");
                timings.emplace(name, seconds.get<Time>());
            }
        }
        auto splits = [](const Json& list, bool build) {
            require(list.is_array(), "invalid split array");
            std::vector<ReportSplit> rows;
            std::set<Text> names, files;
            for (const auto& v : list) {
                const auto& file = str(v, build ? "file" : "path");
                ReportSplit split{.name = str(v, "name"),
                                  .version = str(v, "version"),
                                  .arch = str(v, "arch"),
                                  .sha256 = str(v, "sha256"),
                                  .file = build ? file : "",
                                  .path = build ? "" : file,
                                  .served = build ? "" : str(v, "served_sha256"),
                                  .provides = v.at("provides").get<std::vector<Text>>(),
                                  .dependencies = v.at("runtime_dependencies").get<std::vector<Text>>()};
                require(!split.name.empty() && split.name.size() <= 240 && names.insert(split.name).second && !split.version.empty() &&
                            split.version.size() <= 255 && !split.arch.empty() && split.arch.size() <= 100 &&
                            coreci::digest(split.sha256, 64),
                        "invalid split metadata");
                require(!file.empty() && files.insert(file).second &&
                            (build ? file.size() <= 255 && file != "." && file != ".." && file.find('/') == Text::npos
                                   : file.size() <= 512 && !file.starts_with('/') && file.find("..") == Text::npos &&
                                         coreci::digest(str(v, "served_sha256"), 64)),
                        "invalid split path");
                rows.push_back(std::move(split));
            }
            return rows;
        };
        if (outcome == Outcome::Built) {
            artifact = wire.at("artifact_id");
            artifactDigest = str(wire, "artifact_digest");
            inventory = splits(wire.at("inventory"), true);
            require(artifact && coreci::digest(artifactDigest, 64) && !inventory.empty(), "invalid artifact");
        } else if (outcome == Outcome::Published || outcome == Outcome::Restored) {
            commit = str(wire, "commit");
            require(coreci::digest(commit, 40), "invalid writer commit");
            if (outcome == Outcome::Restored) {
                target = str(wire, "target");
            } else {
                const auto& result = wire.at("result");
                publication = str(result, "publication");
                retired = result.at("retirements").get<decltype(retired)>();
                require(result.at("items").is_array(), "invalid publication results");
                for (const auto& item : result.at("items")) {
                    ItemResult row{str(item, "outcome"), {}, {}, splits(item.at("inventory"), false)};
                    if (row.outcome == "failed") {
                        row.reason = str(item, "reason");
                        row.failure = str(item, "failure");
                        require(row.inventory.empty(), "failed item has inventory");
                    } else {
                        require(row.outcome == "published" || row.outcome == "already published", "unexpected item outcome");
                    }
                    require(items.emplace(str(item, "request"), std::move(row)).second, "duplicate item result");
                }
            }
        }
    }
    namespace {
        bool validProof(const Changes& s, const Stored<Document>& doc, const Report& report) {
            bool valid = !report.verification;
            if (doc.request && report.outcome == Outcome::Built) {
                const auto job = Json::parse(doc.body);
                const auto& tag = release(s, doc.request->node->item);
                const auto mode = job.value("contract", "Y");
                if (mode != contract(tag)) {
                    valid = false;
                } else if (tag.verification_only) {
                    const auto& target = job.at("target");
                    const auto& family = doc.request->family;
                    const auto suffix = family == "deb"   ? "~" + str(target, "codename")
                                        : family == "rpm" ? "." + str(target, "disttag")
                                                          : "";
                    const auto version =
                        str(job, "version") + (suffix.empty() ? "-r" : "-") + std::to_string(doc.request->revision) + suffix;
                    auto native = [](const Text& name) {
                        return name.size() <= 240 && name.find_first_of(".+~-") != 0 && std::ranges::all_of(name, [](unsigned char c) {
                                   return std::isalnum(c) || std::string_view("_.+~-").find(c) != Text::npos;
                               });
                    };
                    valid = report.verification == "Y-check-1" && std::ranges::all_of(report.inventory, [&](const auto& split) {
                                return native(split.file) && native(split.name) && split.file.ends_with("." + family) &&
                                       split.version == version &&
                                       (split.arch == str(target, "arch") || split.arch == "all" || split.arch == "noarch");
                            });
                }
            }
            return valid;
        }
    } // namespace
    Result Scheduler::report(Changes& s, const Text& kind, const Text& op, const Report& report, Time now) const {
        Result result{409, "stale report or foreign owner"};
        auto* found = s.base.attempt(kind, op, report.attempt);
        if (found && found->claimed_at && report.runAttempt == 1 && found->run_id == report.run) {
            Attempt a = *found;
            if (a.outcome) {
                if (a.report_digest == report.digest) {
                    result = {};
                }
            } else if (a.settled && found->document->request) {
                result = {409, "late final report"};
            } else if (!a.settled && a.run_state != RunState::Superseded && !validProof(s, *found->document, report)) {
                result = {400, "Invalid verification evidence"};
            } else if (!a.settled && a.run_state != RunState::Superseded) {
                s.actor = {{}, {a.id}};
                a.run_state = RunState::Completed;
                a.completed_at = a.completed_at.value_or(now);
                a.outcome = report.outcome;
                a.report_digest = report.digest;
                a.reason = report.reason;
                for (const auto& [name, seconds] : report.timings) {
                    s.put(Timing{a.id, name, seconds});
                }
                if (a.outcome == Outcome::Built) {
                    a.artifact_id = report.artifact;
                    a.artifact_digest = report.artifactDigest;
                    for (const auto& row : report.inventory) {
                        s.put(Artifact{s.next<Artifact>(),
                                       a.id,
                                       row.file,
                                       row.name,
                                       row.version,
                                       row.arch,
                                       row.sha256,
                                       row.dependencies,
                                       row.provides});
                    }
                } else if (a.outcome == Outcome::Published) {
                    finishPublication(s, a, report, now);
                } else if (a.outcome == Outcome::Restored) {
                    finishRestore(s, a, report, now);
                }
                if (found->document->request) {
                    settleBuild(s, a, found->document->request->item_id);
                }
                s.put(a);
                result = {};
            }
        }
        return result;
    }
    Result Scheduler::handoff(Changes& s, Id id) const {
        auto a = s.get<Attempt>(id);
        const bool allowed =
            a.dispatch_state == Dispatch::Pending && !a.run_id && reserved(a) && s.waves.allows(s.base.rows<Attempt>().at(id));
        if (allowed) {
            a.dispatch_state = Dispatch::Sent;
            s.put(a);
        }

        return allowed ? Result{} : Result{409, "dispatch no longer pending"};
    }

    Result Scheduler::dispatchFailed(Changes& s, Id aid, int status, Time now) const {
        auto a = s.get<Attempt>(aid);
        if (!a.run_id && reserved(a)) {
            ++a.dispatch_failures;
            a.uncertain |= status < 400 || status >= 500;
            if (!a.uncertain && a.dispatch_failures >= 4) {
                a.run_state = RunState::Completed;
                a.completed_at = now;
                a.outcome = Outcome::Failed;
                a.reason = "dispatch rejected " + std::to_string(status);
                if (const auto* request = s.base.rows<Document>().at(a.document_id).request) {
                    settleBuild(s, a, request->item_id);
                }
            } else if (now < a.dispatched_at + config.queue) {
                a.dispatch_state = Dispatch::Pending;
                a.retry_at = now + (1 << std::min<Id>(a.dispatch_failures, 6));
            }
            s.put(a);
        }
        return {};
    }
    Result Scheduler::observed(Changes& s, Id aid, const Json& run, Time now) const {
        auto a = s.get<Attempt>(aid);
        if (reserved(a)) {
            const auto limit = config.runDeadline(a);
            a.poll_at = now + config.poll;
            if (run.contains("id") && (!a.run_id || *a.run_id == run.at("id"))) {
                a.run_id = run.at("id").get<Id>();
                a.dispatch_state = Dispatch::Sent;
                if (run.at("status") == "completed") {
                    a.completed_at = now;
                    a.run_state = RunState::Completed;
                    a.conclusion = str(run, "conclusion");
                    if (const auto* request = s.base.rows<Document>().at(a.document_id).request) {
                        settleBuild(s, a, request->item_id);
                    }
                } else if (a.claimed_at && now >= limit) {
                    a.cancel_requested = true;
                }
            }
            s.put(a);
        }
        return {};
    }
    namespace {
        bool integer(const Json& value, Id minimum = 1) {
            return value.is_number_unsigned() ? value.get<Id>() >= minimum
                                              : value.is_number_integer() && value.get<Time>() >= static_cast<Time>(minimum);
        }

        Result refused(int status, const Text& code, const Text& message) {
            Result r{status, message};
            r.details = {{"code", code}};

            return r;
        }

    } // namespace

    Result Scheduler::action(Changes& s, const Text& name, const Json& body, const Text& login) const {
        Result r = refused(400, "invalid_input", "Invalid owner action.");
        const Text guard = "expected_canceled_event_id";
        const bool guarded = body.contains(guard);
        auto accept = [&](const Decision& d, const Attempt& a, bool exact) {
            const bool rebuild = name == "rebuild";
            const auto& denial = rebuild ? d.rebuild : d.retry;
            Id id{};
            if ((guarded || d.expected) && (!exact || !d.expected || !guarded || !denial.empty() || body.at(guard) != d.expected)) {
                r = refused(409, "canceled_intent_changed", "Review the canceled intent before repeating.");
            } else if (!denial.empty()) {
                r = refused(400, denial, "Action is unavailable for this target.");
            } else if (rebuild && d.terminal && !exact) {
                r = refused(400, "invalid_input", "Select the exact rejected build.");
            } else {
                const auto at = std::time(nullptr);
                if (!s.find<AttemptAction>({a.id, Action::Retry})) {
                    s.put(AttemptAction{a.id, Action::Retry, at, login});
                }
                WaveEvent event{.at = at,
                                .kind = WaveKind::Retry,
                                .started_by = login,
                                .repeated_attempt_id = a.id,
                                .requested_action = rebuild ? RequestedAction::Rebuild : RequestedAction::Retry};
                id = recordEvent(s, event);
                r = {};
            }

            return id;
        };
        const bool restoring = !s.base.pendingRestores().empty();
        auto pause = [&](bool paused, const Text& by, std::optional<Id> restore = {}) {
            if (paused != s.paused()) {
                s.put(DispatchChange{s.next<DispatchChange>(), std::time(nullptr), by, paused, restore});
            }
        };
        if (!body.is_object() || (guarded && !integer(body.at(guard)))) {
            r.text = "Invalid command or intent identity.";
        } else if (guarded && name != "retry" && name != "rebuild") {
            r = refused(409, "canceled_intent_changed", "This command cannot repeat a canceled intent.");
        } else if (name == "wave-dispatch" && !login.empty() && integer(body.at("wave")) &&
                   body.size() == 2 + body.count("expected_sequence") &&
                   (!body.contains("expected_sequence") || integer(body.at("expected_sequence"), 0))) {
            const Id id = body.at("wave");
            const auto desired = parseEnum<WaveDispatch>(str(body, "dispatch"));
            const auto* previous = s.waves.change(id);
            auto dispatch = previous ? previous->dispatch : WaveDispatch::Active;
            Id sequence = previous ? previous->sequence : 0;
            if (!s.find<WaveEvent>(id)) {
                r = refused(404, "not_found", "Wave not found.");
            } else {
                if (dispatch == desired) {
                    r = {200, "Wave is already " + Text(label(dispatch)) + "."};
                } else if (dispatch == WaveDispatch::Canceled || !s.base.rows<WaveEvent>().at(id).work.running(previous)) {
                    r = refused(409, "wave_closed", "Wave is closed.");
                } else if (body.contains("expected_sequence") && body.at("expected_sequence") != sequence) {
                    r = refused(409, "stale_sequence", "Wave changed. Review the current policy.");
                } else {
                    dispatch = desired;
                    s.put(WaveChange{id, ++sequence, std::time(nullptr), login, desired, s.next<Attempt>()});
                    s.actor = {id, {}};
                    for (Id pid : s.base.writers) {
                        auto pub = s.get<Publication>(pid);
                        if (desired != WaveDispatch::Active && pub.pending_event_id == id && pub.status == PublicationStatus::Retry) {
                            for (const auto* out : s.base.rows<Publication>().at(pid).retirements) {
                                if (const auto* m = s.find<Mark>(out->id); m && m->publication_id == pid) {
                                    s.erase<Mark>(out->id);
                                }
                            }
                            if (desired == WaveDispatch::Canceled) {
                                pub.status = PublicationStatus::Failed;
                                pub.pending_event_id.reset();
                                s.put(pub);
                            }
                        }
                    }
                    const auto& event = s.get<WaveEvent>(id);
                    if (event.restore_document_id && desired == WaveDispatch::Canceled) {
                        auto restore = *s.base.rows<Document>().at(*event.restore_document_id).restore;
                        if (restore.status == RestoreStatus::Waiting) {
                            restore.status = RestoreStatus::Canceled;
                            s.put(restore);
                        }
                    }
                    r = {200, desired == WaveDispatch::Active ? "Wave continued." : "Wave " + Text(label(desired)) + "."};
                }
                r.details["dispatch"] = label(dispatch);
                r.details["sequence"] = sequence;
            }
        } else if (name == "dispatch-paused" && body.at("paused") == false && restoring) {
            r = refused(400, "restore_pending", "Restore is pending.");
        } else if (name == "dispatch-paused" && body.at("paused").is_boolean() && (body.at("paused") == true || !restoring) &&
                   (body.at("paused") == s.paused() || !login.empty())) {
            pause(body.at("paused"), login);
            r = {};
        } else if ((name == "automatic-rebuild" || name == "downstream-rebuilds") && !login.empty() && body.at("enabled").is_boolean()) {
            const bool all = name == "downstream-rebuilds";
            const bool enabled = body.at("enabled");
            const Id provider = s.lookup<Repository>(str(body, "provider"));
            const Id consumer = all ? 0 : s.lookup<Repository>(str(body, "repo"));
            const auto pairs = directDependencies(s);

            if (provider && (all || pairs.contains({consumer, provider}))) {
                if (all) {
                    auto repo = s.get<Repository>(provider);
                    repo.propagation_paused = !enabled;
                    s.put(repo);
                } else if (enabled) {
                    s.erase<DisabledRebuild>({consumer, provider});
                } else {
                    s.put(DisabledRebuild{consumer, provider});
                }

                WaveEvent event{.at = std::time(nullptr), .kind = WaveKind::AutomaticRebuildEnabled, .started_by = login};
                for (const auto& pair : pairs) {
                    if (enabled && pair.second == provider && reenabled(s, pair)) {
                        for (const auto* n : s.base.rows<Repository>().at(pair.first).nodes) {
                            if (refreshable(s, *n)) {
                                evaluate(s, *n, s.pass(), true, *event.at, &event);
                            }
                        }
                    }
                }
                if (!s.delta<Repository>().empty() || !s.delta<DisabledRebuild>().empty()) {
                    s.put(RebuildSettingChange{s.next<RebuildSettingChange>(),
                                               provider,
                                               all ? std::nullopt : std::optional{consumer},
                                               enabled,
                                               login,
                                               *event.at,
                                               event.id ? std::optional{event.id} : std::nullopt});
                }
                r = {};
            }
        } else if (name == "restore") {
            const auto& target = str(body, "target");
            const auto point = std::ranges::find(s.base.retained, target, &Point::name);
            const auto decision = restoreDecision(s.base, point == s.base.retained.end() ? 0 : (*point)->id);
            if (!decision.denial.empty()) {
                r = refused(409, decision.denial, decision.writer ? "rotation in progress" : "ineligible rollback point");
            } else {
                auto doc = makeDocument(s, Kind::Restore, "r", {{"target", target}, {"commit", (*point)->target_commit}});
                WaveEvent event{.at = std::time(nullptr),
                                .kind = WaveKind::Restore,
                                .started_by = login.empty() ? std::nullopt : std::optional<Text>(login),
                                .restore_document_id = doc};
                s.actor.event = recordEvent(s, event);
                const auto restore = s.next<Restore>();
                s.put(Restore{restore, doc, (*point)->id, RestoreStatus::Waiting, {}});
                pause(true, "restore", restore);
                r = {};
            }
        } else if (name == "retry" && !login.empty() && body.contains("publication") && !body.contains("item")) {
            const auto* doc = s.base.document(str(body, "publication"));
            const auto* publication = doc ? doc->publication : nullptr;
            if (!publication || doc->attempts.empty()) {
                r = refused(404, "not_found", "Publication not found.");
            } else if (const auto event = accept(writerDecision(s, *publication), *doc->attempts.back(), true)) {
                s.actor = {event, {}};
                auto pub = s.get<Publication>(publication->id);
                if (retryEligible(s, *publication)) {
                    mark(s, pub.id, publication->retirements);
                    pub.status = PublicationStatus::Retry;
                    pub.pending_event_id = event;
                } else {
                    releaseEntries(s, *publication);
                    pub.status = PublicationStatus::Ineligible;
                }
                s.put(pub);
                r.details = {{"plan_disposition", label(pub.status)}};
            }
        } else if (name == "acknowledge" && !login.empty()) {
            const bool bulk = body.contains("items");
            const auto pairs = bulk ? body.at("items") : Json::array({body});
            const bool valid = pairs.is_array() && std::ranges::all_of(pairs, [](const Json& pair) {
                                   return pair.is_object() && pair.contains("item") && pair.at("item").is_string() &&
                                          pair.contains("state_change") && integer(pair.at("state_change"));
                               });
            if (valid) {
                Json skipped = Json::array();
                const auto at = std::time(nullptr);
                for (const auto& pair : pairs) {
                    const Id record = pair.at("state_change");
                    const auto id = namedItem(s, str(pair, "item"));
                    const auto d = id ? itemDecision(s, *s.base.byId.at(id)) : Decision{};
                    if (d.head == record && (d.acknowledged || d.acknowledge.empty())) {
                        if (!s.find<StateAcknowledgement>(record)) {
                            s.put(StateAcknowledgement{record, at, login});
                        }
                    } else {
                        skipped.push_back(pair);
                        if (!bulk) {
                            r = d.head == record ? refused(400, d.acknowledge, "This failure needs no attention.")
                                                 : refused(409, "state_changed", "failure is no longer current");
                        }
                    }
                }
                if (bulk || skipped.empty()) {
                    r = {};
                }
                if (bulk) {
                    const auto count = pairs.size() - skipped.size();
                    r.text = std::to_string(count) + " acknowledged, " + std::to_string(skipped.size()) + " skipped (state changed)";
                    r.details = {{"acknowledged", count}, {"skipped", std::move(skipped)}};
                }
            }
        } else if ((name == "retry" || name == "rebuild") && !login.empty() && body.contains("item") && !body.contains("publication")) {
            const bool exact = body.contains("request") && body.contains("attempt");
            const auto id = namedItem(s, str(body, "item"));
            if ((body.contains("request") != body.contains("attempt")) ||
                (exact && (!body.at("request").is_string() || !integer(body.at("attempt"))))) {
                r.text = "Supply both operation and attempt.";
            } else if (!id) {
                r = refused(404, "not_found", "Item not found.");
            } else {
                auto i = s.get<Item>(id);
                const auto* a = i.attempt_id ? &s.base.rows<Attempt>().at(*i.attempt_id) : nullptr;
                if (exact && (!a || a->number != body.at("attempt") || body.at("request") != a->document->operation)) {
                    r = refused(409, "stale_attempt", "attempt is no longer current");
                } else if (!a) {
                    r = guarded ? refused(409, "canceled_intent_changed", "No current attempt.")
                                : refused(400, name == "retry" ? "not_retryable" : "not_rebuildable", "No current attempt.");
                } else if (auto event = accept(itemDecision(s, *s.base.byId.at(id)), *a, exact)) {
                    i.pending_event_id = event;
                    reset(s, i, s.pass() + 1);
                    s.put(i);
                }
            }
        }

        return r;
    }
    Json itemHistory(const State& state, const Text& name, bool owner) {
        Json result;
        if (auto id = namedItem(Changes(state), name)) {
            result = {{"attempts", Json::array()}, {"entries", Json::array()}};
            const auto* node = state.byId.at(id);
            Changes current(state);
            const auto& tag = release(current, node->item);
            result.update({{"state", label(node->item.state)},
                           {"check_number", tag.check_number},
                           {"verification_only", tag.verification_only},
                           {"source_commit", tag.source_commit}});
            bool retryable = false;
            if (owner) {
                const auto decision = itemDecision(current, *node);
                retryable = decision.retry.empty();
                decision.project(result, true);
                if (decision.head) {
                    result["state_change"] = decision.head;
                }
                auto& dependencies = result["dependencies"] = Json::array();
                for (const auto* dependency : node->dependencies) {
                    dependencies.push_back(key(current, dependency->item));
                }
                auto& dependents = result["dependents"] = Json::array();
                for (const auto* dependent : node->dependents) {
                    if (dependent->blocker == id) {
                        dependents.push_back(key(current, dependent->item));
                    }
                }
                const auto last = state.lastBuildDuration.find({node->package.id, node->item.target_id});
                if (last != state.lastBuildDuration.end()) {
                    result["previous_seconds"] = last->second.second;
                }
            }
            for (const auto* request : node->requests) {
                const auto& row = *request;
                const auto input = Json::parse(row.document->body);
                for (const auto* attempt : row.document->attempts) {
                    const auto& a = *attempt;
                    auto timings = namedTimings(state, a.id);
                    for (const auto& [field, v] : std::initializer_list<std::pair<Text, std::optional<Time>>>{
                             {"claimed_at", a.claimed_at}, {"completed_at", a.completed_at}}) {
                        if (v) {
                            timings[field] = *v;
                        }
                    }
                    result["attempts"].push_back({{"attempt", a.number},
                                                  {"revision", input.at("revision")},
                                                  {"run", wire(a.run_id)},
                                                  {"run_state", label(a.run_state)},
                                                  {"outcome", a.outcome ? label(*a.outcome) : ""},
                                                  {"reason", a.reason},
                                                  {"acknowledged", state.rows<AttemptAction>().contains({a.id, Action::Acknowledge})},
                                                  {"timings", timings},
                                                  {"bindings", input.at("closure")}});
                    if (owner) {
                        auto& entry = result["attempts"].back();
                        entry["actions"] = retryable && node->item.attempt_id == a.id ? Json::array({"retry"}) : Json::array();
                        entry["timings"]["dispatched_at"] = a.dispatched_at;
                        entry["request"] = row.document->operation;
                        entry["identity"] = row.identity;
                        entry["commit"] = input.at("commit");
                        entry["ci_commit"] = input.at("ci_commit");
                    }
                }
                if (const auto* out = row.output) {
                    result["entries"].push_back(
                        {{"revision", row.revision}, {"identity", row.identity}, {"effective", int(out->effective)}});
                    if (owner) {
                        result["entries"].back()["published_at"] = out->published_at;
                    }
                }
            }
        }
        return result;
    }
    namespace {
        Json slotView(const Changes& s, const Stored<Attempt>& a) {
            const auto& d = *a.document;
            Json slot{{"kind", d.kind == Kind::Publish ? "publication" : label(d.kind)},
                      {"item", d.operation},
                      {"revision", nullptr},
                      {"attempt", a.number},
                      {"run", wire(a.run_id)},
                      {"since", a.claimed_at.value_or(a.dispatched_at)},
                      {"stage", reserved(a) ? (a.claimed_at ? "running" : "queued_on_github") : "awaiting_report"}};
            if (d.kind == Kind::Build) {
                const auto& i = s.get<Item>(d.request->item_id);
                slot["item"] = key(s, i);
                slot["revision"] = i.selected_revision;
                const auto last = s.base.lastBuildDuration.find({d.request->node->package.id, i.target_id});
                if (last != s.base.lastBuildDuration.end()) {
                    slot["previous_seconds"] = last->second.second;
                }
            }
            if (d.kind == Kind::Publish) {
                slot["publication"] = d.publication->id;
                auto& plan = slot["plan"] = Json::array();
                for (const auto* build : d.publication->plan) {
                    plan.push_back(key(s, build->document->request->node->item));
                }
                slot["item_count"] = plan.size();
                slot["reconciled"] = d.publication->status == PublicationStatus::Published;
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
                    {"publication", wire(s.get<Point>(r.point_id).publication_id)},
                    {"target", s.get<Point>(r.point_id).name}};
        }
        Json rollbackPoints(const State& state) {
            Json points = Json::array();
            for (const Point* point : state.retained) {
                points.push_back(point->name);
            }
            return points;
        }

    } // namespace
    Json repositoryPage(const State& state, const Text& name) {
        Changes s(state);
        Json rows = Json::array();
        if (auto id = s.lookup<Repository>(name)) {
            for (const auto* node : state.rows<Repository>().at(id).nodes) {
                rows.push_back(itemView(s, node));
            }
        }
        return rows;
    }
    Json ownerView(const State& state, const Changes* changes, Json& previous) {
        Json delta = Json::object();
        std::set<Id> candidates;
        Changes committed(state);
        if (!changes) {
            previous = {{"actions", Json::object()}, {"failures", Json::object()}};
            std::ranges::copy(state.byId | std::views::keys, std::inserter(candidates, candidates.end()));
        } else {
            if (!changes->delta<WaveChange>().empty() || !changes->delta<Target>().empty() || !changes->delta<Repository>().empty()) {
                std::ranges::copy(state.byId | std::views::keys, std::inserter(candidates, candidates.end()));
            }
            for (const auto& pair : changes->delta<PendingParent>() | std::views::keys) {
                candidates.insert(pair.first);
            }
            for (auto record : changes->delta<StateAcknowledgement>() | std::views::keys) {
                candidates.insert(state.get<ItemStateChange>(record).item_id);
            }
            for (const auto& edit : changes->delta<ItemStateChange>() | std::views::values) {
                candidates.insert(edit.row->item_id);
            }
            for (auto id : changes->delta<Output>() | std::views::keys) {
                state.versions(*state.rows<Output>().at(id).request->node, [&](const Node& peer) {
                    if (failure(peer.item)) {
                        candidates.insert(peer.item.id);
                    }
                    return true;
                });
            }
        }
        if (!changes || !changes->delta<Repository>().empty() || !changes->delta<Release>().empty()) {
            delta["dependencies"] = previous["dependencies"] = directDependencies(committed);
        }
        for (Id id : candidates) {
            const Text key = std::to_string(id);
            const auto* node = state.byId.at(id);
            const auto view = itemView(committed, node, false);
            const auto project = [&](const char* name, const Json& value, const Json& empty) {
                auto& rows = previous.at(name);
                if (rows.value(key, empty) != value) {
                    delta[name][key] = value;
                    if (value == empty) {
                        rows.erase(key);
                    } else {
                        rows[key] = value;
                    }
                }
            };
            project("actions", view.at("actions"), Json::array());
            Json issue;
            if (view.at("stage") == "paused" || view.at("stage") == "canceled") {
                issue = {{"stage", view.at("stage")}, {"attention", view.at("attention")}};
            } else if (failure(node->item)) {
                issue = {{"attention", view.at("attention")}, {"superseded_by", view.value("superseded_by", Text())}};
            }
            project("failures", issue, nullptr);
        }
        return delta;
    }
    Json view(const State& state, const Options& options, Time now) {
        Changes s(state);
        Json items = Json::array(), ready = Json::array(), slots = Json::array(), pubs = Json::array(), waiting, restores = Json::object();
        Json reservations{{"slots", options.slots}, {"publication", 0}, {"running", 0}, {"queued", 0}};
        bool built = false;
        for (const auto& n : state.nodes) {
            auto row = itemView(s, n.get(), true, false);
            if (n->item.disposition == Disposition::Queued && !n->waiting && itemPolicy(s, n->item) == WaveDispatch::Active) {
                ready.push_back(row.at("id"));
            }
            built |=
                n->item.state == ItemState::Built && !release(s, n->item).check_number && itemPolicy(s, n->item) == WaveDispatch::Active;
            items.push_back(std::move(row));
        }
        for (auto id : state.open) {
            const auto& a = state.rows<Attempt>().at(id);
            if (reserved(a)) {
                auto bucket = a.document->kind != Kind::Build ? "publication" : a.claimed_at ? "running" : "queued";
                reservations[bucket] = reservations.at(bucket).get<Id>() + 1;
                slots.push_back(slotView(s, a));
            } else if (a.document->kind != Kind::Build) {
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
                {"publication_next", built && !s.base.writerOccupied(s.writerRun)}};
    }
} // namespace coreci
