#pragma once
#include "core/Scheduler.h"

namespace coreci::persistence {
    struct Table {
        Text name, projection;
        void (*read)(State&, char**);
    };
    const std::vector<Table>& tables();
    std::vector<Text> statements(const Changes&);
} // namespace coreci::persistence
