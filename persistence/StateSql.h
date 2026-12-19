#pragma once
#include "core/Model.h"

#include <string>
#include <vector>

namespace coreci {
    struct Waves;
}

namespace coreci::persistence {
    struct Table {
        Text name, projection;
        void (*read)(State&, char**);
    };
    const std::vector<Table>& tables();
    Json rowSnapshot(const State&, const Waves&, Id wave = 0);
    Json dispatchRows(const State&);
    Json buildRows(const State&, Id item);
    Json tryRows(const State&, Id attempt);
    Json publicationRows(const State&, Id publication);
    Json rowChanges(const Changes&);
    std::vector<Text> statements(const Changes&);
} // namespace coreci::persistence
