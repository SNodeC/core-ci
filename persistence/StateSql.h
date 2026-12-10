#pragma once
#include "core/Scheduler.h"

namespace coreci::persistence {
    struct Table {
        Text name, projection;
        void (*read)(State&, char**);
    };
    const std::vector<Table>& tables();
    Json rowSnapshot(const State&, const TimelineWindow&, bool current, const TimelineWindow* view = nullptr);
    Json rowChanges(const Changes&);
    std::vector<Text> statements(const Changes&);
} // namespace coreci::persistence
