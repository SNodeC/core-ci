#include "StateSql.h"

#include "Rows.h"
#include "core/Scheduler.h"

#include <algorithm>
#include <charconv>
#include <cstdint>
#include <iterator>
#include <map>
#include <memory>
#include <nlohmann/json.hpp>
#include <optional>
#include <set>
#include <stdexcept>
#include <string_view>
#include <system_error>
#include <tuple>
#include <type_traits>
#include <utility>

namespace coreci::persistence {
    namespace {
        template <class T>
        void decode(T& target, const char* text) {
            if (!text) {
                throw std::invalid_argument("null required column");
            }
            if constexpr (std::is_same_v<T, Text>) {
                target = text;
            } else if constexpr (std::is_same_v<T, Json>) {
                target = Json::parse(text);
            } else if constexpr (std::is_enum_v<T>) {
                target = parseEnum<T>(text);
            } else if constexpr (std::is_same_v<T, bool>) {
                const std::string_view value(text);
                if (value != "1" && value != "0") {
                    throw std::invalid_argument("invalid boolean");
                }
                target = value == "1";
            } else {
                std::string_view v(text);
                const auto [end, error] = std::from_chars(v.begin(), v.end(), target);
                if (error != std::errc{} || end != v.end()) {
                    throw std::invalid_argument("invalid integer");
                }
            }
        }
        template <class T>
        void decode(std::optional<T>& target, const char* text) {
            if (text) {
                decode(target.emplace(), text);
            }
        }
        template <class R>
        Table table(const Rows<R>&) {
            Text select;
            R::bind([&](unsigned, const char* name, auto) {
                select += Text(select.empty() ? "`" : ",`") + name + "`";
            });
            return {R::table, select, [](State& state, char** fields) {
                        R r;
                        R::bind([&](unsigned n, const char*, auto member) {
                            decode(r.*member, fields[n]);
                        });
                        auto key = r.key();
                        if (!std::get<Rows<R>>(state.tables).try_emplace(key, std::move(r)).second) {
                            throw std::runtime_error("duplicate row");
                        }
                    }};
        }
        Text value(std::string_view bytes) {
            return "_utf8mb4 X'" + hex(reinterpret_cast<const unsigned char*>(bytes.data()), bytes.size()) + "'";
        }
        Text value(const Text& bytes) {
            return value(std::string_view(bytes));
        }
        Text value(const Json& json) {
            return value(json.dump());
        }
        template <std::integral T>
        Text value(T n) {
            return std::to_string(n);
        }
        template <class E>
            requires std::is_enum_v<E>
        Text value(E e) {
            return value(label(e));
        }
        template <class T>
        Text value(const std::optional<T>& n) {
            return n ? value(*n) : "NULL";
        }
        template <class T>
        Json field(const T& value) {
            Json result;
            if constexpr (std::is_enum_v<T>) {
                result = label(value);
            } else if constexpr (std::is_integral_v<T> && sizeof(T) == 8) {
                // JavaScript can represent consecutive integers exactly only up to 2^53 - 1.
                constexpr auto limit = 9007199254740991LL;
                result = std::cmp_greater(value, limit) || std::cmp_less(value, -limit) ? Json(std::to_string(value)) : Json(value);
            } else {
                result = value;
            }
            return result;
        }
        template <class T>
        Json field(const std::optional<T>& value) {
            return value ? field(*value) : Json(nullptr);
        }
        template <class K>
        Json primaryKey(const K& key) {
            Json result;
            if constexpr (requires { std::tuple_size<K>::value; }) {
                result = std::apply(
                    [](const auto&... parts) {
                        return Json::array({field(parts)...});
                    },
                    key);
            } else {
                result = Json::array({field(key)});
            }
            return result;
        }
        template <class R>
        Json columns(const R& row, uint64_t mask) {
            Json values = Json::object();
            R::bind([&](unsigned n, std::string_view name, auto member) {
                if (n >= R::keySize && (mask & (uint64_t{1} << n)) && !(std::is_same_v<Document, R> && name == "body")) {
                    values[name] = field(row.*member);
                }
            });
            return values;
        }
        template <class R>
        void project(Json& tables, const Edits<R>& edits, const State& installed) {
            for (const auto& [key, edit] : edits) {
                Json values;
                if (edit.row) {
                    constexpr bool full = std::is_same_v<R, Publication> || std::is_same_v<R, PlanItem>;
                    values = columns(installed.get<R>(key), full ? UINT64_MAX : edit.columns);
                }
                // A key column is dirty on insertion, including for tables containing only keys.
                if (!edit.row || !values.empty() || (edit.columns & 1)) {
                    tables[R::table].push_back({primaryKey(key), std::move(values)});
                }
            }
        }
        template <class R>
        void describe(Json& result) {
            R::bind([&](unsigned n, const char* name, auto) {
                if (n < R::keySize) {
                    result["keys"][R::table].push_back(name);
                }
            });
        }
        struct Projection {
            const State& state;
            const Waves& waves;
            Id wave{}, attempt{}, publication{}, item{};
            std::set<Id> currentAttempts, documents, requests, points;
            std::map<Id, Id> writerHeads;
            Projection(const State& state, const Waves& waves, Id wave, Id attempt = 0, Id publication = 0, Id item = 0)
                : state(state)
                , waves(waves)
                , wave(wave)
                , attempt(attempt)
                , publication(publication)
                , item(item) {
                for (const auto& node : state.nodes) {
                    if (node->item.attempt_id) {
                        currentAttempts.insert(*node->item.attempt_id);
                    }
                }
                currentAttempts.insert(state.open.begin(), state.open.end());
                if (state.lastWriter) {
                    currentAttempts.insert(state.lastWriter->id);
                    documents.insert(state.lastWriter->document_id);
                }
                for (const auto& [id, p] : state.rows<Publication>()) {
                    if (p.status == PublicationStatus::Active || p.status == PublicationStatus::Retry ||
                        p.status == PublicationStatus::Failed) {
                        documents.insert(p.document_id);
                    }
                }
                for (const auto& [id, row] : state.rows<WriterStateChange>()) {
                    writerHeads[row.document_id] = id;
                }
                for (Id doc : documents) {
                    if (const auto* publication = state.rows<Document>().at(doc).publication) {
                        for (const auto* a : publication->plan) {
                            currentAttempts.insert(a->id);
                        }
                    }
                }
                for (Id id : currentAttempts) {
                    requests.insert(state.get<Attempt>(id).document_id);
                }
                for (const auto& [id, output] : state.rows<Output>()) {
                    requests.insert(output.request_id);
                }
                requests.insert(documents.begin(), documents.end());
                for (const auto* point : state.retained) {
                    points.insert(point->id);
                }
            }
            bool selected(const std::set<Id>& roots) const {
                bool result = !attempt && !publication && !item && (wave ? roots.contains(wave) : std::ranges::any_of(roots, [&](Id id) {
                    return waves.events.at(id).running;
                }));
                return result;
            }
            std::set<Id> writerRoots(Id doc, bool first) const {
                const auto& attempts = state.rows<Document>().at(doc).attempts;
                std::set<Id> result;
                if (!attempts.empty()) {
                    result = waves.attempts.at((first ? attempts.front() : attempts.back())->id);
                } else if (const auto* event = state.rows<Document>().at(doc).restoreEvent) {
                    result.insert(event->id);
                }
                return result;
            }
            bool publicationDocument(Id doc) const {
                const auto& d = state.rows<Document>().at(doc);
                bool result = publication && ((d.publication && d.publication->id == publication) ||
                                              (d.restore && state.get<Point>(d.restore->point_id).publication_id == publication));
                return result;
            }
            template <class R>
            bool includes(const Key<R>& key, const Stored<R>& row) const {
                bool current = !wave && !attempt && !publication && !item;
                bool include = false;
                std::set<Id> roots;
                if constexpr (std::is_same_v<R, PendingParent>) {
                    include = current;
                } else if constexpr (std::is_same_v<R, AttemptParent>) {
                    roots = waves.attempts.at(row.attempt_id);
                    include = (current && currentAttempts.contains(row.attempt_id)) || row.attempt_id == attempt ||
                              (item && state.rows<Attempt>().at(row.attempt_id).document->request &&
                               state.rows<Attempt>().at(row.attempt_id).document->request->item_id == item) ||
                              publicationDocument(state.get<Attempt>(row.attempt_id).document_id);
                } else if constexpr (std::is_same_v<R, StateParent>) {
                    include = includes<ItemStateChange>(row.state_change_id, state.rows<ItemStateChange>().at(row.state_change_id));
                } else if constexpr (std::is_same_v<R, SelectionParent>) {
                    include = includes<Selection>(row.selection_id, state.rows<Selection>().at(row.selection_id));
                } else if constexpr (std::is_same_v<R, PassEvent>) {
                    include = includes<Pass>(row.pass_id, state.rows<Pass>().at(row.pass_id));
                } else if constexpr (std::is_same_v<R, Attempt> || std::is_same_v<R, Timing> || std::is_same_v<R, Artifact> ||
                                     std::is_same_v<R, AttemptAction>) {
                    const Id aid = [&] {
                        Id result{};
                        if constexpr (std::is_same_v<R, Attempt>) {
                            result = row.id;
                        } else {
                            result = row.attempt_id;
                        }
                        return result;
                    }();
                    const auto& a = state.rows<Attempt>().at(aid);
                    roots = waves.attempts.at(aid);
                    include = (current && currentAttempts.contains(aid) && !std::is_same_v<R, Artifact>) ||
                              (aid == attempt || (item && a.document->request && a.document->request->item_id == item)) ||
                              publicationDocument(a.document_id);
                    if constexpr (std::is_same_v<R, AttemptAction>) {
                        roots.clear();
                        if (row.action == Action::Retry) {
                            if (a.firstRepeat) {
                                roots.insert(a.firstRepeat);
                            }
                        } else {
                            include |= current;
                        }
                    }
                } else if constexpr (std::is_same_v<R, Document> || std::is_same_v<R, Request> || std::is_same_v<R, Binding>) {
                    const Id doc = [&] {
                        Id result{};
                        if constexpr (std::is_same_v<R, Document>) {
                            result = row.id;
                        } else if constexpr (std::is_same_v<R, Request>) {
                            result = row.document_id;
                        } else {
                            result = row.request_id;
                        }
                        return result;
                    }();
                    roots = writerRoots(doc, true);
                    include =
                        current && (std::is_same_v<R, Binding> ? std::ranges::any_of(currentAttempts,
                                                                                     [&](Id id) {
                                                                                         return state.get<Attempt>(id).document_id == doc;
                                                                                     })
                                                               : requests.contains(doc));
                    include |= attempt && state.get<Attempt>(attempt).document_id == doc;
                    include |= item && state.rows<Document>().at(doc).request && state.rows<Document>().at(doc).request->item_id == item;
                    include |= publicationDocument(doc);
                } else if constexpr (std::is_same_v<R, ItemStateChange> || std::is_same_v<R, Selection>) {
                    if constexpr (std::is_same_v<R, ItemStateChange>) {
                        roots = waves.itemStates.at(row.id);
                        include = current && state.byId.at(row.item_id)->history.back() == &row;
                    } else {
                        roots = waves.cause(Origins{row.event_id, Changes(state).parents<SelectionParent>(row.id)}, row.item_id);
                        include = current && state.byId.at(row.item_id)->selections.at(row.prerequisite) == &row;
                    }
                    include |= item && item == row.item_id && roots.empty();
                    include |= attempt && state.rows<Attempt>().at(attempt).document->request &&
                               state.rows<Attempt>().at(attempt).document->request->item_id == row.item_id && roots.empty();
                } else if constexpr (std::is_same_v<R, Inventory> || std::is_same_v<R, Output> || std::is_same_v<R, AvailabilityChange>) {
                    const Id output = [&] {
                        Id result{};
                        if constexpr (std::is_same_v<R, Output>) {
                            result = row.id;
                        } else {
                            result = row.output_id;
                        }
                        return result;
                    }();
                    const auto& out = state.rows<Output>().at(output);
                    roots = waves.outputCause(output);
                    if constexpr (std::is_same_v<R, Output>) {
                        include = current;
                    }
                    if constexpr (std::is_same_v<R, AvailabilityChange>) {
                        if (row.attempt_id) {
                            roots = row.available && state.rows<Attempt>().at(*row.attempt_id).document->publication
                                        ? waves.slot(*row.attempt_id, out.artifact_attempt_id)
                                        : waves.attempts.at(*row.attempt_id);
                        }
                        include = current && out.availability.back() == &row;
                    }
                    include |= (attempt && out.artifact_attempt_id == attempt) || (item && out.request->item_id == item);
                } else if constexpr (std::is_same_v<R, WaveEvent> || std::is_same_v<R, WaveChange> || std::is_same_v<R, WaveTarget> ||
                                     std::is_same_v<R, WaveRegistration>) {
                    roots.insert([&] {
                        Id result{};
                        if constexpr (std::is_same_v<R, WaveEvent>) {
                            result = row.id;
                        } else {
                            result = row.event_id;
                        }
                        return result;
                    }());
                } else if constexpr (std::is_same_v<R, Publication> || std::is_same_v<R, PlanItem> || std::is_same_v<R, Retirement> ||
                                     std::is_same_v<R, Point> || std::is_same_v<R, Member>) {
                    const Id pid = [&] {
                        Id result{};
                        if constexpr (std::is_same_v<R, Publication>) {
                            result = row.id;
                        } else if constexpr (std::is_same_v<R, Point>) {
                            result = row.publication_id.value_or(0);
                        } else if constexpr (std::is_same_v<R, Member>) {
                            result = state.get<Point>(row.point_id).publication_id.value_or(0);
                        } else {
                            result = row.publication_id;
                        }
                        return result;
                    }();
                    if (pid) {
                        const auto& pub = state.get<Publication>(pid);
                        roots = writerRoots(pub.document_id,
                                            std::is_same_v<R, Publication> || std::is_same_v<R, PlanItem> || std::is_same_v<R, Retirement>);
                        if (pub.status == PublicationStatus::Published) {
                            const auto final = writerRoots(pub.document_id, false);
                            roots.insert(final.begin(), final.end());
                        }
                    }
                    if constexpr (std::is_same_v<R, Point>) {
                        include = current && points.contains(row.id);
                    } else if constexpr (std::is_same_v<R, Member>) {
                        include = current && points.contains(row.point_id);
                    } else {
                        include = current;
                    }
                    include |= publication && publication == pid;
                } else if constexpr (std::is_same_v<R, WriterStateChange>) {
                    roots = waves.cause(Origins{row.event_id, row.attempt_id ? std::set<Id>{*row.attempt_id} : std::set<Id>{}});
                    const auto& doc = state.rows<Document>().at(row.document_id);
                    include = current && documents.contains(row.document_id) && writerHeads.at(row.document_id) == key;
                    include |= publicationDocument(row.document_id);
                    include |= attempt && state.get<Attempt>(attempt).document_id == doc.id && roots.empty();
                } else if constexpr (std::is_same_v<R, StateAcknowledgement>) {
                    include = current;
                } else if constexpr (std::is_same_v<R, Pass>) {
                    const auto& events = state.rows<PassEvent>();
                    for (auto it = events.lower_bound({row.id, 0}); it != events.end() && it->first.first == row.id; ++it) {
                        roots.insert(it->second.event_id);
                    }
                    if (const auto found = waves.passes.find(row.id); found != waves.passes.end()) {
                        roots.insert(found->second.begin(), found->second.end());
                    }
                    include = (current && row.id == state.pass()) || ((attempt || item) && roots.empty());
                } else if constexpr (std::is_same_v<R, RebuildSettingChange>) {
                    include = current;
                    if (row.event_id) {
                        roots.insert(*row.event_id);
                    }
                } else if constexpr (std::is_same_v<R, DispatchChange>) {
                    include = current && row.id == state.rows<DispatchChange>().rbegin()->first;
                } else if constexpr (std::is_same_v<R, Restore>) {
                    include = current && (row.status == RestoreStatus::Waiting || row.status == RestoreStatus::Active);
                    roots = writerRoots(row.document_id, false);
                    include |= publication && state.get<Point>(row.point_id).publication_id == publication;
                } else {
                    include = current;
                }
                return include || selected(roots);
            }
        };
        template <class R>
        void snapshot(Json& result, const Rows<R>& rows, const Projection& projection) {
            describe<R>(result);
            for (const auto& [key, row] : rows) {
                if (projection.includes<R>(key, row)) {
                    auto fields = columns<R>(row, UINT64_MAX);
                    if (projection.wave) {
                        if constexpr (std::is_same_v<R, Publication> || std::is_same_v<R, PlanItem>) {
                            const Id pid = [&] {
                                Id result{};
                                if constexpr (std::is_same_v<R, Publication>) {
                                    result = row.id;
                                } else {
                                    result = row.publication_id;
                                }
                                return result;
                            }();
                            const auto& pub = projection.state.get<Publication>(pid);
                            const bool final = pub.status == PublicationStatus::Published &&
                                               projection.writerRoots(pub.document_id, false).contains(projection.wave);
                            if constexpr (std::is_same_v<R, Publication>) {
                                fields.erase("pending_event_id");
                                if (!final) {
                                    for (const auto* name : {"status", "reason", "settled_at", "resulting_commit"}) {
                                        fields.erase(name);
                                    }
                                }
                            } else if (!final) {
                                for (const auto* name : {"result", "reason", "failure"}) {
                                    fields.erase(name);
                                }
                            }
                        }
                        if constexpr (std::is_same_v<R, Output>) {
                            fields.erase("effective");
                            fields.erase("published_at");
                        }
                    }
                    result["rows"][R::table].push_back({primaryKey(key), std::move(fields)});
                }
            }
        }
        template <class R>
        void append(const Edits<R>& edits, const Changes& c, std::vector<Text>& writes, std::vector<Text>& deletes) {
            for (const auto& [key, edit] : edits) {
                const auto& base = c.base.rows<R>();
                const bool insert = !base.contains(key);
                const auto& r = edit.row ? *edit.row : base.at(key);
                Text set, where;
                R::bind([&](unsigned n, const char* name, auto member) {
                    if (edit.columns & (std::uint64_t{1} << n)) {
                        set += Text(set.empty() ? "`" : ",`") + name + "`=" + value(r.*member);
                    }
                    if (n < R::keySize && !insert) {
                        where += Text(where.empty() ? " WHERE `" : " AND `") + name + "`=" + value(r.*member);
                    }
                });
                if (edit.row) {
                    writes.push_back((insert ? "INSERT INTO " : "UPDATE ") + Text(R::table) + " SET " + set + where);
                } else {
                    deletes.push_back("DELETE FROM " + Text(R::table) + where);
                }
            }
        }
    } // namespace
    const std::vector<Table>& tables() {
        static const auto schema = std::apply(
            [](const auto&... rows) {
                return std::vector<Table>{table(rows)..., {"edges", edgeProjection, [](State& state, char** fields) {
                                                               Pair ids;
                                                               decode(ids.first, fields[0]);
                                                               decode(ids.second, fields[1]);
                                                               state.link(ids, true);
                                                           }}};
            },
            Relations<Rows>{});
        return schema;
    }
    namespace {
        Json rows(const State& state, const Waves& waves, Id wave, Id attempt = 0, Id publication = 0, Id item = 0) {
            Json result{{"rows", Json::object()}};
            const Projection projection(state, waves, wave, attempt, publication, item);
            std::apply(
                [&](const auto&... tables) {
                    (snapshot(result, tables, projection), ...);
                },
                state.tables);
            describe<Edge>(result);
            if (!wave && !attempt && !publication && !item) {
                for (const auto& consumer : state.nodes) {
                    for (const auto* producer : consumer->dependencies) {
                        result["rows"][Edge::table].push_back({primaryKey(Pair{consumer->item.id, producer->item.id}), Json::object()});
                    }
                }
                result.update(waves.directory(state));
            }
            return result;
        }
    } // namespace
    Json rowSnapshot(const State& state, const Waves& waves, Id wave) {
        return rows(state, waves, wave);
    }
    Json tryRows(const State& state, Id attempt) {
        const Waves waves(state);
        return rows(state, waves, 0, attempt);
    }
    Json dispatchRows(const State& state) {
        Json result{{"rows", Json::object()}};
        describe<DispatchChange>(result);
        for (const auto& [id, row] : state.rows<DispatchChange>()) {
            result["rows"][DispatchChange::table].push_back({primaryKey(id), columns(row, UINT64_MAX)});
        }
        return result;
    }
    Json buildRows(const State& state, Id item) {
        const Waves waves(state);
        return rows(state, waves, 0, 0, 0, item);
    }
    Json publicationRows(const State& state, Id publication) {
        const Waves waves(state);
        return rows(state, waves, 0, 0, publication);
    }
    Json rowChanges(const Changes& changes) {
        Json tables = Json::object();
        std::apply(
            [&](const auto&... edits) {
                (project(tables, edits, changes.base), ...);
            },
            changes.edits);
        for (auto [key, added] : changes.links) {
            tables[Edge::table].push_back({primaryKey(key), added ? Json::object() : Json(nullptr)});
        }
        return tables;
    }
    std::vector<Text> statements(const Changes& c) {
        std::vector<Text> writes, deletes;
        std::apply(
            [&](const auto&... rows) {
                (append(rows, c, writes, deletes), ...);
            },
            c.edits);
        for (auto [ids, add] : c.links) {
            const auto consumer = std::to_string(ids.first), producer = std::to_string(ids.second);
            writes.push_back(add ? "INSERT INTO edges (" + Text(edgeProjection) + ") VALUES (" + consumer + "," + producer + ")"
                                 : "DELETE FROM edges WHERE consumer_id=" + consumer + " AND producer_id=" + producer);
        }
        writes.insert(writes.end(), std::make_move_iterator(deletes.rbegin()), std::make_move_iterator(deletes.rend()));
        return writes;
    }
} // namespace coreci::persistence
