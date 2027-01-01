#include "Dashboard.h"

#include "Http.h"
#include "Rows.h"
#include "adapters/github/Protocol.h"
#include "auth/OAuth2CallbackHandler.h"
#include "core/Scheduler.h"
#include "core/file/FileReader.h"
#include "persistence/StateSql.h"
#include "web/http/MimeTypes.h"
#include "web/http/server/SocketContext.h"

#include <algorithm>
#include <charconv>
#include <compare>
#include <exception>
#include <express/Router.h>
#include <fcntl.h>
#include <openssl/rand.h>
#include <stdexcept>
#include <sys/stat.h>
#include <system_error>
#include <unistd.h>
#include <utility>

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
        void result(const Req& req, const Dashboard::Res& res, int status, const std::string& message, Json data = {}) {
            if ((status == 400 || status == 404) && !data.contains("code")) {
                data["code"] = status == 400 ? "invalid_input" : "not_found";
            }
            data["message"] = message;
            data["error"] = status >= 400;
            res->status(status).set("Cache-Control", "no-store");
            json(req, res, data);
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
                         std::function<void(persistence::StateSession::Reply)> reload,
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
        auto patch = ownerView(*state, changes, owner);
        if (changes) {
            auto rows = persistence::rowChanges(*changes);
            if (!rows.empty()) {
                patch["rows"] = std::move(rows);
                auto directory = Waves(*state).directory(*state);
                for (const auto& [id, wave] : directory.at("waves").items()) {
                    if (!waveDirectory.contains(id) || waveDirectory.at(id) != wave) {
                        patch["waves"][id] = wave;
                    }
                }
                waveDirectory = directory.at("waves");
                const auto& edits = changes->delta<Attempt>();
                for (const auto& attempt : directory.at("tries")) {
                    const auto edit = edits.find(attempt.at("id").get<Id>());
                    if (edit != edits.end() && edit->second.row && (edit->second.columns & 1)) {
                        patch["tries"].push_back(attempt);
                    }
                }
                if ((!changes->delta<Publication>().empty() || !changes->delta<Restore>().empty()) && state->lastWriter) {
                    patch["current_publication"] = directory.at("current_publication");
                }
                if (!changes->delta<Point>().empty()) {
                    patch["retained_points"] = directory.at("retained_points");
                }
                for (const auto& [id, edit] : changes->delta<Output>()) {
                    if (edit.row && (edit.columns & 1)) {
                        patch["output_waves"][std::to_string(id)] = directory.at("output_waves").at(std::to_string(id));
                    }
                }
                for (const auto& [id, edit] : changes->delta<Publication>()) {
                    if (edit.row && (edit.columns & 1)) {
                        patch["publication_ids"].push_back(id);
                    }
                }
            }
            for (const auto& [id, edit] : changes->delta<Attempt>()) {
                const auto& a = state->rows<Attempt>().at(id);
                if (a.document->request && a.settled && a.outcome == Outcome::Built && a.claimed_at && a.completed_at) {
                    const auto* node = a.document->request->node;
                    const auto found = state->lastBuildDuration.find({node->package.id, node->item.target_id});
                    if (found != state->lastBuildDuration.end()) {
                        patch["last_build_seconds"][node->package.name + "/" + state->get<Target>(node->item.target_id).name] =
                            found->second.second;
                    }
                }
            }
            if (readinessChanged) {
                patch["discovery_ready"] = ready;
            }
            if (!patch.empty()) {
                publish(std::move(patch));
            }
        } else {
            waveDirectory = Waves(*state).directory(*state).at("waves");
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
                answer(req, res, 403, "Untrusted request origin");
            } else {
                client->authenticate(token, bearer, [this, req, res, next, token, bearer](Auth status, const auto& claims) {
                    if (status == Auth::Accepted && claims.expiresAt > WallClock::now()) {
                        if (users.contains(claims.subject)) {
                            req->setAttribute<UserContext>(
                                {claims.email, claims.username, claims.subject, token, claims.expiresAt, bearer});
                            next();
                        } else {
                            answer(req, res, 403, "Forbidden");
                        }
                    } else if (status == Auth::Unavailable) {
                        answer(req, res, 503, "Authentication unavailable");
                    } else if (!req->get("Authorization").empty() || (req->method != "GET" && req->method != "HEAD")) {
                        res->set("Set-Cookie", client->cookie(client->cookieName(), "", 0));
                        answer(req, res, 401, "Unauthorized");
                    } else {
                        try {
                            const auto login = client->begin(req->originalUrl);
                            res->set("Set-Cookie", client->cookie("oauth_" + login.state, login.state, 600));
                            res->cookie(client->cookieName(), "", {{"Path", "/"}, {"Max-Age", "0"}}).redirect(login.authorizeUrl);
                        } catch (const std::exception&) {
                            answer(req, res, 503, "Authentication unavailable");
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

        router.head("/api/dashboard/:resource/:name", auth, method);
        router.get("/api/dashboard/:resource/:name", auth, [this](const Req& req, const Res& res) {
            if (const auto state = queue.state()) {
                const auto name = github::decodePath(req->path.substr(req->path.rfind('/') + 1));
                const auto resource = req->param("resource");
                const Json detail = !name                      ? Json()
                                    : resource == "repository" ? Json{{"version", version}, {"items", repositoryPage(*state, *name)}}
                                    : resource == "items"      ? itemHistory(*state, *name, true)
                                                               : Json();
                res->status(!name ? 400 : detail.is_null() ? 404 : 200).set("Cache-Control", "no-store");
                json(req, res, detail);
            } else {
                answer(req, res, 503, "unavailable");
            }
        });
        router.all("/api/dashboard/:resource/:name", auth, method);
        router.head("/api/dispatch-changes", auth, method);
        router.get("/api/dispatch-changes", auth, [this](const Req& req, const Res& res) {
            if (const auto state = queue.state()) {
                res->set("Cache-Control", "no-store");
                json(req, res, persistence::dispatchRows(*state));
            } else {
                answer(req, res, 503, "unavailable");
            }
        });
        router.all("/api/dispatch-changes", auth, method);
        for (const Text entity : {"waves", "tries", "builds", "publications"}) {
            router.head("/api/" + entity + "/:id", auth, method);
            router.get("/api/" + entity + "/:id", auth, [this, entity](const Req& req, const Res& res) {
                Id id{};
                const auto value = req->param("id");
                const auto parsed = std::from_chars(value.data(), value.data() + value.size(), id);
                const auto state = queue.state();
                if (!state) {
                    answer(req, res, 503, "unavailable");
                } else if (parsed.ec != std::errc{} || parsed.ptr != value.data() + value.size() || !id) {
                    answer(req, res, 400, "invalid identity");
                } else {
                    const Waves waves(*state);
                    Json rows;
                    if (entity == "waves" && waves.events.contains(id)) {
                        if (waves.events.at(id).running) {
                            res->status(409);
                            rows = {{"message", "Wave is still running"}};
                        } else {
                            rows = persistence::rowSnapshot(*state, waves, id);
                        }
                    } else if (entity == "tries" && state->rows<Attempt>().contains(id)) {
                        rows = persistence::tryRows(*state, id);
                    } else if (entity == "builds" && state->rows<Item>().contains(id)) {
                        rows = persistence::buildRows(*state, id);
                    } else if (entity == "publications" && state->rows<Publication>().contains(id)) {
                        rows = persistence::publicationRows(*state, id);
                    }
                    HttpEncoding encoding(req, res);
                    res->set("Content-Type", "application/json").set("Cache-Control", "no-store");
                    if (rows.is_null()) {
                        res->status(404);
                        rows = {{"message", "Identity not found"}};
                    } else {
                        decisions(rows, *state, entity, id);
                    }
                    const auto body = encoding.encode(rows.dump(), true);
                    const bool immutable = entity == "waves" && rows.contains("rows");
                    const auto tag = "\"" + sha256(body) + "\"";
                    if (immutable) {
                        res->set("ETag", tag).set("Cache-Control", "private, max-age=31536000, immutable");
                    }
                    if (immutable && req->get("If-None-Match") == tag) {
                        res->status(304).end();
                    } else {
                        res->send(body);
                    }
                }
            });
            router.all("/api/" + entity + "/:id", auth, method);
        }
        router.head("/events", auth, method);
        router.get("/events", auth, [this](const Req& req, const Res& res) {
            removeClosedStreams();
            if (streams.size() >= 64) {
                answer(req, res, 503, "Too many streams");
            } else {
                auto stream = std::make_shared<Stream>();
                stream->res = res;
                stream->encoding = std::make_unique<HttpEncoding>(req, res);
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
                    .set("X-CoreCI-Dashboard", "5")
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
            if (req->get("Authorization").empty() && req->get("X-CoreCI-Dashboard") != "5") {
                result(req, res, 409, "Refresh dashboard");
            } else if (!contentType(req, "application/json")) {
                result(req, res, 400, "invalid content type");
            } else if (operation == "reconcile") {
                if (Json::parse(req->body.begin(), req->body.end(), nullptr, false).is_object()) {
                    reload([req, res](const Result& outcome) {
                        result(req, res, outcome.code == 200 ? 200 : 503, outcome.code == 200 ? "Reconciled" : outcome.text);
                    });
                } else {
                    result(req, res, 400, "Invalid reconcile request.");
                }
            } else {
                try {
                    const auto body = Json::parse(std::string(req->body.begin(), req->body.end()));
                    auto reply = [req, res](const auto& value) {
                        result(req, res, value.code, value.text, value.details);
                    };
                    req->template getAttribute<UserContext>([&](const auto& user) {
                        if (operation == "admit-tag") {
                            admit(body, user.subject, std::move(reply));
                        } else {
                            const auto& login = operation == "dispatch-paused" || operation == "wave-dispatch" || operation == "restore"
                                                    ? user.login
                                                    : user.subject;
                            queue.enqueue(
                                [this, operation, body, login](auto& state) {
                                    return queue.scheduler().action(state, operation, body, login);
                                },
                                std::move(reply));
                        }
                    });
                } catch (const std::exception&) {
                    result(req, res, 400, "invalid dashboard request");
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
    void Dashboard::Stream::send(const Text& frame) {
        res->sendFragment(encoding->encode(frame));
    }
    void Dashboard::Stream::close() {
        expiry.cancel();
        if (res) {
            res->sendFragment(encoding->encode("", true));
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
            stream->send(": keep-alive\n\n");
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
                model.update(opts.webBases);
                model["timing_seconds"] = {{"batch", opts.batch},
                                           {"unclaimed", opts.queue},
                                           {"execution", opts.execution},
                                           {"writer_grace", opts.grace},
                                           {"poll", opts.poll},
                                           {"retention", retentionWindow}};
                model["last_build_seconds"] = Json::object();
                for (const auto& [key, duration] : state->lastBuildDuration) {
                    model["last_build_seconds"][state->get<Package>(key.first).name + "/" + state->get<Target>(key.second).name] =
                        duration.second;
                }
                model["discovery_ready"] = discoveryReady;
                model.update(owner);
                model["run"] = run;
                const Waves waves(*state);
                model.update(persistence::rowSnapshot(*state, waves));
                frame = "event: snapshot\ndata: " + model.dump() + "\nid: " + run + ":" + std::to_string(version) + "\n\n";
            } else {
                for (auto index = history.size() - (version - stream.through); index < history.size(); ++index) {
                    stream.send(history[index]);
                }
            }
            if (stream.confirmResume) {
                if (!frame.empty()) {
                    stream.send(frame);
                    frame.clear();
                }
                frame = "event: caught-up\ndata: " + Json(run + ":" + std::to_string(version)).dump() + "\n\n";
                stream.confirmResume = false;
            }
            if (!frame.empty()) {
                stream.send(frame);
            }
            stream.through = version;
            stream.snapshot = false;
        }
    }
} // namespace coreci::app
