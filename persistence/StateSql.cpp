#include "StateSql.h"

#include <charconv>
#include <stdexcept>

namespace coreci::persistence {
    namespace {
        std::string unhex(const std::string& text) {
            std::string result;
            if (text.size() % 2 != 0) {
                throw std::runtime_error("invalid hexadecimal data in state");
            }
            for (std::size_t offset = 0; offset < text.size(); offset += 2) {
                unsigned char value = 0;
                const auto end = text.data() + offset + 2;
                const auto parsed = std::from_chars(text.data() + offset, end, value, 16);
                if (parsed.ec != std::errc{} || parsed.ptr != end) {
                    throw std::runtime_error("invalid hexadecimal data in state");
                }
                result += static_cast<char>(value);
            }
            return result;
        }
        Json recordParts(const Json& record) {
            constexpr std::size_t charsPerPart = 262144;
            Json parts = Json::array();
            if (!record.is_null()) {
                const auto bytes = record.dump();
                std::size_t start = 0;
                std::size_t chars = 0;
                for (std::size_t offset = 0; offset < bytes.size(); ++offset) {
                    if ((static_cast<unsigned char>(bytes[offset]) & 0xc0) != 0x80) {
                        if (chars == charsPerPart) {
                            parts.push_back(bytes.substr(start, offset - start));
                            start = offset;
                            chars = 0;
                        }
                        ++chars;
                    }
                }
                parts.push_back(bytes.substr(start));
            }
            return parts;
        }

        void appendPart(Json& parts, const std::string& index, const Json& record) {
            if (parts.is_null()) {
                parts = Json::array();
            }
            if (index != std::to_string(parts.size()) || !record.is_string()) {
                throw std::runtime_error("invalid state record part");
            }
            parts.push_back(record);
        }

        void finishParts(Json& parts, Json::value_t expected) {
            if (!parts.empty()) {
                std::string bytes;
                for (const auto& part : parts) {
                    bytes += part.get_ref<const std::string&>();
                }
                auto decoded = Json::parse(bytes);
                if (decoded.type() != expected) {
                    throw std::runtime_error("invalid joined state record");
                }
                parts = std::move(decoded);
            }
        }
    } // namespace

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

    void readRecord(Json& state, const std::string& section, const std::string& key, const std::string& data) {
        const auto name = unhex(section);
        const auto item = unhex(key);
        const auto record = Json::parse(unhex(data));
        if (!state.contains(name) || item.find('\0') != std::string::npos) {
            throw std::runtime_error("unknown state record");
        }
        if (name == "entries") {
            appendPart(state.at(name), item, record);
        } else if (name == "attempts") {
            const auto slash = item.rfind('/');
            if (slash == std::string::npos || item.find('/') == slash) {
                throw std::runtime_error("missing attempt part key");
            }
            appendPart(state.at(name)[item.substr(0, slash)], item.substr(slash + 1), record);
        } else if (state.at(name).is_object()) {
            if (item.empty()) {
                throw std::runtime_error("missing record key");
            }
            state[name][item] = record;
        } else if (item.empty() &&
                   (state.at(name).type() == record.type() || (state.at(name).is_number_integer() && record.is_number_integer()))) {
            state[name] = record;
        } else {
            throw std::runtime_error("unexpected state record type");
        }
    }

    void finishRecords(Json& state) {
        finishParts(state.at("entries"), Json::value_t::array);
        for (auto& attempt : state.at("attempts")) {
            finishParts(attempt, Json::value_t::object);
        }
    }

    std::vector<std::string> stateSql(const Json& before, const Json& after, const std::string& description) {
        std::vector<std::string> statements;
        const auto write = [&statements](const auto& section, const auto& key, const Json& value) {
            statements.push_back("INSERT INTO coreci_records (section,record_key,payload) VALUES (" + sqlText(section) + "," +
                                 sqlText(key) + "," + sqlText(value.dump()) + ") ON DUPLICATE KEY UPDATE payload=VALUES(payload)");
        };
        const auto erase = [&statements](const auto& section, const auto& key) {
            statements.push_back("DELETE FROM coreci_records WHERE section=" + sqlText(section) + " AND record_key=" + sqlText(key));
        };
        const auto writeParts = [&](const auto& section, const std::string& prefix, const Json& beforeRecord, const Json& afterRecord) {
            const auto previous = recordParts(beforeRecord);
            const auto next = recordParts(afterRecord);
            for (std::size_t i = 0; i < next.size(); ++i) {
                if (i >= previous.size() || previous[i] != next[i]) {
                    write(section, prefix + std::to_string(i), next[i]);
                }
            }
            for (std::size_t i = next.size(); i < previous.size(); ++i) {
                erase(section, prefix + std::to_string(i));
            }
        };
        for (const auto& [section, entries] : after.items()) {
            const auto& prior = before.at(section);
            if (section == "entries") {
                if (prior != entries) {
                    writeParts(section, "", prior.empty() ? Json() : prior, entries.empty() ? Json() : entries);
                }
            } else if (entries.is_object()) {
                for (const auto& [key, entry] : entries.items()) {
                    if (!prior.contains(key) || prior.at(key) != entry) {
                        if (section == "attempts") {
                            writeParts(section, key + "/", prior.value(key, Json()), entry);
                        } else {
                            write(section, key, entry);
                        }
                    }
                }
                for (const auto& [key, entry] : prior.items()) {
                    if (!entries.contains(key)) {
                        if (section == "attempts") {
                            writeParts(section, key + "/", entry, Json());
                        } else {
                            erase(section, key);
                        }
                    }
                }
            } else if (prior != entries) {
                write(section, "", entries);
            }
        }
        if (!description.empty() && !statements.empty()) {
            statements.push_back("INSERT INTO coreci_log (description) VALUES (" + sqlText(description) + ")");
        }
        return statements;
    }
} // namespace coreci::persistence
