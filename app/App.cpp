#include "App.h"

#include "Config.h"
#include "Dashboard.h"
#include "Http.h"
#include "Routers.h"
#include "adapters/github/AppToken.h"
#include "adapters/github/Declarations.h"
#include "adapters/github/HttpClient.h"
#include "adapters/mariadb/MariaDBStateStore.h"
#include "persistence/StateSession.h"

#include <algorithm>
#include <charconv>
#include <core/SNodeC.h>
#include <core/timer/Timer.h>
#include <csignal>
#include <express/legacy/in/WebApp.h>
#include <express/tls/in/WebApp.h>
#include <filesystem>
#include <iostream>
#include <log/LogScopeOwner.h>
#include <log/Logger.h>
#include <set>
#include <sstream>
#include <tuple>
#include <utils/Config.h>
#include <web/http/ConfigHttpParser.h>
namespace coreci::app {
    namespace {
        namespace gh = github;
        namespace ps = persistence;
        constexpr web::http::ParserLimits maximumParserLimits{.maximumStartLineBytes = 8U * 1024U,
                                                              .maximumHeaderBytes = 64U * 1024U,
                                                              .maximumHeaderFields = 100,
                                                              .maximumBodyBytes = 25U * 1024U * 1024U};
        using Server = express::tls::in::WebApp;
        class Application {
        public:
            Application()
                : server("coreci")
                , config(static_cast<net::config::ConfigInstance&>(*server.getConfig())) {
            }
            int start(int argc, char** argv) {
                core::SNodeC::init(argc, argv);
                // HTTP diagnostics can render Authorization headers; never enable them for this daemon.
                logger::LogManager::setComponentLevel("web.http.client", logger::LogLevel::Warn);
                logger::LogManager::setComponentLevel("web.http.server", logger::LogLevel::Warn);
                logger::LogManager::setInstanceLevel("coreci", logger::LogLevel::Warn);
                bool valid = true;
                const auto limits = server.getConfig()
                                        ->net::config::ConfigInstance::getSubCommand<web::http::server::ConfigHttpServer>()
                                        ->getParserLimits();
                for (const auto& [name, value, maximum] :
                     {std::tuple{"maximum-body-bytes", limits.maximumBodyBytes, maximumParserLimits.maximumBodyBytes},
                      std::tuple{"maximum-header-bytes", limits.maximumHeaderBytes, maximumParserLimits.maximumHeaderBytes},
                      std::tuple{"maximum-header-fields", limits.maximumHeaderFields, maximumParserLimits.maximumHeaderFields},
                      std::tuple{"maximum-start-line-bytes", limits.maximumStartLineBytes, maximumParserLimits.maximumStartLineBytes}}) {
                    if (value == 0 || value > maximum) {
                        Config::invalid(name, valid);
                    }
                }
                for (const auto& key : {"github-app-id",
                                        "github-installation-id",
                                        "github-app-key-file",
                                        "target-catalog",
                                        "workflow-repository",
                                        "callback-base-url",
                                        "db-user",
                                        "db-name",
                                        "webhook-secret-file",
                                        "callback-secret-file",
                                        "idp-client-id",
                                        "idp-public-key-path",
                                        "dashboard-users"}) {
                    if (config.get(key).empty()) {
                        Config::invalid(key, valid);
                    }
                }
                webhookSecret = config.secret("webhook-secret-file", valid);
                callbackSecret = config.secret("callback-secret-file", valid);
                databasePassword = config.secret("db-password-file", valid);
                if (webhookSecret.empty() || callbackSecret.empty()) {
                    Config::invalid("HMAC secret files", valid);
                }
                const auto registry = gh::registryFile(config.get("registry"));
                if (std::holds_alternative<gh::Error>(registry)) {
                    Config::invalid("registry", valid);
                } else {
                    registryDefinition = std::get<gh::DeclarationFile>(registry);
                }
                if (std::holds_alternative<gh::Error>(gh::registryFile(config.get("registry").substr(0, config.get("registry").find(':')) +
                                                                       ":" + config.get("target-catalog"))) ||
                    std::holds_alternative<gh::Error>(gh::registryFile(config.get("workflow-repository") + ":file"))) {
                    Config::invalid("declarations", valid);
                }
                for (const auto& key : {"github-app-id", "github-installation-id"}) {
                    if (config.get(key).empty() || config.get(key).find_first_not_of("0123456789") != std::string::npos ||
                        config.get(key).find_first_not_of('0') == std::string::npos) {
                        Config::invalid(key, valid);
                    }
                }
                base = gh::httpsUrl(config.get("github-api-url"));
                if (base) {
                    while (!base->path.empty() && base->path.back() == '/') {
                        base->path.pop_back();
                    }
                }
                if (!base || config.get("github-api-url").find('?') != std::string::npos) {
                    Config::invalid("github-api-url", valid);
                }
                if (!gh::httpsUrl(config.get("callback-base-url"))) {
                    Config::invalid("callback-base-url", valid);
                }
                for (const auto& key : {"github-ca-cert", "idp-public-key-path", "github-app-key-file"}) {
                    std::error_code error;
                    if (!config.get(key).empty() && !std::filesystem::is_regular_file(config.get(key), error)) {
                        Config::invalid(key, valid);
                    }
                }
                if (!config.get("dispatch-paused").empty() && config.get("dispatch-paused") != "true" &&
                    config.get("dispatch-paused") != "false") {
                    Config::invalid("dispatch-paused", valid);
                }
                scheduling.slots = static_cast<unsigned>(config.number("github_slots", 1, 1000, valid));
                scheduling.batch = config.number("batch-delay", 0, 86400, valid);
                scheduling.queue = config.number("queue-deadline", 1, 86400, valid);
                scheduling.execution = config.number("execution-deadline", 1, 21600, valid);
                scheduling.grace = config.number("callback-grace", 1, 86400, valid);
                scheduling.poll = config.number("run-poll", 1, 86400, valid);
                interval = config.number("reconcile-interval", 60, 86400, valid);
                const auto dbPort = config.number("db-port", 0, 65535, valid);
                std::shared_ptr<snodec::auth::OAuthClient> auth;
                if (base) {
                    http = std::make_unique<gh::HttpClient>(*base, config.get("github-ca-cert"));
                    try {
                        github = std::make_unique<gh::AppToken>(
                            config.get("github-app-id"),
                            config.get("github-installation-id"),
                            config.get("github-app-key-file"),
                            base->path,
                            [this](auto path, auto credential, auto done, auto body, bool raw) {
                                http->request(std::move(path), std::move(credential), std::move(done), std::move(body), raw);
                            },
                            now);
                    } catch (const std::exception&) {
                        Config::invalid("github-app-key-file", valid);
                    }
                }
                try {
                    auth = std::make_shared<snodec::auth::OAuthClient>(
                        config.get("idp-base-url"),
                        config.get("idp-client-id"),
                        snodec::auth::endpoint(config.get("callback-base-url")).origin + "/auth/callback",
                        snodec::auth::middleware::loadPublicKey(config.get("idp-public-key-path")),
                        snodec::auth::httpExchange,
                        "coreci_access_token",
                        43200);
                } catch (const std::exception&) {
                    Config::invalid("dashboard-auth", valid);
                }
                int result = 1;
                if (valid) {
                    database::mariadb::MariaDBConnectionDetails details;
                    details.connectionName = "coreci";
                    details.hostname = config.get("db-host");
                    details.port = static_cast<unsigned>(dbPort);
                    details.socket = config.get("db-socket").empty() ? MYSQL_UNIX_ADDR : config.get("db-socket");
                    details.username = config.get("db-user");
                    details.database = config.get("db-name");
                    details.password = databasePassword;
                    store = std::make_unique<mariadb::MariaDBStateStore>(details, config.get("dispatch-paused") == "true");
                    scheduling.workflowRepository = config.get("workflow-repository");
                    remote = base->path + "/repos/" + config.get("workflow-repository");
                    queue = std::make_unique<ps::StateSession>(
                        *store,
                        scheduling,
                        [this] {
                            dashboard->changed();
                            wake(now());
                        },
                        [] {
                            return core::SNodeC::state() != core::State::STOPPING;
                        });
                    store->setConnectionLost([this](const auto& reason) {
                        queue->recover(reason);
                    });
                    std::set<std::string> users;
                    std::istringstream names(config.get("dashboard-users"));
                    std::string name;
                    while (std::getline(names, name, ',')) {
                        users.insert(name);
                    }
                    dashboard = std::make_unique<Dashboard>(
                        auth,
                        users,
                        config.get("dashboard-assets"),
                        *queue,
                        [this](auto done) {
                            reload(std::move(done));
                        },
                        [this](const auto& body, auto done) {
                            admit(body, std::move(done));
                        });
                    routes();
                    if (!redirect.getConfig()->net::config::ConfigInstance::getDisabled()) {
                        redirect.all(
                            "*", [origin = snodec::auth::endpoint(config.get("callback-base-url")).origin](const Req& req, const Res& res) {
                                res->redirect(308, origin + req->originalUrl);
                            });
                        redirect.listen([](const auto&, const auto&) {
                        });
                    }
                    connectStore();
                    result = core::SNodeC::start();
                    if (result == -SIGTERM || result == -SIGINT) {
                        result = 0; // regular stop by signal, not a failure
                    }
                    if (fatal) {
                        result = 1;
                    }
                }
                return result;
            }

