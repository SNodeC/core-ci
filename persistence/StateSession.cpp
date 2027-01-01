#include "StateSession.h"

#include "adapters/mariadb/MariaDBStateStore.h"
#include "core/Scheduler.h"

#include <algorithm>
#include <ctime>
#include <exception>
#include <string>
#include <utility>

namespace coreci::persistence {
    StateSession::StateSession(mariadb::MariaDBStateStore& store,
                               Options options,
                               std::function<void(const Changes&)> changed,
                               std::function<bool()> operational)
        : store(store)
        , driver(std::move(options))
        , changed(std::move(changed))
        , operational(std::move(operational)) {
    }

    bool StateSession::live(std::uint64_t value) const {
        return value == epoch && operational();
    }

    void StateSession::start(std::function<void()> onReady, std::function<void(const StoreError&)> onError) {
        if (live(epoch)) {
            error = std::move(onError);
            current.reset();
            const auto value = ++epoch;
            const auto problem = [this, value](const auto& reason) {
                if (live(value)) {
                    failed(reason);
                }
            };
            store.open(
                [this, value, ready = std::move(onReady)](auto loaded) {
                    if (live(value)) {
                        current = std::move(loaded);
                        if (current) {
                            ready();
                        }
                    }
                },
                problem);
        }
    }

    void StateSession::failed(const StoreError& failure) {
        ++epoch;
        current.reset();
        writing = false;
        auto reply = std::exchange(active, {});
        auto rejected = std::exchange(pending, {});
        if (reply) {
            reply({503, "unavailable"});
        }
        for (auto& item : rejected) {
            if (item.reply) {
                item.reply({503, "unavailable"});
            }
        }
        error(failure);
    }

    std::shared_ptr<const State> StateSession::state() const {
        return live(epoch) ? current : nullptr;
    }

    const Scheduler& StateSession::scheduler() const {
        return driver;
    }

    void StateSession::enqueue(Transition apply, Reply reply) {
        if (state()) {
            pending.push_back({std::move(apply), std::move(reply)});
            pump();
        } else if (reply) {
            reply({503, "unavailable"});
        }
    }

    bool StateSession::install(Changes& changes) {
        bool installed = false;
        try {
            changes.apply(*current);
            installed = true;
        } catch (const std::exception& e) {
            store.fail({StoreError::Kind::Unavailable, "cannot apply committed state: " + std::string(e.what())});
        }
        return installed;
    }
    void StateSession::pump() {
        if (!draining) {
            draining = true;
            while (state() && !writing && !pending.empty()) {
                auto item = std::move(pending.front());
                pending.pop_front();
                auto changes = std::make_shared<Changes>(*current);
                Result result;
                try {
                    result = item.apply(*changes);
                    if (result.code < 400) {
                        changes->finish(std::time(nullptr));
                    }
                } catch (const std::exception&) {
                    result = {400, "invalid transition details"};
                }
                if (result.code >= 400 || !changes->durable()) {
                    if (result.code < 400 && changes->changed()) {
                        if (install(*changes)) {
                            changed(*changes);
                        } else {
                            result = {503, "rebuilding committed state"};
                        }
                    }
                    if (item.reply) {
                        item.reply(result);
                    }
                } else {
                    writing = true;
                    active = std::move(item.reply);
                    const auto value = epoch;
                    store.commit(*changes, [this, changes, value, result] {
                        if (live(value) && install(*changes)) {
                            auto reply = std::exchange(active, {});
                            writing = false;
                            changed(*changes);
                            if (reply) {
                                reply(result);
                            }
                            pump();
                        }
                    });
                }
            }
            draining = false;
        }
    }
} // namespace coreci::persistence
