#include "core/Model.h"

// Link this injector only into the integration-test executable. Fail after the
// publication rows have been applied, forcing recovery from a partially updated model.
extern "C" void __real__ZN6coreci7Changes5applyERNS_5StateE(coreci::Changes&, coreci::State&);
extern "C" void __wrap__ZN6coreci7Changes5applyERNS_5StateE(coreci::Changes& changes, coreci::State& state) {
    static bool injected = false;
    if (!injected && !changes.delta<coreci::Output>().empty()) {
        injected = true;
        changes.waits.emplace(0, true);
    }
    __real__ZN6coreci7Changes5applyERNS_5StateE(changes, state);
}
