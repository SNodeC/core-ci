#include "Dashboard.h"

#include "DashboardAssets.h"
#include "Http.h"
#include "auth/OAuth2CallbackHandler.h"
#include "core/file/FileReader.h"
#include "web/http/MimeTypes.h"
#include "web/http/server/SocketContext.h"

#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

namespace coreci::app {
    namespace {
        using Auth = snodec::auth::OAuthClient::Authorization;
        using Timer = core::timer::Timer;
        using WallClock = std::chrono::system_clock;

        void result(const Dashboard::Res& res, int status, const std::string& message) {
            res->status(status).set("Cache-Control", "no-store").json({{"message", message}, {"error", status >= 400}});
        }

        void asset(const Dashboard::Res& res, const std::string& directory, const std::string& name, const std::string& type) {
            const auto allowed = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.";
            if (directory.empty() || name.empty() || name.front() == '.' || name.find_first_not_of(allowed) != std::string::npos) {
                answer(res, 404, "not found");
            } else {
                const int fd = open((directory + "/" + name).c_str(), O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
                struct stat file{};
                if (fd < 0 || fstat(fd, &file) != 0 || !S_ISREG(file.st_mode)) {
                    if (fd >= 0) {
                        close(fd);
                    }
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
                         std::string assetDirectory,
                         persistence::StateSession& queue,
                         std::function<void(std::function<void(bool)>)> reload,
                         std::function<void(const Json&, persistence::StateSession::Reply)> admit)
        : client(std::move(client))
        , users(std::move(users))
        , assetDirectory(std::move(assetDirectory))
        , queue(queue)
        , reload(std::move(reload))
        , admit(std::move(admit))
        , heartbeat(Timer::intervalTimer(std::bind_front(&Dashboard::keepAlive, this), 30))
        , authentication(Timer::intervalTimer(std::bind_front(&Dashboard::revalidate, this), 1)) {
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
    void Dashboard::failed(const std::string& message) {
        loadError = message;
        changed();
    }
    void Dashboard::changed() {
        if (!update && !streams.empty()) {
            update.emplace(Timer::singleshotTimer(
                [this] {
                    update.reset();
                    removeClosedStreams();
                    Json model;
                    for (const auto& stream : streams) {
                        sendState(*stream, model);
                    }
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
                            req->setAttribute<UserContext>({claims.email, token, claims.expiresAt, bearer});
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
        const auto unsupported = [](const Req&, const Res& res) {
            res->status(405).send("Method not allowed");
        };
        router.get("/auth/callback", snodec::auth::callback::OAuth2CallbackHandler(client));
        for (const auto& [path, type, bytes] : assets) {
            router.get(path, auth, [this, path, type, bytes](const auto&, const Res& res) {
                if (assetDirectory.empty()) {
                    res->set("Content-Type", type).set("Cache-Control", "no-cache").send(bytes);
                } else {
                    asset(res, assetDirectory, path == "/" ? "index.html" : path.substr(1), type);
                }
            });
            router.all(path, auth, unsupported);
        }
        const auto assetPath = "/dashboard-assets/:file";
        router.get(assetPath, auth, [this](const Req& req, const Res& res) {
            const auto& name = req->param("file");
            asset(res, assetDirectory, name, web::http::MimeTypes::contentType(name));
        });
        router.all(assetPath, auth, method);

        router.get("/events", auth, [this](const Req& req, const Res& res) {
            removeClosedStreams();
            if (streams.size() >= 64) {
                res->status(503).send("Too many streams");
            } else {
                auto stream = std::make_shared<Stream>();
                stream->res = res;
                req->getAttribute<UserContext>([&](const auto& user) {
                    stream->user = user;
                });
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
                Json model;
                sendState(*stream, model);
            }
        });
        router.all("/events", auth, unsupported);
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
                        result(res, value.code, value.text);
                    };
                    if (operation == "admit-tag") {
                        admit(body, std::move(reply));
                    } else {
                        queue.enqueue(
                            operation,
                            [this, operation, body](auto& state) {
                                return queue.scheduler().action(state, operation, body);
                            },
                            std::move(reply));
                    }
                } catch (const std::exception&) {
                    result(res, 400, "invalid dashboard request");
                }
            }
        });
        router.all("/api/:operation", auth, unsupported);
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
                                Json model;
                                sendState(*current, model);
                            }
                        }
                    }
                });
            }
        }
    }
    void Dashboard::sendState(Stream& stream, Json& model) const {
        if (stream.user.expiresAt <= WallClock::now()) {
            stream.close();
        } else if (stream.authorization != Auth::Accepted) {
            stream.snapshot = true;
        } else if (const auto* state = queue.state()) {
            if (model.is_null()) {
                model = view(*state, queue.scheduler().options(), now());
                model.erase("publications");
                model["load_error"] = loadError;
            }
            model["email"] = stream.user.email;
            stream.res->sendFragment(std::string("event: ") + (stream.snapshot ? "snapshot" : "update") + "\ndata: " + model.dump() +
                                     "\n\n");
            stream.snapshot = false;
        }
    }
} // namespace coreci::app
