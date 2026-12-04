#pragma once
#include "core/Scheduler.h"

#include <vector>

namespace coreci::persistence {
    struct Table {
        std::string name;
        std::vector<std::string> key;
        void read(Json& rows, const std::string& data) const;
    };
    const std::vector<Table>& tables();
    std::string sqlText(const std::string& bytes);
    std::vector<std::string> stateSql(const Json& before, const Json& after);
} // namespace coreci::persistence
