#pragma once
#include "Http.h"
#include "core/Model.h"
#include "express/Router.h"
#include "persistence/StateSession.h"

#include <auth/OAuthClient.h>
#include <chrono>
#include <core/timer/Timer.h>
#include <cstddef>
#include <deque>
#include <nlohmann/json.hpp>
#include <optional>
#include <set>
#include <string>
#include <vector>
namespace coreci::app {
    class Dashboard {
    public:
        using Res = std::shared_ptr<express::Response>;
        Dashboard(std::shared_ptr<snodec::auth::OAuthClient> client,
                  std::set<std::string> users,
                  Time startedAt,
                  std::string assetDirectory,
                  persistence::StateSession& queue,
                  std::function<void(persistence::StateSession::Reply)> reload,
                  std::function<void(const Json&, const Text&, persistence::StateSession::Reply)> admit);
        ~Dashboard();
        static bool assetsAvailable(const std::string& directory);
        void routes(const express::Router& router);
        void changed(const Changes* changes = nullptr);
        void failed(const std::string& message);

    private:
        struct UserContext {
            std::string email, login, subject, credential;
            std::chrono::system_clock::time_point expiresAt;
            bool bearer;
        };
        struct Stream {
            Res res;
            UserContext user;
            core::timer::Timer expiry;
            std::chrono::steady_clock::time_point checked;
            std::optional<snodec::auth::OAuthClient::Authorization> authorization = snodec::auth::OAuthClient::Authorization::Accepted;
            bool snapshot = true;
            bool confirmResume = false;
            std::unique_ptr<HttpEncoding> encoding;
            void send(const Text& frame);
            Id through{};
            bool open() const;
            void close();
        };
        void keepAlive();
        void revalidate();
        void sendState(Stream& stream) const;
        void publish(Json data);
        void flush();
        void schedule();
        void removeClosedStreams();
        static void armExpiry(const std::shared_ptr<Stream>& stream);
        std::shared_ptr<snodec::auth::OAuthClient> client;
        std::set<std::string> users;
        const Time startedAt;
        std::string assetDirectory;
        persistence::StateSession& queue;
        std::function<void(persistence::StateSession::Reply)> reload;
        std::function<void(const Json&, const Text&, persistence::StateSession::Reply)> admit;
        std::vector<std::shared_ptr<Stream>> streams;
        core::timer::Timer heartbeat, authentication;
        std::optional<core::timer::Timer> update;
        std::string loadError;
        const Text run;
        std::deque<Text> history;
        std::size_t historyBytes{};
        Json owner = Json::object(), waveDirectory = Json::object();
        bool discoveryReady{};
        Id version{};
    };
} // namespace coreci::app
