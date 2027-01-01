#pragma once
#include "HttpClient.h"
#include "adapters/github/Protocol.h"
#include "core/Model.h"

#include <functional>
#include <map>
#include <memory>
#include <string>
#include <variant>

namespace coreci {
    struct LoadedDeclarations;
} // namespace coreci

namespace coreci::github {
    struct DeclarationFile {
        std::string owner, repo, path;
    };
    std::variant<DeclarationFile, Error> registryFile(const std::string& value);

    bool repository(const std::string& value);

    using Fetch = std::function<void(std::string path, bool raw, Completion)>;
    struct Observation {
        Id& sequence;
        Id registry{};
        std::map<Text, Id> sources{};
    };

    void loadDeclarations(const DeclarationFile& registry,
                          const std::string& catalogPath,
                          const Url& base,
                          Fetch fetch,
                          std::shared_ptr<Observation> reads,
                          std::function<void(std::variant<LoadedDeclarations, Error>)> done,
                          std::string selected = {});
} // namespace coreci::github
