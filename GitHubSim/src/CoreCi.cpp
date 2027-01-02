#include "CoreCi.h"

#include <auth/HttpEncode.h>
#include <auth/Security.h>
#include <cmath>
#include <exception>
#include <openssl/crypto.h>
#include <regex>
#include <utility>
#include <vector>

namespace githubsim {
    std::string CoreCi::identity(const Run& run) {
        return run.inputs.at(run.file == "build.yml" ? "request_id" : run.file == "publish.yml" ? "publication_id" : "restore_id");
    }

    std::string CoreCi::base(const Run& run) {
        const std::string kind = run.file == "build.yml" ? "requests" : run.file == "publish.yml" ? "publications" : "restores";
        return "/api/v1/" + kind + "/" + urlEncode(identity(run));
    }

    Fields CoreCi::owner(const Run& run) {
        return {{"attempt", run.inputs.at("attempt")}, {"run_id", std::to_string(run.id)}, {"run_attempt", std::to_string(run.attempt)}};
    }

    Json CoreCi::artifact(const Run& run, const Job& job) {
        const auto& input = job.document;
        const auto& target = input.at("target");
        const auto family = target.at("family").get<std::string>();
        std::string version =
            input.at("version").get<std::string>() + (family == "deb" || family == "rpm" ? "-" : "-r") + input.at("revision").dump();
        if (family == "deb") {
            version += "~" + target.at("codename").get<std::string>();
        } else if (family == "rpm") {
            version += "." + target.at("disttag").get<std::string>();
        }

        const auto& pkg = input.at("package").get_ref<const std::string&>();
        const auto arch = target.at("arch").get<std::string>();
        const auto filename = pkg + "_" + version + "_" + arch + "." + family;
        const auto digest = hash(input.dump());

        const Json manifest = {{"unit", {{"package", pkg}, {"version", input.at("version")}, {"revision", input.at("revision")}}},
                               {"request", identity(run)},
                               {"attempt", std::stoul(run.inputs.at("attempt").get<std::string>())},
                               {"target", target.at("id")},
                               {"timings", job.timings},
                               {"files", {{filename, digest}}}};

        const Json record = {{"file", filename},
                             {"sha256", digest},
                             {"name", pkg},
                             {"version", version},
                             {"arch", arch},
                             {"runtime_dependencies", Json::array()},
                             {"provides", Json::array()}};

        return {{"manifest", manifest}, {"inventory", Json::array({record})}};
    }

    CoreCi::CoreCi(
        Simulator& sim, const std::filesystem::path& root, unsigned port, std::string ca, std::string secret, std::string failure)
        : sim(sim)
        , port(port)
        , ca(std::move(ca))
        , secret(std::move(secret))
        , failure(std::move(failure)) {
        require(this->failure == "artifact-unavailable" || this->failure == "artifact-invalid", "unknown publication failure class");
        const auto& packages = sim.loadRepository(root / "Packages",
                                                  "SNodeC/Packages",
                                                  {"ci/registry.json",
                                                   "ci/targets.json",
                                                   ".github/workflows/build.yml",
                                                   ".github/workflows/publish.yml",
                                                   ".github/workflows/restore.yml"},
                                                  "HEAD");

        const auto registry = Json::parse(packages.files.at("ci/registry.json"));

        for (const std::string name : registry.at("repositories")) {
            require(std::regex_match(name, std::regex("SNodeC/[A-Za-z0-9][A-Za-z0-9_.-]*")), "invalid registry name");
            sim.loadRepository(root / name.substr(7), name, {"ci/packages.json"});
        }
    }

    void CoreCi::routes(express::Router& router, const std::string& origin, const Key& key) {
        oauth(router, origin, key);
    }

