#include "HttpClient.h"

#include "adapters/github/Protocol.h"

#include <algorithm>
#include <charconv>
#include <core/timer/Timer.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>
#include <openssl/x509v3.h>
#include <ranges>
#include <system_error>
#include <utility>
#include <web/http/http_utils.h>
#include <web/http/tls/in/Client.h>

namespace coreci::github {
    struct HttpClient::Exchange {
        std::string path, token;
        Completion done;
        std::optional<std::string> body;
        bool raw;
        std::optional<core::timer::Timer> timer;
        ~Exchange() {
            if (timer) {
                timer->cancel();
            }
        }
    };
    struct HttpClient::Connection : std::enable_shared_from_this<Connection> {
        using Client = web::http::tls::in::Client;
        HttpClient* owner;
        std::unique_ptr<Client> client;
        Client::FlowHandle flow;
        std::shared_ptr<Client::MasterRequest> master;
        std::shared_ptr<Exchange> exchange;
        bool verified{};
        explicit Connection(HttpClient* owner)
            : owner(owner) {
        }
        ~Connection() {
            if (flow) {
                flow->terminateFlow();
            }
            if (master && master->isConnected()) {
                master->getSocketContext()->close();
            }
        }
        void finish(int status = 0, std::string body = {}, std::string link = {}, bool keep = false) {
            if (auto* api = owner) {
                auto completed = std::move(exchange);
                if (!keep) {
                    owner = nullptr;
                    std::erase(api->connections, shared_from_this());
                }
                if (completed) {
                    completed->timer->cancel();
                }
                api->next();
                if (completed) {
                    completed->done(status, std::move(body), std::move(link));
                }
            }
        }
        void send() {
            const auto weak = weak_from_this();
            master->method = exchange->body ? "POST" : "GET";
            master->url = exchange->path;
            master->host(owner->base.host + ":" + std::to_string(owner->base.port));
            master->set("Accept", exchange->raw ? "application/vnd.github.raw" : "application/vnd.github+json");
            master->set("X-GitHub-Api-Version", "2022-11-28");
            master->set("Authorization", "Bearer " + exchange->token);
            master->set("User-Agent", "core-ci");
            if (exchange->body) {
                master->set("Content-Type", "application/json");
            }
            const bool sent = master->send(
                exchange->body.value_or(""),
                [weak](const auto&, const auto& res) {
                    if (const auto self = weak.lock()) {
                        int code{};
                        const auto& status = res->statusCode;
                        const auto parsed = std::from_chars(status.data(), status.data() + status.size(), code);
                        if (status.size() != 3 || status.front() < '0' || parsed.ec != std::errc{} ||
                            parsed.ptr != status.data() + status.size()) {
                            code = 0;
                        }
                        const auto& connection = res->get("Connection");
                        const bool keep = code && !httputils::headerHasToken(connection, "close") &&
                                          (res->httpVersion == "HTTP/1.1" || httputils::headerHasToken(connection, "keep-alive"));
                        self->finish(code, std::string(res->body.begin(), res->body.end()), res->get("Link"), keep);
                    }
                },
                [weak](const auto&, const auto&) {
                    if (const auto self = weak.lock()) {
                        self->finish();
                    }
                });
            if (!sent) {
                finish();
            }
        }
        void start() {
            const auto weak = weak_from_this();
            client = std::make_unique<Client>(
                "",
                [weak](const auto& req) {
                    if (const auto self = weak.lock(); self && self->owner && self->verified) {
                        self->master = req;
                        self->send();
                    }
                },
                [weak](const auto&) {
                    if (const auto self = weak.lock()) {
                        self->finish();
                    }
                });
            auto config = client->getConfig();
            config->setRetry(false);
            config->setReconnect(false);
            config->setSni(owner->base.host);
            if (owner->ca.empty()) {
                config->setCaCertDirUseDefault();
            } else {
                config->setCaCert(owner->ca);
            }
            client->setOnConnected([weak](auto* connection) {
                if (const auto self = weak.lock(); self && self->owner) {
                    auto* ssl = connection->getSSL();
                    auto* certificate = SSL_get1_peer_certificate(ssl);
                    const auto& host = self->owner->base.host;
                    self->verified = certificate && SSL_get_verify_result(ssl) == X509_V_OK &&
                                     X509_check_host(certificate, host.c_str(), host.size(), 0, nullptr) == 1;
                    X509_free(certificate);
                    if (!self->verified) {
                        connection->close();
                        self->finish();
                    }
                } else {
                    connection->close();
                }
            });
            flow = client->connect(owner->base.host, owner->base.port, [weak](const auto&, const auto& state) {
                if (const auto self = weak.lock(); self && state != core::socket::State::OK) {
                    self->finish();
                }
            });
        }
    };
    HttpClient::HttpClient(Url base, std::string ca)
        : base(std::move(base))
        , ca(std::move(ca)) {
    }
    HttpClient::~HttpClient() {
        for (const auto& connection : connections) {
            connection->owner = nullptr;
        }
    }
    void HttpClient::next() {
        if (!waiting.empty()) {
            auto idle = std::ranges::find(connections, nullptr, &Connection::exchange);
            if (idle != connections.end() || connections.size() < 4) {
                auto connection = idle != connections.end() ? *idle : connections.emplace_back(std::make_shared<Connection>(this));
                connection->exchange = std::move(waiting.front());
                waiting.pop_front();
                if (connection->master) {
                    connection->send();
                } else {
                    connection->start();
                }
            }
        }
    }
    void HttpClient::request(std::string path, std::string token, Completion done, std::optional<std::string> body, bool raw) {
        auto call = std::make_shared<Exchange>(std::move(path), std::move(token), std::move(done), std::move(body), raw);
        call->timer.emplace(core::timer::Timer::singleshotTimer(
            [this, weak = std::weak_ptr(call)] {
                if (const auto job = weak.lock()) {
                    const auto it = std::ranges::find(connections, job, &Connection::exchange);
                    if (it != connections.end()) {
                        auto connection = *it;
                        connection->finish();
                    } else {
                        std::erase(waiting, job);
                        job->done(0, {}, {});
                    }
                }
            },
            30));
        waiting.push_back(std::move(call));
        next();
    }
} // namespace coreci::github
