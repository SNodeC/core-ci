#pragma once
#include "persistence/StateSql.h"

#include <database/mariadb/MariaDBClient.h>
#include <memory>

namespace coreci::mariadb {
    class MariaDBStateStore : public persistence::StateStore {
    public:
        using StoreError = persistence::StoreError;
        explicit MariaDBStateStore(const database::mariadb::MariaDBConnectionDetails& details, bool initiallyPaused);
        ~MariaDBStateStore() override;
        void setConnectionLost(std::function<void(const std::string&)> callback);
        void open(std::function<void(Json)> done, std::function<void(const StoreError&)> error) override;
        void
        commit(const Json& before, const Json& after, std::function<void()> done, std::function<void(const StoreError&)> error) override;

    private:
        void fail(const StoreError& error);
        void execute(const std::string& sql, std::function<void()> done);
        void createSchema(std::size_t index, std::function<void()> done);
        void lockWriter(std::function<void()> done);
        void load(std::function<void(Json)> done);
        void read(std::shared_ptr<Json> state, std::size_t index, std::function<void(Json)> done);
        std::map<std::string, std::string> projections;
        const bool initiallyPaused;
        const std::function<void(const std::string&, unsigned)> unavailable = [this](const auto& message, unsigned) {
            fail({StoreError::Kind::Unavailable, message});
        };
        database::mariadb::MariaDBClient client;
        std::function<void(const StoreError&)> onFailure;
        std::function<void(const std::string&)> onLost;
        bool ready = false;
    };
} // namespace coreci::mariadb