    void CoreCi::claim(Run& run, const std::string& path, const Fields& fields, Finished done) {
        request(path + "/claim", fields, [this, &run, done](const Reply& r) {
            try {
                if (r.code == 409) {
                    run.phase = run.workflow.steps.size();
                    sim.event("claim_rejected", {{"run", run.id}});
                    done({});
                } else {
                    require(run.status != "completed" && r.code == 200, "claim HTTP " + std::to_string(r.code));
                    auto signature = mac(secret, r.stamp + "." + r.body);
                    require(std::abs(epochSeconds() - std::stoll(r.stamp)) <= 300 && r.signature.size() == signature.size() &&
                                CRYPTO_memcmp(signature.data(), r.signature.data(), signature.size()) == 0,
                            "invalid claim signature");

                    const auto grant = Json::parse(r.body);
                    require(grant.at("granted") == true && grant.at("id") == identity(run) &&
                                grant.at("attempt") == std::stoul(run.inputs.at("attempt").get<std::string>()) &&
                                grant.at("run_id") == run.id && grant.at("run_attempt") == run.attempt,
                            "incorrect claim owner");
                    const auto& document = grant.at("document").get_ref<const std::string&>();
                    require(hash(document) == grant.at("document_sha256").get_ref<const std::string&>(), "invalid frozen document");
                    auto input = Json::parse(document);
                    if (run.file == "build.yml") {
                        auto repo = input.at("repository").get<std::string>();

                        const auto& target = input.at("target");
                        run.labels.insert(run.labels.end(),
                                          {repo, repo.substr(repo.find('/') + 1), target.at("family"), target.at("id"), target.at("arch")});
                    }

                    jobs[run.id].document = std::move(input);
                    sim.event("claim", {{"run", run.id}, {"id", identity(run)}, {"document_sha256", grant.at("document_sha256")}});
                    done({});
                }
            } catch (const std::exception& e) {
                done(e.what());
            }
        });
    }

    void CoreCi::report(Run& run, Fields fields, Finished done) {
        fields.merge(owner(run));
        fields.emplace("id", identity(run));

        request(base(run) + "/report", fields, [this, &run, fields, done](const Reply& r) {
            sim.event("report", {{"run", run.id}, {"id", identity(run)}, {"fields", fields}, {"http", r.code}});
            done(r.code == 200 ? "" : "report HTTP " + std::to_string(r.code));
        });
    }

    void CoreCi::phase(Run& run, Finished done) {
        const auto& step = run.workflow.steps.at(run.phase).command;
        if (step.find("tools/common.py claim ") != std::string::npos) {
            claim(run, base(run), owner(run), done);
        } else if (!jobs.contains(run.id)) {
            done({});
        } else if (step.find("tools/build.py") != std::string::npos) {
            jobs.at(run.id).buildStarted = std::chrono::steady_clock::now();
            done(sim.fails(run) ? "scenario build failure" : "");
        } else if (step.find("UPLOAD_STARTED=") != std::string::npos) {
            auto& job = jobs.at(run.id);
            const std::chrono::duration<double> elapsed = std::chrono::steady_clock::now() - job.buildStarted;

            // The workflow gives the simulator one duration for the three operations inside build.py.
            const auto seconds = std::llround(elapsed.count() / 3);
            job.timings = {{"setup", seconds}, {"staging", seconds}, {"build", seconds}};
            job.uploadStarted = epochSeconds();
            done({});
        } else if (step.find("tools/common.py finished ") != std::string::npos || step.find("tools/publish.py") != std::string::npos ||
                   step.find("Workflow(\"restores\")") != std::string::npos) {
            std::string error;
            Fields fields{{"status", "finished"}};
            try {
                const auto& job = jobs.at(run.id);
                const auto& document = job.document;
                if (run.file == "publish.yml") {
                    fields.merge(publish(run, document));
                } else if (run.file == "restore.yml") {
                    const auto point = document.at("target").get<std::string>();
                    const auto commit = document.at("commit").get<std::string>();
                    if (head != commit) {
                        require(refs.at(point) == commit, "rollback point moved");
                        head = commit;
                    }
                    fields.merge(Fields{{"outcome", "restored"}, {"target", point}, {"commit", head}});
                    sim.event("restore", {{"target", point}, {"head", head}});
                } else if (!run.conclusion.empty()) {
                    fields.merge(
                        Fields{{"outcome", "failed"}, {"reason", run.conclusion == "cancelled" ? "cancelled" : "workflow failed"}});
                } else {
                    auto a = artifact(run, job);
                    auto timings = job.timings;
                    timings["upload"] = epochSeconds() - job.uploadStarted;
                    if (const auto& contract = document.at("contract"); contract == "Y-check-1") {
                        fields.emplace("verification", contract.get_ref<const std::string&>());
                    }

                    const auto artifactId = artifacts.size() + 1;
                    fields.merge(Fields{{"outcome", "built"},
                                        {"timings", timings.dump()},
                                        {"artifact_digest", hash(a.dump())},
                                        {"artifact_id", std::to_string(artifactId)},
                                        {"inventory", a.at("inventory").dump()}});
                    artifacts.emplace(artifactId, std::move(a));
                }
            } catch (const std::exception& e) {
                error = e.what();
                fields.merge(Fields{{"outcome", "failed"}, {"reason", error}});
                if (run.file == "publish.yml") {
                    fields.emplace("failure", "writer-failure");
                }
            }
            report(run, fields, [done, error](std::string delivery) {
                done(delivery.empty() ? error : delivery);
            });
        } else {
            done({});
        }
    }

