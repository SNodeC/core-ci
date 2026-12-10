#include "Dashboard.h"

#include "Http.h"
#include "auth/OAuth2CallbackHandler.h"
#include "core/file/FileReader.h"
#include "persistence/StateSql.h"
#include "web/http/MimeTypes.h"
#include "web/http/server/SocketContext.h"

#include <charconv>
#include <fcntl.h>
#include <openssl/rand.h>
#include <sys/stat.h>
#include <unistd.h>

namespace coreci::app {
    namespace {
        using Auth = snodec::auth::OAuthClient::Authorization;
        using Timer = core::timer::Timer;
        using WallClock = std::chrono::system_clock;

        Text runId() {
            unsigned char bytes[16];
            if (RAND_bytes(bytes, sizeof(bytes)) != 1) {
                throw std::runtime_error("cannot generate dashboard run id");
            }
            return hex(bytes, sizeof(bytes));
        }
        void result(const Dashboard::Res& res, int status, const std::string& message, Json data = {}) {
            data["message"] = message;
            data["error"] = status >= 400;
            res->status(status).set("Cache-Control", "no-store").json(data);
        }

        int openAsset(const std::string& directory, const std::string& name, struct stat& file) {
            int fd = open((directory + "/" + name).c_str(), O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
            if (fd >= 0 && (fstat(fd, &file) != 0 || !S_ISREG(file.st_mode))) {
                close(fd);
                fd = -1;
            }
            return fd;
        }
        constexpr const char* files[] = {"index.html", "style.css", "rows.js", "app.js", "timeline.js"};
        void asset(const Dashboard::Res& res, const std::string& directory, const std::string& name, const std::string& type) {
            const auto allowed = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.";
            if (directory.empty() || name.empty() || name.front() == '.' || name.find_first_not_of(allowed) != std::string::npos) {
                answer(res, 404, "not found");
            } else {
                struct stat file{};
                const int fd = openAsset(directory, name, file);
                if (fd < 0) {
                    answer(res, 404, "not found");
                } else {
                    res->set("Content-Type", type).set("Content-Length", std::to_string(file.st_size)).set("Cache-Control", "no-cache");
                    if (!res->pipe(core::file::FileReader::adopt(fd))) {
                        res->end();
                    }
                }
            }
        }
    } // namespace
    Dashboard::Dashboard(std::shared_ptr<snodec::auth::OAuthClient> client,
                         std::set<std::string> users,
                         Time startedAt,
                         std::string assetDirectory,
                         persistence::StateSession& queue,
                         std::function<void(std::function<void(bool)>)> reload,
                         std::function<void(const Json&, const Text&, persistence::StateSession::Reply)> admit)
        : client(std::move(client))
        , users(std::move(users))
        , startedAt(startedAt)
        , assetDirectory(std::move(assetDirectory))
        , queue(queue)
        , reload(std::move(reload))
        , admit(std::move(admit))
        , heartbeat(Timer::intervalTimer(std::bind_front(&Dashboard::keepAlive, this), 30))
        , authentication(Timer::intervalTimer(std::bind_front(&Dashboard::revalidate, this), 1))
        , run(runId()) {
    }
    Dashboard::~Dashboard() {
        heartbeat.cancel();
        authentication.cancel();
        if (update) {
            update->cancel();
        }
        for (const auto& stream : streams) {
            stream->expiry.cancel();
        }
    }
    bool Dashboard::assetsAvailable(const std::string& directory) {
        bool valid = !directory.empty();
        for (const auto name : files) {
            struct stat file{};
            const int fd = openAsset(directory, name, file);
            if (fd >= 0) {
                close(fd);
            } else {
                valid = false;
            }
        }
        return valid;
    }
    void Dashboard::failed(const std::string& message) {
        if (loadError != message) {
            loadError = message;
            publish({{"load_error", message}});
        }
    }
    void Dashboard::changed(const Changes* changes) {
        const auto state = queue.state();
        const bool ready = state->recovered && !state->rows<Repository>().empty();
        const bool readinessChanged = std::exchange(discoveryReady, ready) != ready;
        auto allowed = ownerActions(*state, changes, actions);
        if (changes) {
            Json patch;
            if (!allowed.empty()) {
                patch["actions"] = std::move(allowed);
            }
            auto rows = persistence::rowChanges(*changes);
            if (!rows.empty()) {
                patch["rows"] = std::move(rows);
            }
            if (readinessChanged) {
                patch["discovery_ready"] = ready;
            }
            if (!patch.empty()) {
                publish(std::move(patch));
            }
        } else {
            // A reload can follow an uncertain database commit.
            ++version;
            history.clear();
            historyBytes = 0;
            for (const auto& stream : streams) {
                stream->snapshot = true;
            }
            schedule();
        }
    }
    void Dashboard::publish(Json data) {
        data["version"] = ++version;
        data["generated_at"] = now();
        auto frame = "event: patch\ndata: " + data.dump() + "\nid: " + run + ":" + std::to_string(version) + "\n\n";
        historyBytes += frame.size();
        history.push_back(std::move(frame));
        constexpr std::size_t limit = 1024 * 1024;
        while (historyBytes > limit) {
            const auto oldest = version - history.size() + 1;
            if (std::ranges::any_of(streams, [&](const auto& stream) {
                    return !stream->snapshot && stream->through < oldest;
                })) {
                flush();
            }
            historyBytes -= history.front().size();
            history.pop_front();
        }
        schedule();
    }
    void Dashboard::flush() {
        removeClosedStreams();
        for (const auto& stream : streams) {
            sendState(*stream);
        }
    }
    void Dashboard::schedule() {
        if (!update && !streams.empty()) {
            update.emplace(Timer::singleshotTimer(
                [this] {
                    update.reset();
                    flush();
                },
                0.25));
        }
    }
    void Dashboard::routes(const express::Router& router) {
        const auto auth = [this](const Req& req, const Res& res, const express::Next& next) {
            const auto header = req->get("Authorization");
            const bool bearer = header.starts_with("Bearer ");
            const auto token = bearer ? header.substr(7) : req->cookie(client->cookieName());
            if (!bearer && !client->cookieRequestAllowed(req->method, req->get("Origin"))) {
                res->status(403).send("Untrusted request origin");
            } else {
                client->authenticate(token, bearer, [this, req, res, next, token, bearer](Auth status, const auto& claims) {
                    if (status == Auth::Accepted && claims.expiresAt > WallClock::now()) {
                        if (users.contains(claims.subject)) {
                            req->setAttribute<UserContext>(
                                {claims.email, claims.username, claims.subject, token, claims.expiresAt, bearer});
                            next();
                        } else {
                            res->status(403).send("Forbidden");
                        }
                    } else if (status == Auth::Unavailable) {
                        res->status(503).send("Authentication unavailable");
                    } else if (!req->get("Authorization").empty() || (req->method != "GET" && req->method != "HEAD")) {
                        res->set("Set-Cookie", client->cookie(client->cookieName(), "", 0)).status(401).send("Unauthorized");
                    } else {
                        try {
                            const auto login = client->begin(req->originalUrl);
                            res->set("Set-Cookie", client->cookie("oauth_" + login.state, login.state, 600));
                            res->cookie(client->cookieName(), "", {{"Path", "/"}, {"Max-Age", "0"}}).redirect(login.authorizeUrl);
                        } catch (const std::exception&) {
                            res->status(503).send("Authentication unavailable");
                        }
                    }
                });
            }
        };
        router.get("/auth/callback", snodec::auth::callback::OAuth2CallbackHandler(client));
        for (const std::string name : files) {
            const auto path = name == "index.html" ? "/" : "/" + name;
            router.get(path, auth, [this, name](const auto&, const Res& res) {
                asset(
                    res, assetDirectory, name, name.ends_with(".js") ? "application/javascript" : web::http::MimeTypes::contentType(name));
            });
            router.all(path, auth, method);
        }
        const auto assetPath = "/dashboard-assets/:file";
        router.get(assetPath, auth, [this](const Req& req, const Res& res) {
            const auto& name = req->param("file");
            asset(res, assetDirectory, name, web::http::MimeTypes::contentType(name));
        });
        router.all(assetPath, auth, method);

        router.get("/api/dashboard/:resource/:name", auth, [this](const Req& req, const Res& res) {
            if (const auto state = queue.state()) {
                const auto name = github::decodePath(req->param("name")).value_or("");
                const auto resource = req->param("resource");
                if (resource == "timeline") {
                    try {
                        const auto started = std::chrono::steady_clock::now();
                        auto scope = timelineWindow(*state, name, req->query("window"), now());
                        auto history = persistence::rowSnapshot(*state, scope, false);
                        history["run"] = run;
                        history["version"] = version;
                        const auto body = history.dump();
                        const std::chrono::duration<double, std::milli> elapsed = std::chrono::steady_clock::now() - started;
                        res->set("Cache-Control", "no-store")
                            .set("Content-Type", "application/json")
                            .set("Server-Timing", "timeline;dur=" + std::to_string(elapsed.count()))
                            .send(body);
                    } catch (const std::invalid_argument& error) {
                        answer(res, 400, error.what());
                    }
                } else {
                    const Json detail = resource == "repository" ? Json{{"version", version}, {"items", repositoryPage(*state, name)}}
                                        : resource == "items"    ? itemHistory(*state, name, true)
                                                                 : Json();
                    res->status(detail.is_null() ? 404 : 200).set("Cache-Control", "no-store").json(detail);
                }
            } else {
                answer(res, 503, "unavailable");
            }
        });
        router.get("/events", auth, [this](const Req& req, const Res& res) {
            removeClosedStreams();
            if (streams.size() >= 64) {
                res->status(503).send("Too many streams");
            } else {
                auto stream = std::make_shared<Stream>();
                stream->res = res;
                stream->scope = req->query("scope");
                stream->window = req->query("window");
                if (!stream->window.empty() && stream->window != "active" && stream->window != "all") {
                    Time since{};
                    const auto end = stream->window.data() + stream->window.size();
                    const auto parsed = std::from_chars(stream->window.data(), end, since);
                    if (parsed.ec != std::errc{} || parsed.ptr != end) {
                        stream->window = "active";
                    }
                }
                req->getAttribute<UserContext>([&](const auto& user) {
                    stream->user = user;
                });
                const auto& header = req->get("Last-Event-ID");
                const auto& token = header.empty() ? req->query("resume") : header;
                stream->confirmResume = !token.empty();
                if (token.starts_with(run + ":")) {
                    const auto end = token.data() + token.size();
                    Id requested{};
                    const auto parsed = std::from_chars(token.data() + run.size() + 1, end, requested);
                    if (parsed.ec == std::errc{} && parsed.ptr == end && requested <= version && version - requested <= history.size()) {
                        stream->through = requested;
                        stream->snapshot = false;
                    }
                }
                stream->checked = std::chrono::steady_clock::now();
                streams.push_back(stream);
                res->getSocketContext()->setOnDisconnected([weak = std::weak_ptr(stream)] {
                    if (const auto current = weak.lock()) {
                        current->expiry.cancel();
                    }
                });
                res->set("Content-Type", "text/event-stream")
                    .set("Cache-Control", "no-store")
                    .set("Connection", "close")
                    .set("Transfer-Encoding", "chunked")
                    .sendHeader();
                armExpiry(stream);
                sendState(*stream);
            }
        });
        router.all("/events", auth, method);
        router.post("/api/:operation", auth, [this](const auto& req, const Res& res) {
            const auto operation = req->param("operation");
            if (!contentType(req, "application/json")) {
                result(res, 400, "invalid content type");
            } else if (operation == "reconcile") {
                reload([res](bool loaded) {
                    result(res, loaded ? 200 : 503, loaded ? "Reconciled" : "Reconciliation failed");
                });
            } else {
                try {
                    const auto body = Json::parse(std::string(req->body.begin(), req->body.end()));
                    auto reply = [res](const auto& value) {
                        result(res, value.code, value.text, value.details);
                    };
                    req->template getAttribute<UserContext>([&](const auto& user) {
                        if (operation == "admit-tag") {
                            admit(body, user.subject, std::move(reply));
                        } else {
                            queue.enqueue(
                                [this,
                                 operation,
                                 body,
                                 login = operation == "retry" || operation == "acknowledge" ? user.subject : user.login](auto& state) {
                                    return queue.scheduler().action(state, operation, body, login);
                                },
                                std::move(reply));
                        }
                    });
                } catch (const std::exception&) {
                    result(res, 400, "invalid dashboard request");
                }
            }
        });
        router.all("/api/:operation", auth, method);
    }
    void Dashboard::removeClosedStreams() {
        std::erase_if(streams, std::not_fn(&Stream::open));
    }
    bool Dashboard::Stream::open() const {
        return res && res->isConnected();
    }
    void Dashboard::Stream::close() {
        expiry.cancel();
        if (res) {
            std::exchange(res, {})->end();
        }
    }
    void Dashboard::armExpiry(const std::shared_ptr<Stream>& stream) {
        stream->expiry.cancel();
        stream->expiry = Timer::singleshotTimer(
            [weak = std::weak_ptr(stream)] {
                if (const auto current = weak.lock()) {
                    current->close();
                }
            },
            std::max(0., std::chrono::duration<double>(stream->user.expiresAt - WallClock::now()).count()));
    }
    void Dashboard::keepAlive() {
        removeClosedStreams();
        for (const auto& stream : streams) {
            stream->res->sendFragment(": keep-alive\n\n");
        }
    }
    void Dashboard::revalidate() {
        const auto at = std::chrono::steady_clock::now();
        for (const auto& stream : streams) {
            const auto& user = stream->user;
            if (stream->open() && stream->authorization &&
                (at - stream->checked >= std::chrono::seconds(59) || (!user.bearer && client->renewalDue(user.credential)))) {
                stream->authorization.reset();
                stream->checked = at;
                client->authenticate(user.credential, user.bearer, [this, weak = std::weak_ptr(stream)](Auth status, const auto& claims) {
                    if (const auto current = weak.lock(); current && current->open()) {
                        if (status == Auth::Rejected || current->user.expiresAt <= WallClock::now() ||
                            (status == Auth::Accepted && (!users.contains(claims.subject) || claims.expiresAt <= WallClock::now()))) {
                            current->close();
                        } else {
                            current->authorization = status;
                            current->snapshot = current->snapshot || status == Auth::Unavailable;
                            if (status == Auth::Accepted && current->user.expiresAt != claims.expiresAt) {
                                current->user.expiresAt = claims.expiresAt;
                                armExpiry(current);
                            }
                            if (current->snapshot) {
                                sendState(*current);
                            }
                        }
                    }
                });
            }
        }
    }
    void Dashboard::sendState(Stream& stream) const {
        if (stream.user.expiresAt <= WallClock::now()) {
            stream.close();
        } else if (stream.authorization != Auth::Accepted) {
            stream.snapshot = true;
        } else if (const auto state = queue.state(); state && (stream.snapshot || stream.through != version || stream.confirmResume)) {
            const auto& opts = queue.scheduler().options();
            Text frame;
            if (stream.snapshot) {
                Json model{{"email", stream.user.email},
                           {"daemon_version", CORECI_RELEASE_VERSION},
                           {"daemon_started_at", startedAt},
                           {"load_error", loadError},
                           {"generated_at", now()},
                           {"version", version},
                           {"workflow_repository", opts.workflowRepository},
                           {"capacity", opts.slots}};
                model["discovery_ready"] = discoveryReady;
                model["actions"] = actions;
                model["run"] = run;
                const auto at = model["generated_at"].get<Time>();
                const auto window = timelineWindow(*state, "overview", stream.window, at);
                const bool windowed = stream.scope == "overview" || stream.scope.starts_with("repository/");
                const Text choice = windowed ? stream.window : "all";
                std::optional<TimelineWindow> view;
                if (!stream.scope.empty() && stream.scope != "overview") {
                    view = timelineWindow(*state, stream.scope, choice, at);
                }
                model["view_scope"] = stream.scope;
                model["view_window"] = choice;
                model.update(persistence::rowSnapshot(*state, window, true, view ? &*view : &window));
                frame = "event: snapshot\ndata: " + model.dump() + "\nid: " + run + ":" + std::to_string(version) + "\n\n";
            } else {
                for (auto index = history.size() - (version - stream.through); index < history.size(); ++index) {
                    frame += history[index];
                }
            }
            if (stream.confirmResume) {
                frame += "event: caught-up\ndata: " + Json(run + ":" + std::to_string(version)).dump() + "\n\n";
                stream.confirmResume = false;
            }
            stream.res->sendFragment(frame);
            stream.through = version;
            stream.snapshot = false;
        }
    }
} // namespace coreci::app