        private:
            void connectStore() {
                queue->start(
                    [this] {
                        recoveryDelay = 1;
                        dashboard->changed();
                        recovering.clear();
                        const auto* state = queue->state();
                        for (const auto& attempt : state->rows.at("attempts")) {
                            if (reserved(attempt)) {
                                recovering.emplace(attempt.at("id").get<Id>(), 0);
                            }
                        }
                        for (const auto& item : state->rows.at("items")) {
                            if (item.at("state") == "built") {
                                recovering.emplace(item.at("attempt_id").get<Id>(), 0);
                            }
                        }
                        tick();
                        if (listening) {
                            reload();
                        }
                        if (retry) {
                            retry->cancel();
                        }
                        if (!listening) {
                            listening = true;
                            server.listen([this](const auto&, const auto& state) {
                                if (state == core::socket::State::OK) {
                                    reload();
                                    reconcileTimer = std::make_unique<core::timer::Timer>(core::timer::Timer::intervalTimer(
                                        [this] {
                                            reload();
                                        },
                                        static_cast<double>(interval)));
                                } else {
                                    fatal = true;
                                    core::SNodeC::stop();
                                }
                            });
                        }
                    },
                    [this](const auto& error) {
                        if (error.kind == ps::StoreError::Kind::Corrupt) {
                            std::cerr << error.message << '\n';
                            fatal = true;
                            core::SNodeC::stop();
                        } else {
                            std::cerr << "store unavailable; recovering\n";
                            retry = std::make_unique<core::timer::Timer>(core::timer::Timer::singleshotTimer(
                                [this] {
                                    connectStore();
                                },
                                recoveryDelay));
                            recoveryDelay = std::min(recoveryDelay * 2, 60.0);
                        }
                    });
            }
            void wake(Time when) {
                if (when < scheduled) {
                    if (ticks) {
                        ticks->cancel();
                    }
                    scheduled = when;
                    ticks.emplace(core::timer::Timer::singleshotTimer(
                        [this] {
                            scheduled = std::numeric_limits<Time>::max();
                            tick();
                        },
                        static_cast<double>(std::max<Time>(0, when - now()))));
                }
            }

