#include "StateSession.h"

#include <algorithm>
#include <utility>

namespace coreci::persistence {
    StateSession::StateSession(mariadb::MariaDBStateStore& store,
                               Options options,
                               std::function<void()> changed,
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
                        try {
                            current = std::make_shared<State>(std::move(loaded));
                        } catch (const std::exception& e) {
                            failed({StoreError::Kind::Corrupt, e.what()});
                        }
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

    void StateSession::recover(const std::string& reason) {
        if (live(epoch)) {
            failed({StoreError::Kind::Unavailable, reason});
        }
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

    void StateSession::pump() {
        if (!draining) {
            draining = true;
            while (state() && !writing && !pending.empty()) {
                auto item = std::move(pending.front());
                pending.pop_front();
                auto candidate = std::make_shared<State>(*current);
                Result result;
                try {
                    result = item.apply(*candidate);
                } catch (const std::exception&) {
                    result = {400, "invalid transition details"};
                }
                if (result.code >= 400 || candidate->rows == current->rows) {
                    if (result.code < 400) {
                        const bool updated = candidate->recovered != current->recovered ||
                                             !std::ranges::equal(candidate->nodes, current->nodes, {}, &Node::waiting, &Node::waiting);
                        current = candidate;
                        if (updated) {
                            changed();
                        }
                    }
                    if (item.reply) {
                        item.reply(result);
                    }
                } else {
                    writing = true;
                    active = std::move(item.reply);
                    const auto value = epoch;
                    store.commit(
                        current->rows,
                        candidate->rows,
                        [this, candidate, value, result] {
                            if (live(value)) {
                                current = candidate;
                                auto reply = std::exchange(active, {});
                                writing = false;
                                changed();
                                if (reply) {
                                    reply(result);
                                }
                                pump();
                            }
                        },
                        [this, value](const auto& failure) {
                            if (live(value)) {
                                failed(failure);
                            }
                        });
                }
            }
            draining = false;
        }
    }
} // namespace coreci::persistence
