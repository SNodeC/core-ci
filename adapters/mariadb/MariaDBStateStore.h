#pragma once
#include "core/Model.h"

#include <cstddef>
#include <database/mariadb/MariaDBClient.h>
#include <functional>
#include <memory>
#include <mysqld_error.h>
#include <set>
#include <string>
#include <string_view>

namespace coreci::mariadb {
    struct StoreError {
        enum class Kind { Unavailable, Corrupt } kind;
        std::string message;
    };
    class MariaDBStateStore {
    public:
        explicit MariaDBStateStore(const database::mariadb::MariaDBConnectionDetails& details, bool initiallyPaused);
        ~MariaDBStateStore();
        void open(std::function<void(std::shared_ptr<State>)> done, std::function<void(const StoreError&)> error);
        void commit(const Changes& changes, std::function<void()> done);

        void fail(const StoreError& error);

    private:
        void execute(const std::string& sql, std::function<void()> done);
        bool hasTables(unsigned version) const;
        void createSchema(std::size_t index, std::function<void()> done, std::size_t limit = std::string_view::npos);
        void lockWriter(std::function<void()> done);
        void load(std::function<void(std::shared_ptr<State>)> done);
        void migrate(const Text& version, std::function<void(std::shared_ptr<State>)> done);
        void verifySchema(std::function<void()> done);
        void upgradeWaves(std::size_t step, std::function<void()> done);
        void read(std::shared_ptr<State> state, std::size_t index, std::function<void(std::shared_ptr<State>)> done);
        std::set<std::string> present;
        const bool initiallyPaused;
        const std::function<void(const std::string&, unsigned)> unavailable = [this](const auto& message, unsigned code) {
            fail({StoreError::Kind::Unavailable, code == ER_TABLEACCESS_DENIED_ERROR ? message : "MariaDB error " + std::to_string(code)});
        };
        database::mariadb::MariaDBClient client;
        std::function<void(const StoreError&)> onFailure;
    };
} // namespace coreci::mariadb
