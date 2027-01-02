if(NOT TARGET core-ci)
    message(FATAL_ERROR "BUILD_GITHUBSIM requires CORECI_WITH_SNODEC=ON")
endif()

find_package(snodec 7.0.0 REQUIRED COMPONENTS http-server-express-legacy-in)
find_package(PkgConfig REQUIRED)
pkg_check_modules(GIT REQUIRED IMPORTED_TARGET libgit2)
pkg_check_modules(YAML REQUIRED IMPORTED_TARGET yaml-0.1)

add_executable(
    githubsim
    src/main.cpp
    src/Repository.cpp
    src/Simulator.cpp
    src/CoreCi.cpp
    src/CoreCiClient.cpp
    src/Http.cpp
    src/OAuth.cpp
)
target_compile_options(githubsim PRIVATE -Wall -Wextra -Wpedantic -Werror)
target_link_libraries(
    githubsim
    PRIVATE snodec::http-server-express-tls-in
            snodec::http-server-express-legacy-in
            snodec::http-client
            snodec::net-in-stream-tls
            snodec-auth::auth-client
            nlohmann_json::nlohmann_json
            OpenSSL::Crypto
            OpenSSL::SSL
            PkgConfig::GIT
            PkgConfig::YAML
)

function(githubsim_test driver scenario port timeout)
    add_test(
        NAME ${driver}-${scenario}
        COMMAND "${CMAKE_CURRENT_SOURCE_DIR}/tests/${driver}.sh" "${scenario}"
                "${port}" $<TARGET_FILE:githubsim> $<TARGET_FILE:core-ci>
    )
    set_tests_properties(
        ${driver}-${scenario} PROPERTIES LABELS GitHubSim TIMEOUT ${timeout}
    )
endfunction()

githubsim_test(registry deterministic 20443 480)
githubsim_test(registry snode-failure 20453 480)
githubsim_test(registry cancel 20513 480)
githubsim_test(registry restart 20503 480)
githubsim_test(writer transient 20473 300)
githubsim_test(writer terminal 20483 300)
githubsim_test(writer restore 20493 300)
add_test(NAME workflow-api COMMAND "${CMAKE_CURRENT_SOURCE_DIR}/tests/api.sh"
                                   $<TARGET_FILE:githubsim>
)
set_tests_properties(workflow-api PROPERTIES LABELS GitHubSim TIMEOUT 35)
