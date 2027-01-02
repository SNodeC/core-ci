#pragma once
#include <filesystem>
#include <map>
#include <nlohmann/json.hpp>
#include <string>
#include <vector>

namespace githubsim {
    using Json = nlohmann::json;

    struct Workflow {
        struct Step {
            std::string label, command;
            bool always;
        };

        std::string name, title;
        Json inputs;
        std::vector<Step> steps;
        static Workflow parse(const std::string& data);
        std::string display(const Json& values) const;
    };

    struct Repository {
        std::string name, branch, tip;
        Json root = Json::array(), tags = Json::array();
        std::map<std::string, std::string> files, refs;
        std::map<std::string, std::map<std::string, Workflow>> workflows;
        Repository(const std::filesystem::path& directory,
                   std::string fullName,
                   const std::vector<std::string>& paths,
                   const std::string& revision);
    };

} // namespace githubsim