            void tick() {
                if (const auto* state = queue->state()) {
                    if (!state->recovered && recovering.empty()) {
                        queue->enqueue([](State& state) {
                            state.recover();
                            return Result{};
                        });
                    } else if (state->recovered && !passPending) {
                        passPending = true;
                        queue->enqueue(
                            [this](State& state) {
                                static const auto log = logger::LogScopeOwner(logger::LogOrigin::Application,
                                                                              logger::LogBoundary::Application,
                                                                              "coreci.scheduler")
                                                            .logger(logger::Logger::semanticSink());
                                log.debug() << "Scheduling pass over " << state.nodes.size() << " items";
                                return queue->scheduler().turn(state, now());
                            },
                            [this](const Result& pass) {
                                passPending = false;
                                wake(pass.deadline);
                            });
                    }
                    state = queue->state();
                    if (state) {
                        const auto attempts = state->rows.at("attempts");
                        for (const auto& record : attempts) {
                            const auto key = record.at("id").get<Id>();
                            if (!busy.contains(key) && (recovering.contains(key) || (state->recovered && reserved(record)))) {
                                const bool dispatch = state->recovered && record.at("dispatch_state") == "pending";
                                const auto deadline =
                                    recovering.contains(key) ? recovering.at(key)
                                    : dispatch ? record.value("retry_at", Json()).is_null() ? 0 : record.at("retry_at").get<Time>()
                                               : record.at("poll_at").get<Time>();
                                if (deadline > now()) {
                                    wake(deadline);
                                } else {
                                    const auto doc = state->row("documents", record.at("document_id").get<Id>());
                                    if (dispatch) {
                                        send(key, record, doc);
                                    } else {
                                        observe(key, record, doc);
                                    }
                                    state = queue->state();
                                }
                            }
                            if (!state) {
                                break;
                            }
                        }
                    }
                }
            }

