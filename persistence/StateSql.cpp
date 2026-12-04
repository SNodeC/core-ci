#include "StateSql.h"

namespace coreci::persistence {
    const std::vector<Table>& tables() {
        static const std::vector<Table> model{{"coreci_schema", {"version"}},
                                              {"repositories", {"id"}},
                                              {"packages", {"id"}},
                                              {"targets", {"id"}},
                                              {"releases", {"id"}},
                                              {"passes", {"id"}},
                                              {"documents", {"id"}},
                                              {"attempts", {"id"}},
                                              {"items", {"id"}},
                                              {"requests", {"document_id"}},
                                              {"publications", {"id"}},
                                              {"rollback_points", {"id"}},
                                              {"restores", {"id"}},
                                              {"outputs", {"id"}},
                                              {"edges", {"consumer_id", "producer_id"}},
                                              {"frozen_bindings", {"request_id", "output_id"}},
                                              {"inventory", {"id"}},
                                              {"retention_marks", {"output_id"}},
                                              {"rollback_members", {"point_id", "output_id"}}};
        return model;
    }

    std::string sqlText(const std::string& bytes) {
        static constexpr char digits[] = "0123456789ABCDEF";
        std::string result = "_utf8mb4 X'";
        for (const unsigned char byte : bytes) {
            result += digits[byte >> 4];
            result += digits[byte & 15];
        }
        result += "'";
        return result;
    }

    namespace {
        std::string value(const Json& field) {
            std::string result;
            if (field.is_string()) {
                result = sqlText(field.get_ref<const std::string&>());
            } else if (field.is_number_integer() || field.is_boolean() || field.is_null()) {
                result = field.dump();
            } else {
                throw std::invalid_argument("invalid relational column value");
            }
            return result;
        }

        std::string predicate(const Table& table, const Json& row) {
            std::string result;
            for (const auto& field : table.key) {
                if (!result.empty()) {
                    result += " AND ";
                }
                result += "`" + field + "`=" + value(row.at(field));
            }
            return result;
        }
    } // namespace

    void Table::read(Json& rows, const std::string& data) const {
        auto row = Json::parse(data);
        Json identity = Json::array();
        for (const auto& column : key) {
            identity.push_back(row.at(column));
        }
        const auto token = key.size() == 1 ? identity.front().dump() : identity.dump();
        if (!rows.emplace(token, std::move(row)).second) {
            throw std::runtime_error("duplicate " + name + " key");
        }
    }

    std::vector<std::string> stateSql(const Json& before, const Json& after) {
        std::vector<std::string> writes, removals;
        for (const auto& table : tables()) {
            const auto& prior = before.at(table.name);
            const auto& next = after.at(table.name);
            for (const auto& [id, row] : next.items()) {
                const auto old = prior.find(id);
                const bool insert = old == prior.end();
                if (insert || *old != row) {
                    std::string assignments;
                    for (const auto& [column, field] : row.items()) {
                        if (insert || old->at(column) != field) {
                            if (!assignments.empty()) {
                                assignments += ",";
                            }
                            assignments += "`" + column + "`=" + value(field);
                        }
                    }
                    writes.push_back((insert ? "INSERT INTO " : "UPDATE ") + table.name + " SET " + assignments +
                                     (insert ? "" : " WHERE " + predicate(table, row)));
                }
            }
            for (const auto& [id, row] : prior.items()) {
                if (!next.contains(id)) {
                    removals.push_back("DELETE FROM " + table.name + " WHERE " + predicate(table, row));
                }
            }
        }
        writes.insert(writes.end(), removals.rbegin(), removals.rend());
        return writes;
    }
} // namespace coreci::persistence
