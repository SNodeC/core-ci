#pragma once
#include "persistence/StateSession.h"

#include <express/Router.h>
#include <string>

namespace coreci::github {
    struct DeclarationFile;
} // namespace coreci::github

namespace coreci::app {
    express::Router apiRouter(persistence::StateSession& state, const std::string& secret);
    express::Router webhookRouter(persistence::StateSession& state,
                                  const github::DeclarationFile& registry,
                                  const std::string& secret,
                                  std::function<void(persistence::StateSession::Reply)> reload);
} // namespace coreci::app
