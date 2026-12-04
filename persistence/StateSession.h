#pragma once
#include "adapters/mariadb/MariaDBStateStore.h"

#include <deque>
#include <memory>

namespace coreci::persistence {
    using mariadb::StoreError;
    class StateSession {
    public:
        using Reply = std::function<void(Result)>;
        using Transition = std::function<Result(State&)>;
        StateSession(mariadb::MariaDBStateStore& store, Options options, std::function<void()> changed, std::function<bool()> operational);
        void start(std::function<void()> ready, std::function<void(const StoreError&)> error);
        void enqueue(Transition apply, Reply reply = {});
        void recover(const std::string& reason);
        std::shared_ptr<const State> state() const;
        std::uint64_t generation() const {
            return epoch;
        }
        const Scheduler& scheduler() const;

    private:
        struct Pending {
            Transition apply;
            Reply reply;
        };
        bool live(std::uint64_t epoch) const;
        void pump();
        void failed(const StoreError& error);
        mariadb::MariaDBStateStore& store;
        Scheduler driver;
        std::function<void()> changed;
        std::function<bool()> operational;
        std::function<void(const StoreError&)> error;
        std::shared_ptr<State> current;
        std::deque<Pending> pending;
        Reply active;
        std::uint64_t epoch = 0;
        bool writing = false, draining = false;
    };
} // namespace coreci::persistence