            std::string workflow(const Json& record) const {
                return remote + "/actions/workflows/" + record.at("kind").get<std::string>() + ".yml";
            }

            void send(Id key, const Json& record, const Json& doc) {
                busy.insert(key);
                queue->enqueue(
                    [key](auto& state) {
                        auto& current = state.row("attempts", key);
                        const bool pending =
                            current.at("dispatch_state") == "pending" && current.at("run_id").is_null() && reserved(current);
                        if (pending) {
                            current["dispatch_state"] = "sent";
                        }
                        return pending ? Result{} : Result{409, "dispatch no longer pending"};
                    },
                    [this, key, record, doc](const auto& result) {
                        if (result.code != 200) {
                            busy.erase(key);
                        } else {
                            const auto kind = doc.at("kind").get<std::string>();
                            Json inputs{{kind == "build"     ? "request_id"
                                         : kind == "publish" ? "publication_id"
                                                             : "restore_id",
                                         doc.at("operation")},
                                        {"attempt", std::to_string(record.at("number").get<unsigned>())}};
                            const Json request{{"ref", "main"}, {"return_run_details", true}, {"inputs", inputs}};
                            github->request(
                                workflow(doc) + "/dispatches",
                                [this, key](int status, std::string body, const auto&) {
                                    busy.erase(key);
                                    const auto run = Json::parse(body, nullptr, false);
                                    if (status >= 200 && status < 300 && run.is_object() && run.contains("workflow_run_id")) {
                                        applyObservation(key, Json{{"id", run.at("workflow_run_id")}, {"status", "queued"}});
                                    } else if (status == 0 || status >= 400) {
                                        queue->enqueue([this, key, status](auto& state) {
                                            return queue->scheduler().dispatchFailed(state, key, status, now());
                                        });
                                    } else {
                                        wake(now());
                                    }
                                },
                                request.dump());
                        }
                    });
            }

            void applyObservation(Id key, Json run) {
                if ((run.value("status", "") == "in_progress" || run.value("status", "") == "completed") && run.contains("created_at") &&
                    run.contains("run_started_at")) {
                    try {
                        run["queue_seconds"] = std::max<Time>(0,
                                                              gh::isoTime(run.at("run_started_at").get<std::string>()) -
                                                                  gh::isoTime(run.at("created_at").get<std::string>()));
                    } catch (const std::exception&) {
                        // An absent timing does not prevent observing completion.
                    }
                }
                queue->enqueue(
                    [this, key, run](auto& state) {
                        return queue->scheduler().observed(state, key, run, now());
                    },
                    [this, key, confirmed = !run.empty()](const auto& r) {
                        if (r.code == 200 && confirmed && recovering.erase(key)) {
                            wake(now());
                        }
                        if (const auto* state = queue->state(); state && state->rows.at("attempts").contains(std::to_string(key))) {
                            const auto& record = state->row("attempts", key);
                            if (record.at("cancel_requested") == 1 && record.at("cancel_sent") == 0 &&
                                record.at("run_state") != "completed" && !busy.contains(key)) {
                                busy.insert(key);
                                github->request(
                                    remote + "/actions/runs/" + std::to_string(record.at("run_id").get<std::uint64_t>()) + "/cancel",
                                    [this, key](int status, const auto&, const auto&) {
                                        busy.erase(key);
                                        if (status == 202 || status == 409) {
                                            queue->enqueue([key](auto& state) {
                                                state.row("attempts", key)["cancel_sent"] = 1;
                                                return Result{};
                                            });
                                        }
                                    },
                                    "{}");
                            }
                        }
                    });
            }

