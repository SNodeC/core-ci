#pragma once
#include "Protocol.h"

#include <deque>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <vector>
namespace coreci::github {
    using Completion = std::function<void(int status, std::string body, std::string link)>;
    class HttpClient {
    public:
        HttpClient(Url base, std::string ca);
        HttpClient(const HttpClient&) = delete;
        HttpClient& operator=(const HttpClient&) = delete;
        ~HttpClient();
        void request(std::string path, std::string token, Completion done, std::optional<std::string> body = {}, bool raw = false);

    private:
        struct Exchange;
        struct Connection;
        void next();
        Url base;
        std::string ca;
        std::deque<std::shared_ptr<Exchange>> waiting;
        std::vector<std::shared_ptr<Connection>> connections;
    };
} // namespace coreci::github
