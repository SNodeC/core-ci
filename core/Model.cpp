#include "Model.h"

#include "Version.h"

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
            }
            if (add && !s.byId.contains(r.id)) {
                const auto& release = s.get<Release>(r.release_id);
                s.itemsByName.emplace(
                    s.get<Package>(release.package_id).name + "/" + release.version + "/" + s.get<Target>(r.target_id).name, r.id);
                auto n = std::make_unique<Node>(r, s.get<Package>(release.package_id), Version::parse(release.version).value());
                configure(s, *n);
                s.byId.emplace(r.id, n.get());
                s.nodes.push_back(std::move(n));
                s.plan.reserve(s.nodes.size());
            }
            if (add && r.attempt_id) {
                s.byId.at(r.id)->frozen = &s.frozen[s.get<Attempt>(*r.attempt_id).document_id];
            }
        }
        void index(State& s, const Document& r, bool add) {
            if (add) {
                s.documents.emplace(r.operation, r.id);
            }
        }
        void index(State& s, const Attempt& a, bool add) {
            if (add) {
                s.attemptNumbers[{a.document_id, a.number}] = a.id;
                auto& latest = s.latest[a.document_id];
                latest = std::max(latest, a.id);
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
                s.publicationByDoc[r.document_id] = r.id;
                if (r.status == PublicationStatus::Published && s.latest.at(r.document_id) > s.lastWriter) {
                    s.lastWriter = s.latest.at(r.document_id);
                    s.predecessor = s.get<Document>(r.document_id).operation;
                }
                if (r.status == PublicationStatus::Active || r.status == PublicationStatus::Retry) {
                    s.writers.insert(r.id);
                }
            } else {
                s.writers.erase(r.id);
            }
            if (r.status == PublicationStatus::Failed) {
                const auto key = s.get<Document>(r.document_id).body.at("retirements").dump();
                if (add) {
                    s.failedRetirements.insert(key);
                } else {
                    s.failedRetirements.erase(s.failedRetirements.find(key));
                }
            }
        }
        void index(State& s, const Restore& r, bool add) {
            if (add) {
                s.restoreByDoc[r.document_id] = r.id;
                if (r.status == RestoreStatus::Restored && s.latest.at(r.document_id) > s.lastWriter) {
                    const auto& point = s.get<Point>(r.point_id);
                    s.lastWriter = s.latest.at(r.document_id);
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
                s.byId.at(r.item_id)->requests.push_back(r.document_id);
                const auto doc = s.rows<Document>().find(r.document_id);
                s.frozen[r.document_id].registered =
                    doc != s.rows<Document>().end() && !doc->second.body.value("openwrt_register", "").empty();
            }
        }
        void newest(State& s, Node& node, Id unmark = 0) {
            auto at = std::ranges::find_if(node.outputs, [&](const auto& out) {
                return out.second == unmark || !s.rows<Mark>().contains(out.second);
            });
            node.newest = at == node.outputs.end() ? nullptr : &s.get<Output>(at->second);
        }
        void index(State& s, const Mark& mark, bool add) {
            const auto& req = s.get<Request>(s.get<Output>(mark.output_id).request_id);
            newest(s, *s.byId.at(req.item_id), add ? 0 : mark.output_id);
        }
        void index(State& s, const Output& o, bool add) {
            const auto& req = s.get<Request>(o.request_id);
            auto& available = s.byId.at(req.item_id)->outputs;
            if (add) {
                s.outputByRequest[o.request_id] = o.id;
            }
            if (o.effective) {
                s.indexOutput(o, add);
                if (add) {
                    available.emplace(req.revision, o.id);
                    s.effective.insert(o.id);
                } else {
                    available.erase(req.revision);
                    s.effective.erase(o.id);
                }
                newest(s, *s.byId.at(req.item_id));
            }
        }
        void index(State& s, const Binding& b, bool add) {
            if (add) {
                auto& closure = s.frozen.at(b.request_id).bound;
                closure.resize(std::max(closure.size(), size_t(b.position) + 1));
                const auto& out = s.get<Output>(b.output_id);
                closure[b.position] = {&out, s.byId.at(s.get<Request>(out.request_id).item_id)};
            }
        }
        void index(State& s, const Inventory& r, bool add) {
            if (add) {
                s.inventories[r.output_id].push_back(r.id);
                if (s.get<Output>(r.output_id).effective) {
                    s.indexRuntime(r, true);
                }
                s.native.emplace(std::make_tuple(r.name, r.version, r.arch, r.sha256), r.id);
            }
        }
        void index(State& s, const Point& r, bool add) {
            if (add) {
                s.points.emplace(r.name, r.id);
                if (r.publication_id) {
                    const auto& plan = s.get<Document>(s.get<Publication>(*r.publication_id).document_id).body;
                    if (const auto ref = plan.find("rotate"); ref != plan.end() && !ref->is_null()) {
                        s.retained.erase(s.points.at(ref->at("name")));
                    } else if (!plan.contains("rotate") && s.retained.size() >= 3) {
                        s.retained.erase(s.retained.begin());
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
                if (old != rows.end()) {
                    index(s, old->second, false);
                }
                if (change.row) {
                    if constexpr (std::is_same_v<R, Attempt>) {
                        if (old != rows.end() && !change.row->report) {
                            change.row->report = std::move(old->second.report);
                        }
                    }
                    auto it = rows.insert_or_assign(key, std::move(*change.row)).first;
                    index(s, it->second, true);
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
    void State::index() {
        for (const auto& [id, r] : rows<Repository>()) {
            declarations.try_emplace(id, r.declaration);
        }
        std::apply(
            [&](const auto&... tables) {
                auto load = [&](const auto& rows) {
                    for (const auto& [key, row] : rows) {
                        coreci::index(*this, row, true);
                    }
                };
                (load(tables), ...);
            },
            tables);
        for (const auto& n : nodes) {
            checkRetry(*n);
        }
    }
    const Attempt* State::attempt(const Text& kind, const Text& op, Id serial) const {
        const Attempt* result = nullptr;
        if (auto d = documents.find(op); d != documents.end() && label(get<Document>(d->second).kind) == kind) {
            if (auto a = attemptNumbers.find({d->second, serial}); a != attemptNumbers.end()) {
                result = &get<Attempt>(a->second);
            }
        }
        return result;
    }
    void Changes::apply(State& state) {
        const bool reconfigure = std::ranges::any_of(declarations,
                                                     [&](const auto& row) {
                                                         return state.declarations.contains(row.first);
                                                     }) ||
                                 std::ranges::any_of(delta<Target>(), [&](const auto& row) {
                                     return state.rows<Target>().contains(row.first);
                                 });
        for (auto& [id, decl] : declarations) {
            state.declarations.insert_or_assign(id, std::move(decl));
        }
        std::apply(
            [&](auto&... rows) {
                (applyRows(state, rows), ...);
            },
            edits);
        if (reconfigure) {
            for (const auto& node : state.nodes) {
                if (declarations.contains(node->package.repository_id) || delta<Target>().contains(node->item.target_id)) {
                    configure(state, *node);
                    if (!delta<Item>().contains(node->item.id)) {
                        state.checkRetry(*node);
                    }
                }
            }
        }
        for (const auto& [id, edit] : delta<Item>()) {
            state.checkRetry(*state.byId.at(id));
        }
        for (auto [ids, add] : links) {
            state.link(ids, add);
        }
        for (auto [id, value] : waits) {
            state.byId.at(id)->waiting = value;
        }
        state.recovered = recovered;
    }
    void Changes::graph() {
        std::map<std::pair<Id, Text>, std::vector<Id>> producers;
        each<Item>([&](const Item& i) {
            const auto& r = get<Release>(i.release_id);
            producers[{i.target_id, get<Package>(r.package_id).name}].push_back(i.id);
        });
        each<Item>([&](const Item& c) {
            std::set<Id> desired;
            const auto& repo = get<Repository>(get<Package>(get<Release>(c.release_id).package_id).repository_id);
            if (repo.declaration) {
                for (const auto& dep : declaration(repo.id).requirements) {
                    for (auto id : producers[{c.target_id, dep.package}]) {
                        if (dep.range.contains(Version::parse(get<Release>(get<Item>(id).release_id).version).value())) {
                            desired.insert(id);
                        }
                    }
                }
            }
            if (auto node = base.byId.find(c.id); node != base.byId.end()) {
                for (const auto* dep : node->second->dependencies) {
                    if (!desired.erase(dep->item.id)) {
                        links[{c.id, dep->item.id}] = false;
                    }
                }
            }
            for (auto id : desired) {
                links[{c.id, id}] = true;
            }
            if (!desired.empty() && c.disposition == Disposition::Blocked) {
                auto i = c;
                i.disposition = Disposition::None;
                i.reason.clear();
                i.eligible = pass() + 1;
                put(i);
            }
        });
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
        each<Item>([&](const Item& item) {
            visits.try_emplace(item.id);
        });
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
