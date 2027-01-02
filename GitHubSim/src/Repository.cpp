#include "Repository.h"

#include <cstddef>
#include <git2.h>
#include <memory>
#include <new>
#include <regex>
#include <stdexcept>
#include <utility>
#include <yaml.h>

namespace githubsim {
    namespace {
        void check(int code) {
            if (code < 0) {
                throw std::runtime_error(git_error_last() != nullptr ? git_error_last()->message : "local Git read failed");
            }
        }
        template <class T, void (*Free)(T*)>
        using Ptr = std::unique_ptr<T, decltype(Free)>;

        Json yamlNode(yaml_document_t& document, int index, int depth) {
            auto* node = yaml_document_get_node(&document, index);
            Json result;
            if (node == nullptr || depth > 32) {
                throw std::runtime_error("invalid workflow YAML");
            }
            if (node->type == YAML_MAPPING_NODE) {
                result = Json::object();

                for (auto* p = node->data.mapping.pairs.start; p != node->data.mapping.pairs.top; ++p) {
                    result[yamlNode(document, p->key, depth + 1).get<std::string>()] = yamlNode(document, p->value, depth + 1);
                }
            } else if (node->type == YAML_SEQUENCE_NODE) {
                result = Json::array();

                for (auto* p = node->data.sequence.items.start; p != node->data.sequence.items.top; ++p) {
                    result.push_back(yamlNode(document, *p, depth + 1));
                }
            } else if (node->type == YAML_SCALAR_NODE) {
                result = std::string(reinterpret_cast<char*>(node->data.scalar.value), node->data.scalar.length);
            }

            return result;
        }

    } // namespace

    Workflow Workflow::parse(const std::string& data) {
        yaml_parser_t parser;
        if (yaml_parser_initialize(&parser) == 0) {
            throw std::bad_alloc();
        }
        yaml_parser_set_input_string(&parser, reinterpret_cast<const unsigned char*>(data.data()), data.size());

        yaml_document_t document;
        const bool ok = yaml_parser_load(&parser, &document) != 0;
        yaml_parser_delete(&parser);
        if (!ok) {
            throw std::runtime_error("malformed workflow YAML");
        }
        const std::unique_ptr<yaml_document_t, decltype(&yaml_document_delete)> guard(&document, yaml_document_delete);

        const auto doc = yamlNode(document, 1, 0);
        Workflow wf{doc.at("name"),
                    doc.value("run-name", doc.at("name").get<std::string>()),
                    doc.at("on").at("workflow_dispatch").value("inputs", Json::object()),
                    {}};
        for (const auto& job : doc.at("jobs")) {
            for (const auto& step : job.at("steps")) {
                auto label = step.value("name", step.value("uses", step.value("run", std::string{})));
                const auto condition = step.value("if", std::string{});
                wf.steps.push_back(
                    {label.substr(0, label.find('\n')), step.value("run", std::string{}), condition.find("always()") != std::string::npos});
            }
        }

        return wf;
    }

    std::string Workflow::display(const Json& values) const {
        static const std::regex expr(R"(\$\{\{\s*inputs\.([a-zA-Z0-9_-]+)\s*\}\})");
        std::string result;
        auto last = title.cbegin();

        for (std::sregex_iterator i(title.begin(), title.end(), expr), end; i != end; ++i) {
            result.append(last, (*i)[0].first);
            result += values.value((*i)[1].str(), std::string{});
            last = (*i)[0].second;
        }
        result.append(last, title.end());

        return result;
    }

    Repository::Repository(const std::filesystem::path& directory,
                           std::string fullName,
                           const std::vector<std::string>& paths,
                           const std::string& revision)
        : name(std::move(fullName)) {
        // libgit2 counts initializations. Release this reference after the last Git handle below.
        struct GitLibrary {
            GitLibrary() {
                check(git_libgit2_init());
            }

            ~GitLibrary() {
                git_libgit2_shutdown();
            }
        };

        const GitLibrary library;

        git_repository* raw = nullptr;
        check(git_repository_open(&raw, directory.c_str()));
        const Ptr<git_repository, git_repository_free> repo(raw, git_repository_free);

        git_reference* ref = nullptr;
        check(git_reference_lookup(&ref, raw, "refs/remotes/origin/HEAD"));
        const Ptr<git_reference, git_reference_free> reference(ref, git_reference_free);
        const std::string target = git_reference_symbolic_target(ref);
        branch = target.substr(std::string("refs/remotes/origin/").size());

        git_object* object = nullptr;
        check(git_revparse_single(&object, raw, revision.empty() ? target.c_str() : revision.c_str()));
        const Ptr<git_object, git_object_free> commit(object, git_object_free);
        tip = git_oid_tostr_s(git_object_id(object));

        git_tree* t = nullptr;
        check(git_commit_tree(&t, reinterpret_cast<git_commit*>(object)));
        const Ptr<git_tree, git_tree_free> tree(t, git_tree_free);

        for (size_t i = 0; i < git_tree_entrycount(t); ++i) {
            const auto* e = git_tree_entry_byindex(t, i);
            root.push_back({{"name", git_tree_entry_name(e)},
                            {"sha", git_oid_tostr_s(git_tree_entry_id(e))},
                            {"type", git_tree_entry_type(e) == GIT_OBJECT_TREE ? "dir" : "file"}});
        }

        git_strarray names{};
        check(git_reference_list(&names, raw));
        const std::unique_ptr<git_strarray, decltype(&git_strarray_dispose)> namesGuard(&names, git_strarray_dispose);

        for (size_t i = 0; i < names.count; ++i) {
            const std::string refName = names.strings[i];
            const bool tag = refName.starts_with("refs/tags/");
            if (tag || (refName.starts_with("refs/remotes/origin/") && refName != "refs/remotes/origin/HEAD")) {
                git_object* resolved = nullptr;
                if (git_revparse_single(&resolved, raw, (refName + "^{commit}").c_str()) == 0) {
                    const Ptr<git_object, git_object_free> revisionCommit(resolved, git_object_free);
                    const auto shortName = refName.substr(tag ? sizeof("refs/tags/") - 1 : sizeof("refs/remotes/origin/") - 1);
                    refs[shortName] = git_oid_tostr_s(git_object_id(resolved));
                    if (tag) {
                        tags.push_back({{"name", shortName}, {"commit", {{"sha", refs.at(shortName)}}}});
                    }
                }
            }
        }
        refs[branch] = tip;

        auto load = [&](const std::string& refName, const std::string& path) {
            git_object* file = nullptr;
            const int status = git_revparse_single(&file, raw, (refs.at(refName) + ":" + path).c_str());
            if (refName == branch || status != GIT_ENOTFOUND) {
                check(status);
                const Ptr<git_object, git_object_free> blob(file, git_object_free);
                if (git_object_type(file) != GIT_OBJECT_BLOB) {
                    throw std::runtime_error("expected a file at " + path);
                }
                const auto* data = reinterpret_cast<const git_blob*>(file);
                const std::string bytes(static_cast<const char*>(git_blob_rawcontent(data)), git_blob_rawsize(data));
                if (refName == branch) {
                    files[path] = bytes;
                }
                if (path.starts_with(".github/workflows/")) {
                    workflows[path.substr(path.rfind('/') + 1)][refName] = Workflow::parse(bytes);
                }
            }
        };

        for (const auto& [refName, sha] : refs) {
            for (const auto& path : paths) {
                if (refName == branch || path.starts_with(".github/workflows/")) {
                    load(refName, path);
                }
            }
        }
    }

} // namespace githubsim
