#include "Rows.h"
#include "adapters/mariadb/MariaDBStateStore.h"
#include "core/Model.h"
#include "core/SNodeC.h"
#include "core/Scheduler.h"
#include "persistence/StateSql.h"

#include <cstddef>
#include <database/mariadb/MariaDBConnectionDetails.h>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <map>
#include <memory>
#include <nlohmann/json.hpp>
#include <stdexcept>
#include <string>
#include <utility>

int main(int argc, char** argv) {
    int result = 1;
    if (argc == 5) {
        database::mariadb::MariaDBConnectionDetails details;
        details.connectionName = "private-wave-payloads";
        details.hostname = "localhost";
        details.socket = argv[1];
        details.username = argv[2];
        details.database = argv[3];
        const std::filesystem::path directory(argv[4]);
        int frameworkArgc = 1;
        core::SNodeC::init(frameworkArgc, argv);
        coreci::mariadb::MariaDBStateStore store(details, false);
        store.open(
            [&](const std::shared_ptr<coreci::State>& state) {
                state->recovered = true;
                coreci::Waves waves(*state);
                auto write = [&](const std::string& name, const coreci::Json& data) {
                    std::ofstream output(directory / name);
                    output << data.dump();
                    if (!output) {
                        throw std::runtime_error("cannot write payload");
                    }
                };
                write("current.json", coreci::persistence::rowSnapshot(*state, waves));
                write("dispatch.json", coreci::persistence::dispatchRows(*state));
                coreci::Id largest{};
                std::size_t largestBytes{};
                for (const auto& [id, wave] : waves.events) {
                    const auto piece = coreci::persistence::rowSnapshot(*state, waves, id);
                    write("piece-" + std::to_string(id) + ".json", piece);
                    if (piece.dump().size() > largestBytes) {
                        largest = id;
                        largestBytes = piece.dump().size();
                    }
                }
                for (const auto& [id, item] : state->rows<coreci::Item>()) {
                    write("build-" + std::to_string(id) + ".json", coreci::persistence::buildRows(*state, id));
                }
                for (const auto& [id, p] : state->rows<coreci::Publication>()) {
                    write("publication-" + std::to_string(id) + ".json", coreci::persistence::publicationRows(*state, id));
                }
                if (largest) {
                    waves.events.at(largest).running = true;
                    write("largest-running.json", coreci::persistence::rowSnapshot(*state, waves));
                }
                result = 0;
                core::SNodeC::stop();
            },
            [&](const auto& error) {
                std::cerr << error.message << '\n';
                core::SNodeC::stop();
            });
        core::SNodeC::start();
    }
    return result;
}