            void lookup(Id key, const std::string& page, const std::string& title, Time since, std::set<std::string> visited = {}) {
                visited.insert(page);
                github->request(
                    page, [this, key, title, since, visited = std::move(visited)](int status, std::string body, std::string link) {
                        const auto data = Json::parse(body, nullptr, false);
                        std::optional<bool> terminal;
                        if (status == 200 && data.is_object() && data.contains("workflow_runs") && data.at("workflow_runs").is_array()) {
                            try {
                                terminal = std::ranges::none_of(data.at("workflow_runs"), [&](const Json& run) {
                                    return run.at("display_title") == title &&
                                           gh::isoTime(run.at("created_at").get<std::string>()) >= since && run.at("status") != "completed";
                                });
                            } catch (const std::exception&) {
                                terminal.reset();
                            }
                        }
                        const auto next = gh::nextLink(link, *base);
                        if (terminal.value_or(false) && std::holds_alternative<std::optional<std::string>>(next)) {
                            const auto uri = std::get<std::optional<std::string>>(next);
                            if (!uri) {
                                busy.erase(key);
                                applyObservation(key, {{"no_live_match", true}});
                            } else {
                                const auto path = gh::httpsUrl(*uri).value().path;
                                if (visited.contains(path)) {
                                    busy.erase(key);
                                    applyObservation(key, Json::object());
                                } else {
                                    lookup(key, path, title, since, visited);
                                }
                            }
                        } else {
                            busy.erase(key);
                            applyObservation(key, terminal == false ? Json{{"no_live_match", false}} : Json::object());
                        }
                    });
            }

            void observeOriginal(Id key, std::uint64_t run) {
                github->request(remote + "/actions/runs/" + std::to_string(run) + "/attempts/1",
                                [this, key](int status, std::string body, const auto&) {
                                    busy.erase(key);
                                    const auto result = Json::parse(body, nullptr, false);
                                    if (status == 200 && result.is_object() && result.value("run_attempt", 0U) == 1) {
                                        applyObservation(key, result);
                                    } else {
                                        applyObservation(key, Json::object());
                                    }
                                });
            }

            void observe(Id key, const Json& record, const Json& doc) {
                busy.insert(key);
                if (recovering.contains(key)) {
                    recovering.at(key) = now() + scheduling.poll;
                }
                if (!record.at("run_id").is_null()) {
                    observeOriginal(key, record.at("run_id").get<std::uint64_t>());
                } else {
                    lookup(key,
                           workflow(doc) + "/runs?branch=main&event=workflow_dispatch&per_page=100",
                           doc.at("kind").get<std::string>() + " " + doc.at("operation").get<std::string>() + "/" +
                               record.at("number").dump(),
                           record.at("dispatched_at").get<Time>());
                }
            }

