#include "Http.h"
#include "Routers.h"
#include "adapters/github/Protocol.h"
#include "core/Badge.h"
#include "core/Model.h"
#include "core/Scheduler.h"
#include "persistence/StateSession.h"

#include <charconv>
#include <exception>
#include <express/Router.h>
#include <limits>
#include <nlohmann/json.hpp>
#include <optional>
#include <stdexcept>
#include <string>
#include <system_error>
#include <utility>
#include <variant>
#include <vector>

namespace coreci::app {
    namespace {
        unsigned long long positive(const std::string& text, unsigned long long upper = std::numeric_limits<unsigned long long>::max()) {
            unsigned long long value = 0;
            const auto result = std::from_chars(text.data(), text.data() + text.size(), value);
            if (result.ec != std::errc{} || result.ptr != text.data() + text.size() || value == 0 || value > upper) {
                throw std::invalid_argument("invalid positive integer");
            }
            return value;
        }

        Json report(const github::Form& fields, bool claim, const std::string& kind) {
            Json result{{"attempt", positive(fields.at("attempt"), std::numeric_limits<unsigned>::max())},
                        {"run_id", positive(fields.at("run_id"))},
                        {"run_attempt", positive(fields.at("run_attempt"))}};
            if (!claim) {
                result["status"] = fields.at("status");
                const auto& outcome = fields.at("outcome");
                if (outcome != "failed" && outcome != (kind == "build" ? "built" : kind == "publish" ? "published" : "restored")) {
                    throw std::invalid_argument("invalid outcome");
                }
                result["outcome"] = outcome;
                for (const auto* name : {"verification", "reason", "failure", "artifact_digest", "commit", "target"}) {
                    if (fields.contains(name)) {
                        result[name] = fields.at(name);
                    }
                }
                for (const auto* name : {"timings", "inventory", "result"}) {
                    if (fields.contains(name)) {
                        result[name] = Json::parse(fields.at(name));
                    }
                }
                if (outcome == "built") {
                    result["artifact_id"] = positive(fields.at("artifact_id"));
                }
            }
            return result;
        }
    } // namespace

    express::Router apiRouter(persistence::StateSession& state, const std::string& secret) {
        express::Router router;
        for (const std::string kind : {"build", "publish", "restore"}) {
            const auto route = std::string("/api/v1/") +
                               (kind == "build"     ? "requests/"
                                : kind == "publish" ? "publications/"
                                                    : "restores/") +
                               ":id";
            for (const bool claim : {false, true}) {
                const auto endpoint = route + (claim ? "/claim" : "/report");
                router.post(endpoint, [&state, secret, kind, claim](const Req& req, const Res& res) {
                    const std::string body(req->body.begin(), req->body.end());
                    const auto timestamp = req->get("X-CoreCI-Timestamp");
                    if (!github::verifyCallback(secret, body, timestamp, req->get("X-CoreCI-Signature-256"), now())) {
                        answer(req, res, 401, "unauthorized");
                    } else {
                        try {
                            const auto form = github::form(body);
                            if (!contentType(req, "application/x-www-form-urlencoded") || std::holds_alternative<github::Error>(form)) {
                                throw std::invalid_argument("invalid form");
                            }
                            const auto input = report(std::get<github::Form>(form), claim, kind);
                            const auto id = req->param("id");
                            persistence::StateSession::Transition transition;
                            if (claim) {
                                transition = [&, input, kind, id](Changes& facts) {
                                    return state.scheduler().claim(facts, kind, id, input, now());
                                };
                            } else {
                                transition = [&, input = Report(input), kind, id](Changes& facts) {
                                    return state.scheduler().report(facts, kind, id, input, now());
                                };
                            }
                            state.enqueue(std::move(transition), [req, res, secret, claim](const auto& result) {
                                if (claim && result.code == 200) {
                                    const auto stamp = std::to_string(now());
                                    HttpEncoding encoding(req, res);
                                    res->set("Content-Type", "application/json")
                                        .set("Cache-Control", "no-store")
                                        .set("X-CoreCI-Timestamp", stamp)
                                        .set("X-CoreCI-Signature-256", github::hmac(secret, stamp + "." + result.text))
                                        .send(encoding.encode(result.text, true));
                                } else {
                                    answer(req, res, result.code, result.text);
                                }
                            });
                        } catch (const std::exception&) {
                            answer(req, res, 400, "invalid form");
                        }
                    }
                });
                router.all(endpoint, method);
            }
        }
        router.head("/api/v1/status.json", method);
        router.get("/api/v1/status.json", [&state](const Req& req, const Res& res) {
            if (const auto facts = state.state()) {
                res->set("Cache-Control", "no-store");
                json(req, res, view(*facts, state.scheduler().options(), now()));
            } else {
                answer(req, res, 503, "unavailable");
            }
        });
        router.all("/api/v1/status.json", method);
        const auto itemPath = "/api/v1/items/:id";
        router.head(itemPath, method);
        router.get(itemPath, [&state](const Req& req, const Res& res) {
            if (const auto facts = state.state()) {
                const auto id = github::decodePath(req->path.substr(req->path.rfind('/') + 1));
                const auto history = id ? itemHistory(*facts, *id) : Json();
                res->set("Cache-Control", "no-store");
                if (!id) {
                    answer(req, res, 400, "invalid item key");
                } else if (history.is_null()) {
                    answer(req, res, 404, "not found");
                } else {
                    json(req, res, history);
                }
            } else {
                answer(req, res, 503, "unavailable");
            }
        });
        router.all(itemPath, method);
        const auto badgePath = "/api/v1/badge/:package/:target.svg";
        router.head(badgePath, method);
        router.get(badgePath, [&state](const Req& req, const Res& res) {
            const auto package = req->param("package");
            const auto target = req->param("target");
            std::string message = "unavailable", name = package;
            if (const auto facts = state.state()) {
                message = "unknown";
                Id order = 0;
                const auto model = view(*facts, state.scheduler().options());
                for (const auto& item : model.at("items")) {
                    if (item.at("package") == package && item.at("target") == target && item.at("order").get<Id>() >= order) {
                        order = item.at("order").get<Id>();
                        const auto check = item.at("check_number").get<Id>();
                        name = package + (check ? " Check " + std::to_string(check) : "");
                        message = item.at("state").get<std::string>();
                        if (item.value("condition", "") != "") {
                            message = item.at("condition").get<std::string>();
                        }
                    }
                }
            }
            HttpEncoding encoding(req, res);
            res->set("Content-Type", "image/svg+xml; charset=utf-8")
                .set("Cache-Control", "no-store")
                .send(encoding.encode(badge(name, message, message == "published" || message == "passed" ? "#207544" : "#6e7781"), true));
        });
        router.all(badgePath, method);
        return router;
    }
} // namespace coreci::app
