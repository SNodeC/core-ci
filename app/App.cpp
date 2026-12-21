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
#include <core/SNodeC.h>
#include <core/timer/Timer.h>
#include <csignal>
#include <express/legacy/in/WebApp.h>
#include <express/tls/in/WebApp.h>
#include <filesystem>
#include <iostream>
#include <log/LogScopeOwner.h>
#include <log/Logger.h>
#include <map>
#include <ranges>
#include <set>
#include <sstream>
#include <tuple>
#include <utility>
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
        Text dispatchTitle(const State& state, const Stored<Document>& doc, Id number, const Text& feed) {
            const Text sep = " · ", suffix = sep + "attempt " + std::to_string(number);
            Text caption = doc.request ? "Build package" : doc.publication ? "Publish packages" : "Restore package feed";
            if (doc.restore) {
                const auto& point = state.get<Point>(doc.restore->point_id);
                caption +=
                    sep + feed + sep + "to " + (point.publication_id ? "publication " + std::to_string(*point.publication_id) : point.name);
            } else if (doc.request) {
                const auto input = Json::parse(doc.body);
                const auto& target = input.at("target");
                const Text repo = input.at("repository"), dist = target.at("distribution");
                const auto& env = state.get<Target>(doc.request->node->item.target_id).environment;
                const auto label = env && env->value("distribution", "") == dist ? env->value("distribution_label", dist) : dist;
                const auto check = state.get<Release>(doc.request->node->item.release_id).check_number;
                const auto channel = check ? "Check " + std::to_string(check) : "Stable";
                caption += sep + repo.substr(repo.find('/') + 1) + " v" + input.at("version").get<Text>() + sep + channel + sep + "r" +
                           std::to_string(doc.request->revision) + sep + label + " " + target.at("release").get<Text>() + " " +
                           target.at("arch").get<Text>();
            } else {
                caption += sep + "publication " + std::to_string(doc.publication->id);
                std::map<Text, std::size_t> releases;
                for (const auto* attempt : doc.publication->plan) {
                    const auto input = Json::parse(attempt->document->body);
                    const Text repo = input.at("repository");
                    ++releases[repo.substr(repo.find('/') + 1) + " " + input.at("version").get<Text>()];
                }
                std::size_t shown = 0, hiddenBuilds = 0;
                for (const auto& [name, count] : releases) {
                    if (shown < 3) {
                        caption += (shown == 0 ? sep : ", ") + name;
                        ++shown;
                    } else {
                        hiddenBuilds += count;
                    }
                }
                const auto hidden = releases.size() - shown;
                if (hidden) {
                    caption += " +" + std::to_string(hidden) + (hidden == 1 ? " release (" : " releases (") + std::to_string(hiddenBuilds) +
                               (hiddenBuilds == 1 ? " build)" : " builds)");
                }
            }
            return caption + suffix;
        }
        using Server = express::tls::in::WebApp;
        class Application {
        public:
            Application()
                : server("coreci")
                , config(static_cast<net::config::ConfigInstance&>(*server.getConfig())) {
                server.getConfig()->setRetry()->setRetryLimit(5);
                redirect.getConfig()->setRetry()->setRetryLimit(5);
            }
            int start(int argc, char** argv) {
                const auto startedAt = now();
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
                for (const auto& key : {"github-app-key-file", "db-user", "db-name", "idp-client-id", "dashboard-users"}) {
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
                Options scheduling;
                auto& web = scheduling.githubWebBase;
                web = config.get("github-web-base");
                if (!web.empty()) {
                    web.erase(web.find_last_not_of('/') + 1);
                    const auto url = gh::httpsUrl(web);
                    bool safe = url && url->host.size() <= 253 && url->host.find('.') != std::string::npos &&
                                url->host.find_last_not_of("0123456789") > url->host.rfind('.');
                    if (url) {
                        for (auto label : std::views::split(url->host, '.')) {
                            const std::string_view name(label.begin(), label.end());
                            safe &= !name.empty() && name.size() <= 63 && !name.starts_with('-') && !name.ends_with('-') &&
                                    name.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-") ==
                                        std::string::npos;
                        }
                        for (auto segment : std::views::split(std::string_view(url->path).substr(!url->path.empty()), '/')) {
                            const std::string_view path(segment.begin(), segment.end());
                            safe &= !path.empty() && path != "." && path != ".." &&
                                    path.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~") ==
                                        std::string::npos;
                        }
                    }
                    if (!safe) {
                        Config::invalid("github-web-base", valid);
                    }
                }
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
                if (!Dashboard::assetsAvailable(config.get("dashboard-assets"))) {
                    Config::invalid("dashboard-assets (" + config.get("dashboard-assets") + ")", valid);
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
                    remote = base->path + "/repos/" + scheduling.workflowRepository;
                    queue = std::make_unique<ps::StateSession>(
                        *store,
                        scheduling,
                        [this](const Changes& changes) {
                            dashboard->changed(&changes);
                            wake(now());
                        },
                        [] {
                            return core::SNodeC::state() != core::State::STOPPING;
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
                        startedAt,
                        config.get("dashboard-assets"),
                        *queue,
                        [this](auto done) {
                            reload(std::move(done));
                        },
                        [this](const auto& body, const Text& subject, auto done) {
                            admit(body, subject, std::move(done));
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
                        registered.clear();
                        recovering.clear();
                        busy.clear();
                        const auto state = queue->state();
                        for (auto id : state->open) {
                            const auto& a = state->rows<Attempt>().at(id);
                            if (a.claimed_at && reserved(a)) {
                                recovering.emplace(id, 0);
                            }
                        }
                        tick();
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
                                } else if (state == core::socket::State::FATAL) {
                                    fatal = true;
                                    core::SNodeC::stop();
                                }
                            });
                        } else {
                            reload();
                        }
                    },
                    [this](const auto& error) {
                        std::cerr << error.message << '\n';
                        if (error.kind == ps::StoreError::Kind::Corrupt) {
                            fatal = true;
                            core::SNodeC::stop();
                        } else {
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
                if (const auto state = queue->state()) {
                    std::erase_if(recovering, [&](const auto& entry) {
                        return !reserved(state->get<Attempt>(entry.first));
                    });
                    if (!state->recovered && recovering.empty()) {
                        queue->enqueue([](Changes& state) {
                            state.cycles();
                            state.recovered = true;
                            return Result{};
                        });
                    } else if (!passPending) {
                        passPending = true;
                        queue->enqueue(
                            [this](Changes& state) {
                                static const auto log = logger::LogScopeOwner(logger::LogOrigin::Application,
                                                                              logger::LogBoundary::Application,
                                                                              "coreci.scheduler")
                                                            .logger(logger::Logger::semanticSink());
                                log.debug() << "Scheduling pass over " << state.base.nodes.size() << " items";
                                return queue->scheduler().turn(state, now());
                            },
                            [this](const Result& pass) {
                                passPending = false;
                                for (Id run : pass.fencedRuns) {
                                    cancelRun(run, [](int, const auto&, const auto&) {
                                    });
                                }
                                wake(pass.deadline);
                            });
                    }
                    if (const auto snapshot = queue->state()) {
                        for (auto key : snapshot->open) {
                            const auto& record = snapshot->rows<Attempt>().at(key);
                            if (reserved(record) && !busy.contains(key) && (snapshot->recovered || recovering.contains(key))) {
                                const bool dispatch = snapshot->recovered && record.dispatch_state == Dispatch::Pending &&
                                                      WaveRoots(*snapshot).allows(record);
                                const auto deadline = recovering.contains(key) ? recovering.at(key)
                                                      : dispatch               ? record.retry_at.value_or(0)
                                                                               : record.poll_at;
                                if (deadline > now()) {
                                    wake(deadline);
                                } else if (dispatch || record.run_id) {
                                    busy.insert(key);
                                    if (dispatch) {
                                        send(record);
                                    } else {
                                        observe(key, record);
                                    }
                                }
                            }
                        }
                    }
                }
            }

            void runRequest(std::string path, gh::Completion done, std::optional<std::string> body = {}) {
                github->request(
                    std::move(path),
                    [this, generation = queue->generation(), done = std::move(done)](int status, auto data, auto link) {
                        if (generation == queue->generation()) {
                            done(status, std::move(data), std::move(link));
                        }
                    },
                    std::move(body));
            }

            void send(const Stored<Attempt>& record) {
                const auto& doc = *record.document;
                Json inputs{{doc.request       ? "request_id"
                             : doc.publication ? "publication_id"
                                               : "restore_id",
                             doc.operation},
                            {"attempt", std::to_string(record.number)},
                            {"title", dispatchTitle(*queue->state(), doc, record.number, config.get("workflow-repository"))}};
                if (doc.request) {
                    inputs["target"] = queue->state()->get<Target>(doc.request->node->item.target_id).name;
                }
                const Json request{{"ref", "main"}, {"return_run_details", true}, {"inputs", inputs}};
                queue->enqueue(
                    [this, key = record.id](auto& state) {
                        return queue->scheduler().handoff(state, key);
                    },
                    [this, key = record.id, kind = Text(label(doc.kind)), request = request.dump()](const auto& result) {
                        if (result.code != 200) {
                            busy.erase(key);
                        } else {
                            runRequest(
                                remote + "/actions/workflows/" + kind + ".yml/dispatches",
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
                                request);
                        }
                    });
            }

            void cancelRun(Id run, gh::Completion done) {
                runRequest(remote + "/actions/runs/" + std::to_string(run) + "/cancel", std::move(done), "{}");
            }

            void applyObservation(Id key, Json run) {
                const bool confirmed = !run.empty();
                queue->enqueue(
                    [this, key, run = std::move(run)](auto& state) {
                        return queue->scheduler().observed(state, key, run, now());
                    },
                    [this, key, confirmed](const auto& r) {
                        if (const auto state = queue->state(); state && state->rows<Attempt>().contains(key)) {
                            const auto& record = state->get<Attempt>(key);
                            if (r.code == 200 && (confirmed || !reserved(record)) && recovering.erase(key)) {
                                wake(now());
                            }
                            if (reserved(record) && record.cancel_requested && !record.cancel_sent && !busy.contains(key)) {
                                busy.insert(key);
                                cancelRun(*record.run_id, [this, key](int status, const auto&, const auto&) {
                                    busy.erase(key);
                                    if (status == 202 || status == 409) {
                                        queue->enqueue([key](auto& state) {
                                            auto a = state.template get<Attempt>(key);
                                            if (reserved(a)) {
                                                a.cancel_sent = true;
                                                state.put(a);
                                            }
                                            return Result{};
                                        });
                                    }
                                });
                            }
                        }
                    });
            }

            void observe(Id key, const Attempt& record) {
                if (auto it = recovering.find(key); it != recovering.end()) {
                    it->second = now() + queue->scheduler().options().poll;
                }
                runRequest(remote + "/actions/runs/" + std::to_string(*record.run_id) + "/attempts/1",
                           [this, key](int status, std::string body, const auto&) {
                               busy.erase(key);
                               auto run = Json::parse(body, nullptr, false);
                               if (status != 200 || !run.is_object() || run.value("run_attempt", 0U) != 1) {
                                   run = Json::object();
                               }
                               applyObservation(key, std::move(run));
                           });
            }

            void routes() {
                server.setStrictRouting().setCaseInsensitiveRouting(false);
                server.use([](const Req& req, const Res& res, express::Next& next) {
                    const bool report = req->method == "POST" && req->path.ends_with("/report") && !req->path.ends_with("//report") &&
                                        (req->path.starts_with("/api/v1/requests/") || req->path.starts_with("/api/v1/publications/") ||
                                         req->path.starts_with("/api/v1/restores/")) &&
                                        std::ranges::count(req->path, '/') == 5;
                    if (req->path != "/api/v1/github/webhook" && req->body.size() > (report ? 1024U : 64U) * 1024U) {
                        answer(req, res, 413, "body too large");
                    } else {
                        next();
                    }
                });
                server.use(apiRouter(*queue, callbackSecret));
                server.use(webhookRouter(*queue, registryDefinition, webhookSecret, [this](auto done) {
                    scanSource = "webhook";
                    reload(std::move(done));
                }));
                dashboard->routes(server);
                server.use([](const Req& req, const Res& res) {
                    answer(req, res, 404, "not found");
                });
            }

            void discover(Text repo, Text tag, Text source, ps::StateSession::Reply done) {
                auto reads = std::make_shared<gh::Observation>(discoverySequence);
                gh::loadDeclarations(
                    registryDefinition,
                    config.get("target-catalog"),
                    *base,
                    [this](Text path, bool raw, auto complete) {
                        github->request(std::move(path), std::move(complete), {}, raw);
                    },
                    reads,
                    [this, reads, tag, source, done = std::move(done), generation = queue->generation()](auto result) {
                        if (const auto* error = std::get_if<gh::Error>(&result)) {
                            if (tag.empty()) {
                                std::cerr << error->reason << '\n';
                            }
                            done({503, error->reason});
                        } else if (generation != queue->generation()) {
                            done({503, "unavailable"});
                        } else {
                            queue->enqueue(
                                [this, reads, tag, source, loaded = std::get<LoadedDeclarations>(std::move(result))](
                                    Changes& state) mutable {
                                    if (reads->registry < catalogRead) {
                                        loaded.catalog = nullptr;
                                    }

                                    // A full scan also observes absence. A scoped admission observes only its own registration.
                                    for (const auto& [name, order] : reads->sources) {
                                        const auto* prior = state.find<Repository>(state.lookup<Repository>(name));
                                        if (reads->registry < fullRead && (!prior || !prior->declaration)) {
                                            loaded.declarations.erase(name);
                                        } else if (prior && prior->declaration && registered.contains(name) &&
                                                   order < registered.at(name).second) {
                                            loaded.declarations[name] = *prior->declaration;
                                        }
                                    }

                                    if (tag.empty()) {
                                        for (const auto& [name, order] : registered) {
                                            if (order.first > reads->registry && !reads->sources.contains(name)) {
                                                loaded.declarations[name] =
                                                    *state.get<Repository>(state.lookup<Repository>(name)).declaration;
                                            }
                                        }
                                    }

                                    return !tag.empty() && loaded.declarations.empty()
                                               ? Result{404, "Repository is not registered"}
                                               : queue->scheduler().declarations(state, loaded, source, tag);
                                },
                                [this, reads, full = tag.empty(), done](const Result& outcome) {
                                    if (outcome.code == 200) {
                                        catalogRead = std::max(catalogRead, reads->registry);
                                        if (full) {
                                            fullRead = reads->registry;
                                            std::erase_if(registered, [&](const auto& entry) {
                                                return entry.second.first < fullRead && !reads->sources.contains(entry.first);
                                            });
                                        }

                                        for (const auto& [name, order] : reads->sources) {
                                            auto& [registration, declaration] = registered[name];
                                            registration = std::max(registration, reads->registry);
                                            declaration = std::max(declaration, order);
                                        }
                                    }

                                    done(outcome);
                                });
                        }
                    },
                    std::move(repo));
            }

            void reload(ps::StateSession::Reply done = {}) {
                if (done) {
                    loadReplies.push_back(std::move(done));
                }
                if (loading) {
                    reloadPending = true;
                } else {
                    loading = true;
                    auto finish = [this, replies = std::exchange(loadReplies, {})](const Result& outcome) {
                        dashboard->failed(outcome.code == 200 ? "" : outcome.text);
                        for (const auto& reply : replies) {
                            reply(outcome);
                        }
                        loading = false;
                        if (std::exchange(reloadPending, false)) {
                            reload();
                        }
                    };
                    discover({}, {}, std::exchange(scanSource, "reconcile"), std::move(finish));
                }
            }

            void admit(const Json& body, const Text& subject, ps::StateSession::Reply done) {
                const auto repo = body.at("repo").get<Text>();
                const auto tag = body.at("tag").get<Text>();
                if (!gh::repository(repo) || !tag.starts_with("v") || !buildTag(tag)) {
                    done({400, "Invalid repository or stable tag"});
                } else {
                    discover(repo, tag, subject, std::move(done));
                }
            }

            Id discoverySequence{}, catalogRead{}, fullRead{};
            std::map<Text, Pair> registered;

            gh::DeclarationFile registryDefinition;
            Text scanSource = "reconcile";
            bool loading = false, reloadPending = false;
            Server server;
            express::legacy::in::WebApp redirect{"coreci-redirect"};
            std::unique_ptr<Dashboard> dashboard;
            std::vector<ps::StateSession::Reply> loadReplies;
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
            std::unique_ptr<core::timer::Timer> retry, reconcileTimer;
            std::optional<core::timer::Timer> ticks;
            Time scheduled = std::numeric_limits<Time>::max();
            bool passPending = false;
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
