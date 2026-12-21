#include "Model.h"

#include "Rows.h"
#include "Scheduler.h"
#include "Version.h"

#include <algorithm>
#include <charconv>
#include <cstddef>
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
#include <system_error>
#include <tuple>
#include <type_traits>
#include <unordered_map>
#include <utility>
#include <vector>

namespace coreci {
    Declaration::Declaration(const std::optional<Json>& data)
        : releases(data ? data->at("releases").get_ref<const Text&>() : "") {
        if (data) {
            package = data->at("package");
            ciCommit = data->value("ci_commit", Text{});
            ciTree = data->value("tree", Text{});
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
                                             "closure conflict",
                                             "no producer in range",
                                             "target missing"};
        return text[static_cast<unsigned>(cause)];
    }
    Text Pick::code() const {
        constexpr const char* codes[] = {"",
                                         "waiting_for_prerequisite",
                                         "target_missing",
                                         "outside_declaration_range",
                                         "no_deb_hook",
                                         "no_rpm_hook",
                                         "no_ipk_hook",
                                         "no_apk_hook",
                                         "prerequisite_failed",
                                         "missing_openwrt_register",
                                         "range_or_target_unavailable",
                                         "closure_conflict",
                                         "no_producer_in_range",
                                         "target_or_registration_missing"};

        return codes[static_cast<unsigned>(cause)];
    }

