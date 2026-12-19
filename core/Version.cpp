#include "Version.h"

#include <algorithm>
#include <compare>
#include <cstddef>
#include <regex>

namespace coreci {
    namespace {
        std::vector<std::string> split(const std::string& s) {
            std::vector<std::string> parts;
            std::size_t start = 0;
            for (std::size_t i = 0; i <= s.size(); ++i) {
                if (i == s.size() || s[i] == '.') {
                    parts.push_back(s.substr(start, i - start));
                    start = i + 1;
                }
            }
            return parts;
        }
        bool numeric(const std::string& s) {
            return std::all_of(s.begin(), s.end(), [](char c) {
                return c >= '0' && c <= '9';
            });
        }
        std::strong_ordering numberOrder(const std::string& a, const std::string& b) {
            return a.size() == b.size() ? a <=> b : a.size() <=> b.size();
        }
    } // namespace
    std::optional<Version> Version::parse(const std::string& tag) {
        static const std::regex pattern(R"(v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*))"
                                        R"((-([0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*))?)"
                                        R"((\+([0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*))?)");
        std::smatch m;
        std::optional<Version> result;
        if (tag.size() - (tag.starts_with("v") ? 1U : 0U) <= 100 && std::regex_match(tag, m, pattern)) {
            Version version;
            version.value = tag.substr(tag.starts_with('v') ? 1 : 0);
            version.numbers = {m[1], m[2], m[3]};
            if (m[5].matched) {
                version.pre = split(m[5]);
            }
            bool valid = true;
            for (const auto& id : version.pre) {
                valid = valid && !(numeric(id) && id.size() > 1 && id[0] == '0');
            }
            if (valid) {
                result = std::move(version);
            }
        }
        return result;
    }
    bool Version::validRange(const std::string& range) {
        static const std::regex pattern(
            R"((>=|>|<=|<|==)(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){0,2}(,(>=|>|<=|<|==)(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){0,2})*)");
        return range.size() <= 255 && std::regex_match(range, pattern);
    }
    VersionRange::VersionRange(const std::string& range) {
        const bool valid = Version::validRange(range);
        std::size_t start = 0;
        while (valid && start < range.size()) {
            const auto end = range.find(',', start);
            const auto clause = range.substr(start, end == std::string::npos ? end : end - start);
            const auto at = clause.find_first_of("0123456789");
            auto bound = clause.substr(at);
            while (std::count(bound.begin(), bound.end(), '.') < 2) {
                bound += ".0";
            }
            Version version;
            version.numbers = split(bound);

            const auto op = clause.substr(0, at);
            bounds.emplace_back(op == ">="   ? Op::GE
                                : op == ">"  ? Op::GT
                                : op == "<=" ? Op::LE
                                : op == "<"  ? Op::LT
                                             : Op::EQ,
                                std::move(version));
            start = end == std::string::npos ? range.size() : end + 1;
        }
    }
    bool VersionRange::contains(const Version& version) const {
        return !bounds.empty() && std::ranges::all_of(bounds, [&](const auto& bound) {
            const auto order = version <=> bound.second;
            const auto op = bound.first;
            return (op == Op::GE && order >= 0) || (op == Op::GT && order > 0) || (op == Op::LE && order <= 0) ||
                   (op == Op::LT && order < 0) || (op == Op::EQ && order == 0);
        });
    }
    bool Version::satisfies(const std::string& range) const {
        return VersionRange(range).contains(*this);
    }
    const std::string& Version::text() const {
        return value;
    }
    bool Version::prerelease() const {
        return !pre.empty();
    }
    std::strong_ordering Version::operator<=>(const Version& other) const {
        auto order = std::strong_ordering::equal;
        for (std::size_t i = 0; i < numbers.size() && order == 0; ++i) {
            order = numberOrder(numbers[i], other.numbers[i]);
        }
        if (order == 0 && pre.empty() != other.pre.empty()) {
            order = pre.empty() ? std::strong_ordering::greater : std::strong_ordering::less;
        } else if (order == 0) {
            for (std::size_t i = 0; i < std::min(pre.size(), other.pre.size()) && order == 0; ++i) {
                const bool a = numeric(pre[i]);
                const bool b = numeric(other.pre[i]);
                order = a != b ? (a ? std::strong_ordering::less : std::strong_ordering::greater)
                               : (a ? numberOrder(pre[i], other.pre[i]) : pre[i] <=> other.pre[i]);
            }
            if (order == 0) {
                order = pre.size() <=> other.pre.size();
            }
        }
        return order;
    }
    bool Version::operator==(const Version& other) const {
        return (*this <=> other) == 0;
    }
} // namespace coreci
