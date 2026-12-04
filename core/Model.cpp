#include "Model.h"

namespace coreci {
    Declaration::Declaration(const std::optional<Json>& data)
        : releases(data ? data->at("releases").get_ref<const Text&>() : "") {
        if (data) {
            package = data->at("package");
            targets = data->at("targets").get<std::vector<Text>>();
            const auto& build = data->at("build");
            deb = build.contains("deb");
            rpm = build.contains("rpm");
            openwrt = build.contains("openwrt");
            openwrtRegister = build.value("openwrt_register", "");
            for (const auto& dep : data->at("depends_on")) {
                requirements.push_back({dep.at("package"), VersionRange(dep.at("version").get_ref<const Text&>())});
            }
        }
    }
    std::string_view Pick::reason() const {
        constexpr std::string_view text[] = {"",
                                             "",
                                             "target missing",
                                             "release outside declaration range",
                                             "no deb hook declared",
                                             "no rpm hook declared",
                                             "no ipk hook declared",
                                             "no apk hook declared",
                                             "prerequisite failed",
                                             "dependency lacks openwrt_register",
                                             "range unsatisfiable or target missing",
                                             "closure conflict"};
        return text[static_cast<unsigned>(cause)];
    }
    Node::Node(const Item& i, const Package& p, Version v)
        : item(i)
        , package(p)
        , version(std::move(v)) {
    }
    void Node::configure(const Declaration* decl, const Target& target) {
        declaration = decl;
        support = {};
        const auto family = target.environment ? target.environment->at("family").get<std::string_view>() : std::string_view{};
        openwrt = family == "apk" || family == "ipk";
        if (!decl || decl->package.empty() || !target.environment) {
            support = {Disposition::Blocked, Cause::Missing};
        } else if (!decl->releases.contains(version)) {
            support = {Disposition::Unsupported, Cause::OutsideRange};
        } else if (std::ranges::find(decl->targets, target.name) == decl->targets.end()) {
            support = {Disposition::Blocked, Cause::Missing};
        } else if (!(family == "rpm"   ? decl->rpm
                     : family == "deb" ? decl->deb
                                       : openwrt && decl->openwrt && !decl->openwrtRegister.empty())) {
            support = {Disposition::Unsupported,
                       family == "rpm"   ? Cause::NoRpm
                       : family == "deb" ? Cause::NoDeb
                       : family == "ipk" ? Cause::NoIpk
                                         : Cause::NoApk};
        }
    }
    void State::Planning::reserve(std::size_t count) {
        if (bound.capacity() < count) {
            const auto capacity = std::max(count, 2 * bound.capacity());
            bound.reserve(capacity);
            ready.reserve(capacity);
            built.reserve(capacity);
        }
    }
    namespace {
        void configure(State& s, Node& n) {
            auto decl = s.declarations.find(n.package.repository_id);
            n.configure(decl == s.declarations.end() ? nullptr : &decl->second, s.get<Target>(n.item.target_id));
        }
        void index(State& s, const Item& r, bool add) {
            if (add) {
                s.lastEligible = std::max(s.lastEligible, r.eligible);
                auto [it, inserted] = s.byId.try_emplace(r.id);
                if (inserted) {
                    const auto& release = s.get<Release>(r.release_id);
                    const auto& package = s.get<Package>(release.package_id);
                    s.itemsByName.emplace(package.name + "/" + release.version + "/" + s.get<Target>(r.target_id).name, r.id);
                    auto node = std::make_unique<Node>(r, package, Version::parse(release.version).value());
                    configure(s, *node);
                    it->second = node.get();
                    s.object<Target>(r.target_id).nodes.push_back(node.get());
                    s.object<Repository>(package.repository_id).nodes.push_back(node.get());
                    s.nodes.push_back(std::move(node));
                    s.plan.reserve(s.nodes.size());
                }
                it->second->current = r.attempt_id ? &s.object<Attempt>(*r.attempt_id) : nullptr;
            }
        }
        void index(State& s, const Document& r, bool add) {
            if (add) {
                s.documents.emplace(r.operation, &s.object<Document>(r.id));
            }
        }
        void index(State& s, const Attempt& a, bool add) {
            if (add) {
                auto& doc = s.object<Document>(a.document_id);
                auto& attempt = s.object<Attempt>(a.id);
                attempt.document = &doc;
                if (doc.attempts.size() < a.number) {
                    doc.attempts.resize(a.number);
                }
                doc.attempts.at(a.number - 1) = &attempt;
                if (reserved(a) || !a.settled) {
                    s.open.insert(a.id);
                }
            } else {
                s.open.erase(a.id);
            }
            if (reserved(a)) {
                s.account(a, s.get<Document>(a.document_id).kind, add);
            }
        }
        void index(State& s, const Publication& r, bool add) {
            if (add) {
                auto& doc = s.object<Document>(r.document_id);
                doc.publication = &s.object<Publication>(r.id);
                if (r.status == PublicationStatus::Published && doc.attempts.back()->id > s.lastWriter) {
                    s.lastWriter = doc.attempts.back()->id;
                    s.predecessor = s.get<Document>(r.document_id).operation;
                }
                if (r.status == PublicationStatus::Active || r.status == PublicationStatus::Retry) {
                    s.writers.insert(r.id);
                }
            } else {
                s.writers.erase(r.id);
            }
            if (add) {
                s.object<Publication>(r.id).rotates = r.rotate_point ? &s.get<Point>(*r.rotate_point) : nullptr;
            }
        }
        void index(State& s, const Restore& r, bool add) {
            if (add) {
                auto& doc = s.object<Document>(r.document_id);
                doc.restore = &r;
                if (r.status == RestoreStatus::Restored && doc.attempts.back()->id > s.lastWriter) {
                    const auto& point = s.get<Point>(r.point_id);
                    s.lastWriter = doc.attempts.back()->id;
                    s.predecessor = point.publication_id ? std::optional{point.name} : std::nullopt;
                }
                if (r.status == RestoreStatus::Active || r.status == RestoreStatus::Waiting) {
                    s.intents.insert(r.id);
                }
            } else {
                s.intents.erase(r.id);
            }
        }
        void index(State& s, const Request& r, bool add) {
            if (add) {
                auto& doc = s.object<Document>(r.document_id);
                auto& request = s.object<Request>(r.document_id);
                doc.request = &request;
                request.document = &doc;
                request.node = s.byId.at(r.item_id);
                request.node->requests.push_back(&request);
            }
        }
        void newest(State& s, Node& node, Id unmark = 0) {
            auto at = std::ranges::find_if(node.outputs, [&](const auto& out) {
                return out.second->id == unmark || !s.rows<Mark>().contains(out.second->id);
            });
            node.newest = at == node.outputs.end() ? nullptr : at->second;
        }
        void index(State& s, const Mark& mark, bool add) {
            const auto& req = s.get<Request>(s.get<Output>(mark.output_id).request_id);
            newest(s, *s.byId.at(req.item_id), add ? 0 : mark.output_id);
        }
        void index(State& s, const Output& o, bool add) {
            const auto& req = s.get<Request>(o.request_id);
            auto& node = *s.byId.at(req.item_id);
            if (add) {
                auto& request = s.object<Request>(o.request_id);
                auto& output = s.object<Output>(o.id);
                request.output = &output;
                output.request = &request;
            }
            if (o.effective) {
                s.indexOutput(node, o, req.revision, add);
                if (add) {
                    node.outputs.emplace(req.revision, &s.object<Output>(o.id));
                    s.effective.insert(o.id);
                } else {
                    node.outputs.erase(req.revision);
                    s.effective.erase(o.id);
                }
                newest(s, node);
            }
        }
        void index(State& s, const Binding& b, bool add) {
            if (add) {
                auto& closure = s.object<Request>(b.request_id).bound;
                closure.resize(std::max(closure.size(), size_t(b.position) + 1));
                const auto& out = s.object<Output>(b.output_id);
                closure[b.position] = {&out, out.request->node};
            }
        }
        void index(State& s, const Timing& r, bool add) {
            if (add) {
                s.object<Attempt>(r.attempt_id).timings.push_back(&r);
            }
        }
        void index(State& s, const Artifact& r, bool add) {
            if (add) {
                auto& artifact = s.object<Artifact>(r.id);
                s.object<Attempt>(r.attempt_id).artifacts.push_back(&artifact);
                compileTerms(artifact);
            }
        }
        void index(State& s, const Inventory& r, bool add) {
            if (add) {
                auto& bin = s.object<Inventory>(r.id);
                const auto& split = s.object<Artifact>(r.split_id);
                bin.split = &split;
                s.object<Output>(r.output_id).inventory.push_back(&bin);
                if (s.get<Output>(r.output_id).effective) {
                    s.indexRuntime(bin, true);
                }
                s.native.emplace(std::make_tuple(split.name, split.version, split.arch, split.sha256), r.id);
            }
        }
        void index(State& s, const PlanItem& r, bool add) {
            if (add) {
                auto& items = s.object<Publication>(r.publication_id).plan;
                items.resize(std::max(items.size(), std::size_t(r.position) + 1));
                items[r.position] = &s.object<Attempt>(r.attempt_id);
            }
        }
        void index(State& s, const Retirement& r, bool add) {
            if (add) {
                s.object<Publication>(r.publication_id).retirements.push_back(&s.object<Output>(r.output_id));
            }
        }
        void index(State& s, const Point& r, bool add) {
            if (add) {
                s.points.emplace(r.name, r.id);
                if (r.publication_id) {
                    if (const auto* ref = s.object<Publication>(*r.publication_id).rotates) {
                        s.retained.erase(ref->id);
                    }
                    s.retained.insert(r.id);
                }
            }
        }
        template <class R>
        void index(State&, const R&, bool) {
        }
        template <class R>
        void applyRows(State& s, Edits<R>& edits) {
            auto& rows = std::get<Rows<R>>(s.tables);
            for (auto& [key, change] : edits) {
                auto old = rows.find(key);
                if (old == rows.end() && change.row) {
                    catalogInsert(s.catalog, *change.row);
                }
                if (old != rows.end()) {
                    if constexpr (std::is_same_v<R, Publication>) {
                        if (old->second.status == PublicationStatus::Failed) {
                            s.failedRetirements.erase(s.failedRetirements.find(old->second.retirements));
                        }
                    }
                    index(s, static_cast<const R&>(old->second), false);
                }
                if (change.row) {
                    auto& object = rows.try_emplace(key).first->second;
                    static_cast<R&>(object) = std::move(*change.row);
                    index(s, static_cast<const R&>(object), true);
                    if constexpr (std::is_same_v<R, Publication>) {
                        if (object.status == PublicationStatus::Failed) {
                            s.failedRetirements.insert(object.retirements);
                        }
                    }
                } else {
                    rows.erase(old);
                }
            }
        }
    } // namespace
    void Reservations::account(const Attempt& a, Kind kind, bool add) {
        if (kind != Kind::Build) {
            if (add && writerRun && writerRun != a.id) {
                throw std::logic_error("overlapping writer attempts");
            }
            writerRun = add ? a.id : 0;
        }
        if (add) {
            ++slots;
        } else {
            --slots;
        }
    }
    void State::link(Pair ids, bool add) {
        auto* c = byId.at(ids.first);
        auto* p = byId.at(ids.second);
        if (add) {
            c->dependencies.push_back(p);
            p->dependents.push_back(c);
        } else {
            std::erase(c->dependencies, p);
            std::erase(p->dependents, c);
        }
    }
    void State::declare(Id repository, Declaration value) {
        if (auto old = declarations.find(repository); old != declarations.end()) {
            for (const auto& requirement : old->second.requirements) {
                auto& consumers = consumerRepositories.at(requirement.package);
                consumers.erase(repository);
                if (consumers.empty()) {
                    consumerRepositories.erase(requirement.package);
                }
            }
        }
        for (const auto& requirement : value.requirements) {
            consumerRepositories[requirement.package].insert(repository);
        }
        declarations.insert_or_assign(repository, std::move(value));
    }
    void State::index() {
        for (const auto& [id, r] : rows<Repository>()) {
            declare(id, Declaration(r.declaration));
        }
        std::apply(
            [&](const auto&... tables) {
                auto load = [&](const auto& rows) {
                    for (const auto& [key, row] : rows) {
                        const auto& data = static_cast<const typename std::decay_t<decltype(row)>::Row&>(row);
                        catalogInsert(catalog, data);
                        coreci::index(*this, data, true);
                    }
                };
                (load(tables), ...);
            },
            tables);
        for (const auto& [id, pub] : rows<Publication>()) {
            if (pub.status == PublicationStatus::Failed) {
                failedRetirements.insert(pub.retirements);
            }
        }
        for (const auto& n : nodes) {
            checkRetry(*n);
        }
    }
    const Stored<Attempt>* State::attempt(const Text& kind, const Text& op, Id serial) const {
        const Stored<Attempt>* result = nullptr;
        if (auto d = documents.find(op); d != documents.end() && label(d->second->kind) == kind) {
            const auto& attempts = d->second->attempts;
            if (serial && serial <= attempts.size()) {
                result = attempts[serial - 1];
            }
        }
        return result;
    }
    void Changes::apply(State& state) {
        for (auto& [id, decl] : declarations) {
            state.declare(id, std::move(decl));
        }
        std::apply(
            [&](auto&... rows) {
                (applyRows(state, rows), ...);
            },
            edits);
        auto configureNodes = [&](const auto& changes, const auto& rows) {
            for (const auto& [id, edit] : changes) {
                for (auto* node : rows.at(id).nodes) {
                    configure(state, *node);
                    if (!delta<Item>().contains(node->item.id)) {
                        state.checkRetry(*node);
                    }
                }
            }
        };
        configureNodes(delta<Repository>(), state.rows<Repository>());
        configureNodes(delta<Target>(), state.rows<Target>());
        for (const auto& [id, edit] : delta<Item>()) {
            state.checkRetry(*state.byId.at(id));
        }
        for (auto [ids, add] : links) {
            state.link(ids, add);
        }
        for (auto [id, value] : waits) {
            auto& n = *state.byId.at(id);
            std::tie(n.waiting, n.blocker) = value;
        }
        state.recovered = recovered;
    }
    void Changes::graph() {
        auto connect = [&](const Item& consumer, Id producer) {
            links[{consumer.id, producer}] = true;
            if (consumer.disposition == Disposition::Blocked) {
                auto item = consumer;
                item.disposition = Disposition::None;
                item.reason.clear();
                item.eligible = pass() + 1;
                put(item);
            }
        };
        auto dependencies = [&](const Item& consumer, const Declaration& decl) {
            std::set<Id> desired;
            for (const auto& requirement : decl.requirements) {
                group<Release>(lookup<Package>(requirement.package), [&](const Release& release) {
                    const auto id = lookup<Item>({release.id, consumer.target_id});
                    if (id && requirement.range.contains(Version::parse(release.version).value())) {
                        desired.insert(id);
                    }
                });
            }
            if (auto node = base.byId.find(consumer.id); node != base.byId.end()) {
                for (const auto* dep : node->second->dependencies) {
                    if (!desired.erase(dep->item.id)) {
                        links[{consumer.id, dep->item.id}] = false;
                    }
                }
            }
            for (auto producer : desired) {
                connect(consumer, producer);
            }
        };
        for (const auto& [id, decl] : declarations) {
            if (auto repo = base.rows<Repository>().find(id); repo != base.rows<Repository>().end()) {
                for (const auto* node : repo->second.nodes) {
                    dependencies(item(*node), decl);
                }
            }
        }
        for (const auto& [key, id] : std::get<Unique<Item>>(catalog)) {
            const auto& enrolled = get<Item>(id);
            const auto& release = get<Release>(enrolled.release_id);
            const auto& package = get<Package>(release.package_id);
            dependencies(enrolled, declaration(package.repository_id));
            if (auto users = base.consumerRepositories.find(package.name); users != base.consumerRepositories.end()) {
                const auto version = Version::parse(release.version).value();
                for (auto repo : users->second) {
                    if (!declarations.contains(repo) && std::ranges::any_of(declaration(repo).requirements, [&](const auto& dep) {
                            return dep.package == package.name && dep.range.contains(version);
                        })) {
                        for (const auto* node : base.rows<Repository>().at(repo).nodes) {
                            if (node->item.target_id == enrolled.target_id) {
                                connect(item(*node), id);
                            }
                        }
                    }
                }
            }
        }
        cycles();
        graphChanged = false;
    }
    void Changes::cycles() {
        struct Visit {
            std::vector<Id> deps;
            std::size_t index{}, low{}, next{};
            bool stacked{};
        };
        std::unordered_map<Id, Visit> visits;
        for (const auto& node : base.nodes) {
            visits.try_emplace(node->item.id);
        }
        for (const auto& [key, id] : std::get<Unique<Item>>(catalog)) {
            visits.try_emplace(id);
        }
        for (const auto& n : base.nodes) {
            for (const auto* dep : n->dependencies) {
                if (!links.contains({n->item.id, dep->item.id})) {
                    visits.at(n->item.id).deps.push_back(dep->item.id);
                }
            }
        }
        for (auto [ids, add] : links) {
            if (add) {
                visits.at(ids.first).deps.push_back(ids.second);
            }
        }
        std::vector<Id> path, stack;
        std::size_t serial = 0;
        auto enter = [&](Id id) {
            auto& v = visits.at(id);
            v.index = v.low = ++serial;
            v.stacked = true;
            path.push_back(id);
            stack.push_back(id);
        };
        for (auto& [root, first] : visits) {
            if (!first.index) {
                enter(root);
            }
            while (!path.empty()) {
                const auto id = path.back();
                auto& v = visits.at(id);
                if (v.next < v.deps.size()) {
                    const auto child = v.deps[v.next++];
                    auto& to = visits.at(child);
                    if (!to.index) {
                        enter(child);
                    } else if (to.stacked) {
                        v.low = std::min(v.low, to.index);
                    }
                } else {
                    if (v.low == v.index) {
                        const bool cycle = stack.back() != id || std::ranges::find(v.deps, id) != v.deps.end();
                        Id member;
                        do {
                            member = stack.back();
                            stack.pop_back();
                            visits.at(member).stacked = false;
                            const auto& item = get<Item>(member);
                            if (cycle || item.reason == "cycle") {
                                auto update = item;
                                update.disposition = cycle ? Disposition::Blocked : Disposition::None;
                                update.reason = cycle ? "cycle" : "";
                                put(update);
                            }
                        } while (member != id);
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
} // namespace coreci
