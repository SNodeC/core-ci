#pragma once
#include <compare> // IWYU pragma: keep  // std::strong_ordering
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace coreci {
    class Version {
    public:
        static std::optional<Version> parse(const std::string& tag);
        static bool validRange(const std::string& range);
        bool satisfies(const std::string& range) const;
        const std::string& text() const;
        bool prerelease() const;
        std::strong_ordering operator<=>(const Version& other) const;
        bool operator==(const Version& other) const;

    private:
        friend class VersionRange;
        std::string value;
        std::vector<std::string> numbers;
        std::vector<std::string> pre;
    };
    class VersionRange {
    public:
        explicit VersionRange(const std::string& range);
        bool contains(const Version& version) const;

    private:
        enum class Op { GE, GT, LE, LT, EQ };
        std::vector<std::pair<Op, Version>> bounds;
    };
} // namespace coreci
