#pragma once
#include "core/Model.h"

#include <charconv>
#include <chrono>
#include <cstdint>
#include <express/Request.h>
#include <express/Response.h>
#include <memory>
#include <nlohmann/json.hpp>
#include <stdexcept>
#include <string>
#include <string_view>
#include <strings.h>
#include <system_error>
#include <zconf.h>
#include <zlib.h>
namespace coreci::app {
    using Req = std::shared_ptr<express::Request>;
    using Res = std::shared_ptr<express::Response>;
    class HttpEncoding {
    public:
        explicit HttpEncoding(const Req& req, const Res& res) {
            std::map<Text, double> qualities;
            auto header = req->get("Accept-Encoding");
            std::string_view remaining(header);
            while (!remaining.empty()) {
                const auto comma = remaining.find(',');
                auto entry = remaining.substr(0, comma);
                const auto semicolon = entry.find(';');
                auto name = entry.substr(0, semicolon);
                const auto first = name.find_first_not_of(" \t"), last = name.find_last_not_of(" \t");
                name = first == name.npos ? std::string_view{} : name.substr(first, last - first + 1);
                double quality = 1;
                if (semicolon != entry.npos) {
                    const auto q = entry.find("q=", semicolon);
                    if (q != entry.npos) {
                        const auto value = entry.substr(q + 2);
                        const auto parsed = std::from_chars(value.data(), value.data() + value.size(), quality);
                        if (parsed.ec != std::errc{} || quality < 0 || quality > 1) {
                            quality = 0;
                        }
                    }
                }
                qualities[Text(name)] = quality;
                remaining = comma == remaining.npos ? std::string_view{} : remaining.substr(comma + 1);
            }
            double best = 0;
            for (const Text name : {"gzip", "deflate"}) {
                const auto quality = qualities.contains(name) ? qualities.at(name) : qualities.contains("*") ? qualities.at("*") : 0;
                if (quality > best) {
                    best = quality;
                    encoding = name;
                }
            }
            res->set("Vary", "Accept-Encoding");
            if (!encoding.empty()) {
                if (deflateInit2(&state, Z_DEFAULT_COMPRESSION, Z_DEFLATED, encoding == "gzip" ? 31 : 15, 8, Z_DEFAULT_STRATEGY) != Z_OK) {
                    throw std::runtime_error("cannot initialize HTTP compression");
                }
                active = true;
                res->set("Content-Encoding", encoding);
            }
        }
        ~HttpEncoding() {
            if (active) {
                deflateEnd(&state);
            }
        }
        HttpEncoding(const HttpEncoding&) = delete;
        HttpEncoding& operator=(const HttpEncoding&) = delete;
        Text encode(const Text& input, bool finish = false) {
            Text result;
            if (!active) {
                result = input;
            } else {
                state.next_in = reinterpret_cast<Bytef*>(const_cast<char*>(input.data()));
                state.avail_in = static_cast<uInt>(input.size());
                do {
                    char buffer[32768];
                    state.next_out = reinterpret_cast<Bytef*>(buffer);
                    state.avail_out = sizeof(buffer);
                    const auto status = deflate(&state, finish ? Z_FINISH : Z_SYNC_FLUSH);
                    if (status != Z_OK && status != Z_STREAM_END) {
                        throw std::runtime_error("HTTP compression failed");
                    }
                    result.append(buffer, sizeof(buffer) - state.avail_out);
                } while (state.avail_out == 0);
            }
            return result;
        }
        Text encoding;

    private:
        z_stream state{};
        bool active{};
    };
    inline void json(const Req& req, const Res& res, const Json& value) {
        HttpEncoding encoding(req, res);
        res->set("Content-Type", "application/json").send(encoding.encode(value.dump(), true));
    }
    inline void answer(const Res& res, int code, const std::string& text) {
        res->status(code).set("Content-Type", "text/plain").send(text);
    }
    inline void answer(const Req& req, const Res& res, int code, const std::string& text) {
        HttpEncoding encoding(req, res);
        res->status(code).set("Cache-Control", "no-store").set("Content-Type", "text/plain").send(encoding.encode(text, true));
    }
    inline void method(const Req& req, const Res& res) {
        answer(req, res, 405, "method not allowed");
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