    Fields CoreCi::publish(const Run& run, const Json& plan) {
        const auto publication = identity(run);
        require(plan.at("publication") == publication, "publication id mismatch");
        Json result;
        std::string commit;
        if (refs.contains(publication)) {
            commit = refs.at(publication);
            result = ledgers.at(commit).at("result");
            for (auto& item : result.at("items")) {
                if (item.at("outcome") == "published") {
                    item["outcome"] = "already published";
                }
            }
        } else {
            const auto prior = ledgers.at(head).value("result", Json::object()).value("publication", Json());
            require(plan.at("predecessor") == prior, "ledger predecessor mismatch");
            auto entries = ledgers.at(head).value("entries", Json::object());
            for (const auto& retired : plan.at("retirements")) {
                entries.erase(retired.at("item").dump() + "/" + retired.at("revision").dump());
            }
            result = {{"publication", publication}, {"items", Json::array()}, {"retirements", plan.at("retirements")}};
            for (const auto& item : plan.at("items")) {
                Json row = {{"request", item.at("request")}, {"inventory", Json::array()}};
                try {
                    const bool injected = sim.fails(run) && (failure != "artifact-unavailable" ||
                                                             unavailable.insert(item.at("request").get<std::string>()).second);
                    require(!injected, "scenario item failure");
                    const auto& a = artifacts.at(item.at("artifact_id").get<uint64_t>());
                    const auto& manifest = a.at("manifest");
                    require(manifest.at("request") == item.at("request") && manifest.at("attempt") == item.at("attempt") &&
                                manifest.at("target") == item.at("target").at("id"),
                            "manifest identity mismatch");
                    require(item.at("artifact_digest") == hash(a.dump()) && a.at("inventory") == item.at("inventory"),
                            "artifact identity or digest mismatch");
                    const auto& target = item.at("target");
                    const auto family = target.at("family").get<std::string>();
                    auto read = [&target](const std::string& name) {
                        return target.at(name).get<std::string>();
                    };
                    std::filesystem::path space;
                    if (family == "deb") {
                        space = std::filesystem::path("apt") / read("distribution") / "pool/main" / item.at("package").get<std::string>() /
                                read("id");
                    } else if (family == "rpm") {
                        space = std::filesystem::path("rpm") / read("distribution") / read("release") / read("arch");
                    } else {
                        space = std::filesystem::path("openwrt") / read("release") / read("arch");
                    }
                    auto inventory = a.at("inventory");
                    Json served = Json::object();
                    for (auto& split : inventory) {
                        auto path = (space / split.at("file").get<std::string>()).string();
                        split.erase("file");
                        split["path"] = path;
                        served[path] = split["served_sha256"] = split.at("sha256");
                    }
                    const auto key = item.at("item").dump() + "/" + item.at("revision").dump();
                    if (item.contains("prior_served") && item.at("prior_served") != served) {
                        row.update({{"outcome", "failed"}, {"failure", "served-digest-changed"}, {"reason", "served digest changed"}});
                    } else {
                        require(!entries.contains(key) || entries.at(key) == inventory, "immutable-conflict");
                        row.update({{"outcome", entries.contains(key) ? "already published" : "published"}, {"inventory", inventory}});
                        entries[key] = std::move(inventory);
                    }
                } catch (const std::exception& e) {
                    const std::string reason = e.what();
                    row.update({{"outcome", "failed"},
                                {"failure",
                                 reason == "scenario item failure" ? failure
                                 : reason == "immutable-conflict"  ? reason
                                                                   : "artifact-invalid"},
                                {"reason", reason}});
                }
                result.at("items").push_back(row);
            }
            const auto& rotate = plan.at("rotate");
            if (!rotate.is_null()) {
                const auto name = rotate.at("name").get<std::string>();
                require(name != publication && name != "first-y" && name != "pre-x" &&
                            refs.at(name) == rotate.at("commit").get<std::string>(),
                        "rollback point moved");
                refs.erase(name);
            }
            commit = hash(head + result.dump()).substr(0, 40);
            ledgers[commit] = {{"entries", std::move(entries)}, {"result", result}};
            refs.emplace("first-y", commit);
            refs[publication] = head = commit;

            sim.event("publication", {{"publication", publication}, {"head", head}, {"items", result.at("items")}});
        }
        return {{"outcome", "published"}, {"commit", commit}, {"result", result.dump()}};
    }
} // namespace githubsim
