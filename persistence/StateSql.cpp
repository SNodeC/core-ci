#include "StateSql.h"

#include <charconv>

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
                    values = columns(installed.get<R>(key), edit.columns);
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
        template <class R>
        void snapshot(Json& result, const Rows<R>& rows) {
            describe<R>(result);
            for (const auto& [key, row] : rows) {
                result["rows"][R::table].push_back({primaryKey(key), columns<R>(row, UINT64_MAX)});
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
    Json rowSnapshot(const State& state) {
        Json result{{"rows", Json::object()}};
        std::apply(
            [&](const auto&... rows) {
                (snapshot(result, rows), ...);
            },
            state.tables);
        describe<Edge>(result);
        for (const auto& consumer : state.nodes) {
            for (const auto* producer : consumer->dependencies) {
                result["rows"][Edge::table].push_back({primaryKey(Pair{consumer->item.id, producer->item.id}), Json::object()});
            }
        }
        return result;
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
