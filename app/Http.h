#pragma once
#include "persistence/StateSession.h"

#include <chrono>
#include <express/Request.h>
#include <express/Response.h>
#include <memory>
#include <string>
#include <strings.h>
namespace coreci::app {
    using Req = std::shared_ptr<express::Request>;
    using Res = std::shared_ptr<express::Response>;
    inline void answer(const Res& res, int code, const std::string& text) {
        res->status(code).set("Content-Type", "text/plain").send(text);
    }
    inline void method(const Req&, const Res& res) {
        answer(res, 405, "method not allowed");
    }
    inline std::int64_t now() {
        return std::chrono::duration_cast<std::chrono::seconds>(std::chrono::system_clock::now().time_since_epoch()).count();
    }
    inline bool contentType(const std::shared_ptr<express::Request>& req, const std::string& expected) {
        auto value = req->get("Content-Type");
        value = value.substr(0, value.find(';'));
        value.erase(value.find_last_not_of(" \t") + 1);
        return value.size() == expected.size() && strncasecmp(value.data(), expected.data(), value.size()) == 0;
    }
} // namespace coreci::app