            void routes() {
                server.setStrictRouting().setCaseInsensitiveRouting(false);
                server.use([](const Req& req, const Res& res, express::Next& next) {
                    const bool report = req->method == "POST" && req->path.ends_with("/report") && !req->path.ends_with("//report") &&
                                        (req->path.starts_with("/api/v1/requests/") || req->path.starts_with("/api/v1/publications/") ||
                                         req->path.starts_with("/api/v1/restores/")) &&
                                        std::ranges::count(req->path, '/') == 5;
                    if (req->path != "/api/v1/github/webhook" && req->body.size() > (report ? 1024U : 64U) * 1024U) {
                        answer(res, 413, "body too large");
                    } else {
                        next();
                    }
                });
                server.use(apiRouter(*queue, callbackSecret));
                server.use(webhookRouter(*queue, registryDefinition, webhookSecret, [this](auto done) {
                    reload(std::move(done));
                }));
                dashboard->routes(server);
                server.use([](const Req&, const Res& res) {
                    answer(res, 404, "not found");
                });
            }
            void finishLoad(bool success) {
                loading = false;
                if (reloadPending) {
                    reloadPending = false;
                    reload();
                } else {
                    auto replies = std::move(loadReplies);
                    loadReplies.clear();
                    for (const auto& reply : replies) {
                        reply(success);
                    }
                }
            }
            void reload(std::function<void(bool)> done = {}) {
                if (done) {
                    loadReplies.push_back(std::move(done));
                }
                if (loading) {
                    reloadPending = true;
                } else {
                    loading = true;
                    gh::loadDeclarations(
                        registryDefinition,
                        config.get("target-catalog"),
                        *base,
                        [this](std::string path, bool raw, auto done) {
                            github->request(std::move(path), std::move(done), {}, raw);
                        },
                        [this](auto result) {
                            if (const auto* problem = std::get_if<gh::Error>(&result)) {
                                std::cerr << problem->reason << '\n';
                                dashboard->failed(problem->reason);
                                finishLoad(false);
                            } else {
                                auto loaded = std::get<gh::LoadedDeclarations>(std::move(result));
                                discovered = loaded.releases;
                                queue->enqueue(
                                    [this, loaded = std::move(loaded)](auto& state) {
                                        return queue->scheduler().declarations(state, loaded.catalog, loaded.declarations, loaded.releases);
                                    },
                                    [this](const auto& outcome) {
                                        dashboard->failed(outcome.code == 200 ? "" : outcome.text);
                                        finishLoad(outcome.code == 200);
                                    });
                            }
                        });
                }
            }

            void admit(const Json& body, ps::StateSession::Reply done) {
                const auto repo = body.at("repo").get<std::string>();
                const auto tag = body.at("tag").get<std::string>();
                reload([this, repo, tag, done = std::move(done)](bool loaded) {
                    const auto release = std::ranges::find_if(discovered, [&](const auto& value) {
                        return value.at("repo") == repo && value.at("tag") == tag;
                    });
                    if (!loaded || release == discovered.end()) {
                        done({loaded ? 404 : 503, "tag unavailable"});
                    } else {
                        const auto commit = release->at("commit").get<std::string>();
                        queue->enqueue(
                            [this, repo, tag, commit](auto& state) {
                                return queue->scheduler().admit(state, repo, tag, commit);
                            },
                            done);
                    }
                });
            }

            gh::DeclarationFile registryDefinition;
            bool loading = false, reloadPending = false;
            Server server;
            express::legacy::in::WebApp redirect{"coreci-redirect"};
            std::unique_ptr<Dashboard> dashboard;
            std::vector<std::function<void(bool)>> loadReplies;
            Config config;
            std::string webhookSecret, callbackSecret, databasePassword;
            std::optional<gh::Url> base;
            std::unique_ptr<gh::AppToken> github;
            std::unique_ptr<gh::HttpClient> http;
            std::unique_ptr<mariadb::MariaDBStateStore> store;
            std::unique_ptr<ps::StateSession> queue;
            std::set<Id> busy;
            std::map<Id, Time> recovering;
            std::string remote;
            Json discovered = Json::array();
            std::unique_ptr<core::timer::Timer> retry, reconcileTimer;
            std::optional<core::timer::Timer> ticks;
            Time scheduled = std::numeric_limits<Time>::max();
            bool passPending = false;
            Options scheduling;
            std::int64_t interval = 0;
            double recoveryDelay = 1;
            bool listening = false, fatal = false;
        };
    } // namespace
    int run(int argc, char** argv) {
        Application application;
        return application.start(argc, argv);
    }
} // namespace coreci::app