    Node::Node(const Item& i, const Package& p, const Version& v, const Declaration& decl)
        : item(i)
        , package(p)
        , version(v)
        , declaration(decl) {
    }
    void Node::configure(const Target& target, bool registered) {
        support = {};
        const auto family = target.environment ? target.environment->at("family").get<std::string_view>() : std::string_view{};
        openwrt = family == "apk" || family == "ipk";
        if (!registered || declaration.package.empty() || !target.environment) {
            support = {Disposition::Blocked, Cause::MissingRegistration};
        } else if (!declaration.releases.contains(version)) {
            support = {Disposition::Unsupported, Cause::OutsideRange};
        } else if (std::ranges::find(declaration.targets, target.name) == declaration.targets.end()) {
            support = {Disposition::Blocked, Cause::Missing};
        } else if (!(family == "rpm"   ? declaration.rpm
                     : family == "deb" ? declaration.deb
                                       : openwrt && declaration.openwrt && !declaration.openwrtRegister.empty())) {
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
        void attach(State& s, const WaveEvent& event) {
            if (event.repeated_attempt_id) {
                auto& attempt = s.object<Attempt>(*event.repeated_attempt_id);
                if (!attempt.firstRepeat || event.id < attempt.firstRepeat) {
                    attempt.firstRepeat = event.id;
                }
                auto& prior = attempt.repeat;
                if (!prior || prior->id < event.id) {
                    prior = &event;
                }
            }
            if (event.restore_document_id) {
                s.object<Document>(*event.restore_document_id).restoreEvent = &s.get<WaveEvent>(event.id);
            }
        }
        void attach(State& s, const Release& r) {
            auto& parsed = s.object<Release>(r.id).parsed;
            parsed = Declaration(r.declaration);
            for (const auto& requirement : parsed.requirements) {
                s.consumerReleases[requirement.package].insert(r.id);
            }
        }
        void attach(State& s, const Item& r) {
            s.lastEligible = std::max(s.lastEligible, r.eligible);
            auto [it, inserted] = s.byId.try_emplace(r.id);
            if (inserted) {
                auto& release = s.object<Release>(r.release_id);
                ++release.builds;
                const auto& package = s.get<Package>(release.package_id);
                const auto version = std::get<Unique<Release>>(s.catalog).find(catalogKey<Release>(release));
                auto& repository = s.object<Repository>(package.repository_id);
                auto node = std::make_unique<Node>(r, package, version->first.second.first.value(), release.parsed);
                node->configure(s.get<Target>(r.target_id), repository.declaration.has_value());
                it->second = node.get();
                s.object<Target>(r.target_id).nodes.push_back(node.get());
                repository.nodes.push_back(node.get());
                s.nodes.push_back(std::move(node));
                s.plan.reserve(s.nodes.size());
            }
        }
        void index(State& s, const Attempt& a, bool add) {
            if (add) {
                if (a.final_pass) {
                    s.lastEligible = std::max(s.lastEligible, *a.final_pass);
                }
                auto& doc = s.object<Document>(a.document_id);
                auto& attempt = s.object<Attempt>(a.id);
                attempt.document = &doc;
                if (doc.kind == Kind::Build && a.settled && a.claimed_at && a.completed_at && a.outcome == Outcome::Built) {
                    const auto& item = s.get<Item>(s.get<Request>(doc.id).item_id);
                    auto& last = s.lastBuildDuration[{s.get<Release>(item.release_id).package_id, item.target_id}];
                    last = std::max(last, std::pair{*a.completed_at, std::max<Time>(0, *a.completed_at - *a.claimed_at)});
                }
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
        void index(State& s, const AttemptParent& edge, bool add) {
            auto& parents = s.object<Attempt>(edge.attempt_id).parents;
            auto& children = s.object<Attempt>(edge.parent_attempt_id).children;
            if (add) {
                parents.insert(edge.parent_attempt_id);
                children.insert(edge.attempt_id);
            } else {
                parents.erase(edge.parent_attempt_id);
                children.erase(edge.attempt_id);
            }
        }
        void index(State& s, const Publication& r, bool add) {
            auto& publication = s.object<Publication>(r.id);
            if (r.status == PublicationStatus::Failed && !publication.retirements.empty()) {
                const auto& key = publication.retirements;
                if (add) {
                    s.failedRetirements.insert(key);
                } else {
                    auto [first, last] = s.failedRetirements.equal_range(key);
                    s.failedRetirements.erase(std::find_if(first, last, [&](auto plan) {
                        return plan.data() == key.data();
                    }));
                }
            }
            if (add) {
                auto& doc = s.object<Document>(r.document_id);
                doc.publication = &publication;
                publication.rotates = r.rotate_point ? &s.get<Point>(*r.rotate_point) : nullptr;
                if (r.status == PublicationStatus::Published && (!s.lastWriter || doc.attempts.back()->id > s.lastWriter->id)) {
                    s.lastWriter = doc.attempts.back();
                }
                if (r.status == PublicationStatus::Active || r.status == PublicationStatus::Retry) {
                    s.writers.insert(r.id);
                }
            } else {
                s.writers.erase(r.id);
            }
        }
        void attach(State& s, const Restore& r) {
            auto& doc = s.object<Document>(r.document_id);
            doc.restore = &r;
            if (r.status == RestoreStatus::Restored && (!s.lastWriter || doc.attempts.back()->id > s.lastWriter->id)) {
                s.lastWriter = doc.attempts.back();
            }
        }
        void attach(State& s, const Request& r) {
            auto& doc = s.object<Document>(r.document_id);
            auto& request = s.object<Request>(r.document_id);
            doc.request = &request;
            request.document = &doc;
            request.node = s.byId.at(r.item_id);
            request.node->requests.push_back(&request);
        }
        void newest(State& s, Node& node, Id unmark = 0) {
            auto at = std::ranges::find_if(node.outputs, [&](const auto& out) {
                return out.second->id == unmark || !s.rows<Mark>().contains(out.second->id);
            });
            node.newest = at == node.outputs.end() ? nullptr : at->second;
        }
        void index(State& s, const Mark& mark, bool add) {
            const auto& output = s.rows<Output>().at(mark.output_id);
            newest(s, *output.request->node, add ? 0 : mark.output_id);
        }
        void index(State& s, const Output& o, bool add) {
            auto& output = s.object<Output>(o.id);
            if (add) {
                auto& request = s.object<Request>(o.request_id);
                request.output = &output;
                request.node->everPublished = true;
                output.request = &request;
            }
            if (o.effective) {
                auto& node = *output.request->node;
                s.indexOutput(node, o, output.request->revision, add);
                newest(s, node);
            }
        }
        void attach(State& s, const Binding& b) {
            auto& closure = s.object<Request>(b.request_id).bound;
            closure.resize(std::max(closure.size(), size_t(b.position) + 1));
            const auto& out = s.object<Output>(b.output_id);
            closure[b.position] = {&out, out.request->node};
        }
        void attach(State& s, const Artifact& r) {
            auto& artifact = s.object<Artifact>(r.id);
            s.object<Attempt>(r.attempt_id).artifacts.push_back(&artifact);
            compileTerms(artifact);
        }
        void attach(State& s, const Selection& row) {
            s.byId.at(row.item_id)->selections[row.prerequisite] = &row;
        }
        void attach(State& s, const ItemStateChange& change) {
            s.byId.at(change.item_id)->history.push_back(&change);
        }
        void attach(State& s, const AvailabilityChange& change) {
            s.object<Output>(change.output_id).availability.push_back(&change);
        }
        void attach(State& s, const Inventory& r) {
            auto& bin = s.object<Inventory>(r.id);
            const auto& split = s.object<Artifact>(r.split_id);
            bin.split = &split;
            s.object<Output>(r.output_id).inventory.push_back(&bin);
            if (s.get<Output>(r.output_id).effective) {
                s.indexRuntime(bin, true);
            }
            s.native.emplace(std::tie(split.name, split.version, split.arch, split.sha256), &bin);
        }
        void attach(State& s, const PlanItem& r) {
            s.object<Publication>(r.publication_id).itemsByAttempt[r.attempt_id] = &s.get<PlanItem>(r.key());
            s.object<Attempt>(r.attempt_id).entry = &r;
            auto& items = s.object<Publication>(r.publication_id).plan;
            items.resize(std::max(items.size(), std::size_t(r.position) + 1));
            items[r.position] = &s.object<Attempt>(r.attempt_id);
        }
        void attach(State& s, const Retirement& r) {
            s.object<Publication>(r.publication_id).retirements.push_back(&s.object<Output>(r.output_id));
        }
        void attach(State& s, const Point& r) {
            if (r.publication_id) {
                std::erase(s.retained, s.object<Publication>(*r.publication_id).rotates);
            }
            if (r.publication_id || r.name == "pre-x") {
                s.retained.push_back(&r);
            }
        }
        template <class R>
        void index(State& state, const R& row, bool add) {
            if constexpr (requires { attach(state, row); }) {
                if (add) {
                    attach(state, row);
                }
            }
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
                    index(s, static_cast<const R&>(old->second), false);
                }
                if (change.row) {
                    auto& object = rows.try_emplace(key).first->second;
                    static_cast<R&>(object) = std::move(*change.row);
                    index(s, static_cast<const R&>(object), true);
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
            if (pub.status == PublicationStatus::Failed && !pub.retirements.empty()) {
                failedRetirements.insert(pub.retirements);
            }
        }
        Changes initial(*this);
        initial.finality(0, true);
        initial.apply(*this);
        for (const auto& n : nodes) {
            checkRetry(*n);
        }
    }
    std::optional<Text> State::predecessor() const {
        std::optional<Text> head;
        if (lastWriter) {
            const auto& doc = *lastWriter->document;
            if (doc.publication) {
                head = doc.operation;
            } else if (const auto& point = get<Point>(doc.restore->point_id); point.publication_id) {
                head = point.name;
            }
        }
        return head;
    }
    const Stored<Document>* State::document(const Text& operation) const {
        const Stored<Document>* result{};
        const auto start = operation.find_last_of('.');
        if (start != Text::npos) {
            Id id{};
            const auto end = operation.data() + operation.size();
            const auto parsed = std::from_chars(operation.data() + start + 1, end, id);
            if (parsed.ec == std::errc{} && parsed.ptr == end) {
                const auto found = rows<Document>().find(id);
                if (found != rows<Document>().end() && found->second.operation == operation) {
                    result = &found->second;
                }
            }
        }
        return result;
    }
    const Stored<Attempt>* State::attempt(const Text& kind, const Text& op, Id serial) const {
        const Stored<Attempt>* result = nullptr;
        if (const auto* d = document(op); d && label(d->kind) == kind) {
            const auto& attempts = d->attempts;
            if (serial && serial <= attempts.size()) {
                result = attempts[serial - 1];
            }
        }
        return result;
    }
    Origins Changes::cause(Id id) const {
        const auto& item = get<Item>(id);
        Origins result;
        if (item.state == ItemState::Enrolled && item.pending_event_id) {
            result.event = item.pending_event_id;
        } else if (!actor.empty()) {
            result = actor;
            if (item.attempt_id && std::ranges::any_of(actor.parents, [&](Id aid) {
                    return get<Document>(get<Attempt>(aid).document_id).kind == Kind::Publish;
                })) {
                result = {};
                for (Id publisher : actor.parents) {
                    const auto origin = publicationOrigin(base, publisher, *item.attempt_id);
                    if (!base.rows<WaveChange>().empty() && waves.cause(origin) != waves.slot(publisher, *item.attempt_id)) {
                        result.parents.insert(publisher);
                    } else {
                        result.event = origin.event;
                        result.parents.insert(origin.parents.begin(), origin.parents.end());
                    }
                }
            }
        } else if (item.pending_event_id) {
            result.event = item.pending_event_id;
        } else if (const auto waiting = waits.find(id); waiting != waits.end() && waiting->second.second) {
            const auto& producer = get<Item>(waiting->second.second);
            if (producer.state == ItemState::Enrolled) {
                result = pending(producer.id);
            } else if (producer.attempt_id) {
                result.parents.insert(*producer.attempt_id);
            }
        } else {
            result = pending(id);
            if (result.empty() && item.attempt_id) {
                result.parents.insert(*item.attempt_id);
            }
        }
        return result;
    }
    void Changes::finish(Time at) {
        if (graphChanged) {
            graph();
        }
        Id sequence = std::max(next<ItemStateChange>(), next<WriterStateChange>());
        auto recordWriter = [&]<class R>() {
            for (const auto& [id, edit] : delta<R>()) {
                const auto old = base.rows<R>().find(id);
                const auto& row = *edit.row;
                if (old == base.rows<R>().end() || old->second.status != row.status || old->second.reason != row.reason) {
                    Origins origin = actor;
                    if constexpr (std::is_same_v<R, Publication>) {
                        if (row.pending_event_id) {
                            origin = {row.pending_event_id, {}};
                        }
                    }
                    if (origin.empty()) {
                        for (const auto& [aid, edit] : delta<Attempt>()) {
                            if (edit.row && edit.row->document_id == row.document_id) {
                                origin.parents = {aid};
                            }
                        }
                        const auto found = base.rows<Document>().find(row.document_id);
                        if (origin.empty() && found != base.rows<Document>().end() && !found->second.attempts.empty()) {
                            origin.parents.insert(found->second.attempts.back()->id);
                        }
                    }
                    put(WriterStateChange{sequence++,
                                          row.document_id,
                                          at,
                                          Text(label(row.status)),
                                          row.reason,
                                          origin.event,
                                          origin.parents.empty() ? std::nullopt : std::optional<Id>(*origin.parents.begin())});
                }
            }
        };
        recordWriter.template operator()<Publication>();
        recordWriter.template operator()<Restore>();
        std::map<Id, bool> touched;
        for (auto id : delta<Item>() | std::views::keys) {
            touched[id] = false;
        }
        for (auto id : subjects | std::views::keys) {
            touched[id] = false;
        }
        for (auto id : waits | std::views::keys) {
            touched[id] = false;
        }
        for (const auto& [id, edit] : delta<Item>()) {
            if (edit.row && edit.row->state != ItemState::Enrolled && base.byId.contains(id)) {
                for (const auto& [package, row] : base.byId.at(id)->selections) {
                    if (row->producer_id) {
                        selections[id][package] = {};
                    }
                }
            }
        }
        for (const auto& [id, choices] : selections) {
            const auto& prior = base.byId.at(id)->selections;
            for (auto [package, binding] : choices) {
                if (get<Item>(id).state != ItemState::Enrolled) {
                    binding = {};
                }
                const auto old = prior.find(package);
                const std::optional<Id> producer = binding.first ? std::optional{binding.first} : std::nullopt;
                const std::optional<Id> output = binding.second ? std::optional{binding.second} : std::nullopt;
                if ((old == prior.end() && get<Item>(id).state == ItemState::Enrolled) ||
                    (old != prior.end() && (old->second->producer_id != producer || old->second->output_id != output))) {
                    touched[id] = true;
                    const auto origin = cause(id);
                    const auto record = next<Selection>();
                    put(Selection{record, id, package, producer, output, at, origin.event});
                    parents<SelectionParent>(record, origin.parents);
                }
            }
        }
        for (const auto& [id, selectionChanged] : touched) {
            recordItemState(id, at, selectionChanged);
        }
        finality(at);
    }
    void Changes::recordItemState(Id id, Time at, bool selectionChanged) {
        const auto& item = get<Item>(id);
        auto node = base.byId.find(id);
        const Node* prior = node == base.byId.end() ? nullptr : node->second;
        auto [waiting, blocker] = waits.contains(id) ? waits.at(id) : std::pair{prior && prior->waiting, prior ? prior->blocker : Id{}};
        const ItemStateChange* last = prior && !prior->history.empty() ? prior->history.back() : nullptr;
        bool staged = false;
        for (const auto& [key, edit] : delta<ItemStateChange>()) {
            if (edit.row && edit.row->item_id == id && (!last || key > last->id)) {
                last = &*edit.row;
                staged = true;
            }
        }
        const auto disposition = waiting ? "waiting" : label(item.disposition);
        const auto dependency = blocker ? std::optional{blocker} : std::nullopt;
        const auto subject = subjects.contains(id)                 ? subjects.at(id)
                             : last && last->reason == item.reason ? last->blocking_subject
                                                                   : std::nullopt;
        std::optional<Text> code;
        if (classifications.contains(id)) {
            code = classifications.at(id);
        } else if (last && last->reason == item.reason && last->state == label(item.state) && last->disposition == disposition) {
            code = last->reason_code;
        }
        const auto origin = cause(id);
        const bool revisionChanged = prior && prior->item.selected_revision != item.selected_revision;
        if (!last || selectionChanged || revisionChanged || last->blocking_subject != subject || last->state != label(item.state) ||
            last->disposition != disposition || last->reason != item.reason || last->attempt_id != item.attempt_id ||
            last->blocker_id != dependency || (last->reason_code && code != last->reason_code) ||
            (!staged && (last->event_id != origin.event || parents<StateParent>(last->id) != origin.parents))) {
            put(ItemStateChange{std::max(next<ItemStateChange>(), next<WriterStateChange>()),
                                id,
                                at,
                                Text(label(item.state)),
                                Text(disposition),
                                item.reason,
                                item.attempt_id,
                                dependency,
                                subject,
                                origin.event,
                                code});
            parents<StateParent>(next<ItemStateChange>() - 1, origin.parents);
        }
    }
    bool State::writerOccupied(Id reservedRun) const {
        return reservedRun ||
               std::ranges::any_of(pendingRestores(),
                                   [](const Restore& r) {
                                       return r.status == RestoreStatus::Active;
                                   }) ||
               std::ranges::any_of(writers, [&](Id id) {
                   return get<Publication>(id).status == PublicationStatus::Active;
               });
    }
    void Changes::apply(State& state) {
        std::apply(
            [&](auto&... rows) {
                (applyRows(state, rows), ...);
            },
            edits);
        auto configureNodes = [&](const auto& changes, const auto& rows) {
            for (auto id : changes) {
                for (auto* node : rows.at(id).nodes) {
                    node->configure(state.get<Target>(node->item.target_id),
                                    state.get<Repository>(node->package.repository_id).declaration.has_value());
                    if (!delta<Item>().contains(node->item.id)) {
                        state.checkRetry(*node);
                    }
                }
            }
        };
        configureNodes(delta<WaveRegistration>() | std::views::keys | std::views::values, state.rows<Repository>());
        configureNodes(delta<Target>() | std::views::keys, state.rows<Target>());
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
        for (const auto& [id, total] : work) {
            state.object<WaveEvent>(id).work = total;
        }
        if (!delta<Pass>().empty()) {
            std::erase_if(state.finalScans, [&](Pair entry) {
                return entry.first <= state.pass() && state.get<Pass>(entry.first).scanned;
            });
        }
        state.finalScans.insert(state.finalScans.end(), scans.begin(), scans.end());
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
            for (const auto& requirement : decl.requirements) {
                group<Release>(lookup<Package>(requirement.package), [&](const Release& release) {
                    const auto id = lookup<Item>({release.id, consumer.target_id});
                    if (id && !release.check_number && requirement.range.contains(Version::parse(release.version).value())) {
                        connect(consumer, id);
                    }
                });
            }
        };
        for (const auto& [key, id] : std::get<Unique<Item>>(catalog)) {
            const auto& enrolled = get<Item>(id);
            const auto& release = get<Release>(enrolled.release_id);
            const auto& package = get<Package>(release.package_id);
            dependencies(enrolled, declaration(release.id));
            if (auto users = base.consumerReleases.find(package.name); !release.check_number && users != base.consumerReleases.end()) {
                const auto version = Version::parse(release.version).value();
                for (auto consumer : users->second) {
                    const auto itemId = lookup<Item>({consumer, enrolled.target_id});
                    if (itemId && std::ranges::any_of(declaration(consumer).requirements, [&](const auto& dep) {
                            return dep.package == package.name && dep.range.contains(version);
                        })) {
                        connect(get<Item>(itemId), id);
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
                        auto start = std::find(stack.rbegin(), stack.rend(), id).base() - 1;
                        std::vector<Id> members;
                        if (cycle) {
                            members.assign(start, stack.end());
                            std::ranges::sort(members);
                        }
                        Id member;
                        do {
                            member = stack.back();
                            stack.pop_back();
                            visits.at(member).stacked = false;
                            const auto& item = get<Item>(member);
                            if (item.state == ItemState::Enrolled && (cycle || item.reason == "cycle")) {
                                if (cycle) {
                                    classifications[member] = "dependency_cycle";
                                }
                                subjects[member] = cycle ? std::optional<Json>(members) : std::nullopt;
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
