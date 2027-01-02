cmake_minimum_required(VERSION 3.20)
include(cmake/Version.cmake)
project(
    coreci
    VERSION ${RELEASE_VERSION}
    LANGUAGES CXX
)
include(GNUInstallDirs)

option(CORECI_WITH_SNODEC "Build SNode.C adapters" OFF)
option(BUILD_GITHUBSIM "Build the local GitHub simulator and its tests" OFF)
option(BUILD_PACKAGING_TESTS "Build functional tests for distribution packages"
       OFF
)
option(BUILD_DEVELOPMENT_TESTS
       "Build additional development and qualification tests" OFF
)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
if(CMAKE_CXX_INCLUDE_WHAT_YOU_USE)
    list(APPEND CMAKE_CXX_INCLUDE_WHAT_YOU_USE -Xiwyu
         "--mapping_file=${CMAKE_CURRENT_SOURCE_DIR}/cmake/iwyu.imp"
    )
endif()
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
find_package(nlohmann_json REQUIRED)
find_package(OpenSSL REQUIRED)
find_package(ZLIB REQUIRED)
find_package(Python3 REQUIRED COMPONENTS Interpreter)
file(MAKE_DIRECTORY ${CMAKE_CURRENT_BINARY_DIR}/generated)
set_property(
    DIRECTORY
    APPEND
    PROPERTY CMAKE_CONFIGURE_DEPENDS adapters/mariadb/Schema.sql
             adapters/mariadb/rows.py
)
file(READ adapters/mariadb/Schema.sql CORECI_SCHEMA)
configure_file(adapters/mariadb/Schema.h.in generated/Schema.h @ONLY)
execute_process(
    COMMAND
        ${Python3_EXECUTABLE}
        ${CMAKE_CURRENT_SOURCE_DIR}/adapters/mariadb/rows.py
        ${CMAKE_CURRENT_SOURCE_DIR}/adapters/mariadb/Schema.sql
        ${CMAKE_CURRENT_BINARY_DIR}/generated/Rows.h COMMAND_ERROR_IS_FATAL ANY
)
enable_testing()

add_library(
    coreci_core core/Model.cpp core/Version.cpp core/Scheduler.cpp
                core/Retention.cpp core/Badge.cpp core/Waves.cpp
)
target_include_directories(
    coreci_core PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}
                       ${CMAKE_CURRENT_BINARY_DIR}/generated
)
target_compile_options(coreci_core PUBLIC -Wall -Wextra -Wpedantic -Werror)
target_link_libraries(
    coreci_core PUBLIC nlohmann_json::nlohmann_json OpenSSL::Crypto
)
add_library(coreci_persistence persistence/StateSql.cpp)
target_link_libraries(coreci_persistence PUBLIC coreci_core)

if(CORECI_WITH_SNODEC)
    find_package(
        snodec 7.0.0 REQUIRED
        COMPONENTS db-mariadb http-client net-in-stream-tls
                   http-server-express-tls-in
    )
    find_package(snodec-auth 2.3.0 REQUIRED)
    add_library(
        coreci_github
        adapters/github/Protocol.cpp adapters/github/HttpClient.cpp
        adapters/github/Declarations.cpp adapters/github/AppToken.cpp
    )
    target_link_libraries(
        coreci_github PUBLIC coreci_core snodec::http-client
                             snodec::net-in-stream-tls OpenSSL::SSL
    )

    add_library(coreci_mariadb adapters/mariadb/MariaDBStateStore.cpp)
    target_include_directories(
        coreci_mariadb PRIVATE ${CMAKE_CURRENT_BINARY_DIR}/generated
    )
    target_link_libraries(
        coreci_mariadb PUBLIC coreci_persistence snodec::db-mariadb
    )
    add_library(
        coreci_app persistence/StateSession.cpp app/App.cpp app/Config.cpp
                   app/ApiRouter.cpp app/WebhookRouter.cpp app/Dashboard.cpp
    )
    target_compile_definitions(
        coreci_app
        PRIVATE
            CORECI_RELEASE_VERSION="${PROJECT_VERSION}"
            CORECI_DASHBOARD_DIR="${CMAKE_INSTALL_FULL_DATADIR}/core-ci/dashboard"
    )
    target_include_directories(
        coreci_app PRIVATE ${CMAKE_CURRENT_BINARY_DIR}/generated
    )
    target_link_libraries(
        coreci_app
        PUBLIC ZLIB::ZLIB coreci_github coreci_mariadb
               snodec::http-server-express-tls-in snodec-auth::auth-client
    )
    add_executable(core-ci app/main.cpp)
    target_link_libraries(core-ci PRIVATE coreci_app)
    install(TARGETS core-ci RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
    install(
        FILES app/dashboard/index.html
              app/dashboard/style.css
              app/dashboard/rows.js
              app/dashboard/app.js
              app/dashboard/timeline.js
              app/dashboard/geist-latin.woff2
              app/dashboard/Geist-OFL.txt
        DESTINATION ${CMAKE_INSTALL_DATADIR}/core-ci/dashboard
    )
    install(FILES adapters/mariadb/Schema.sql
            DESTINATION ${CMAKE_INSTALL_DATADIR}/core-ci
    )
endif()

if(BUILD_GITHUBSIM)
    add_subdirectory(GitHubSim)
endif()

if(BUILD_DEVELOPMENT_TESTS)
    add_test(NAME Y_SchemaRows
             COMMAND ${Python3_EXECUTABLE} -B
                     ${CMAKE_CURRENT_SOURCE_DIR}/tests/schema_rows.py
    )
    if(CORECI_WITH_SNODEC)
        find_program(NODE_EXECUTABLE node)
    endif()
endif()

# The dashboard forecast also uses SchedulerTests as its scenario driver.
if(BUILD_PACKAGING_TESTS
   OR (BUILD_DEVELOPMENT_TESTS
       AND CORECI_WITH_SNODEC
       AND NODE_EXECUTABLE)
)
    add_executable(SchedulerTests tests/SchedulerTests.cpp)
    target_link_libraries(SchedulerTests PRIVATE coreci_persistence)
endif()

if(BUILD_PACKAGING_TESTS)
    add_test(NAME SchedulerTests COMMAND SchedulerTests)
    add_test(NAME Package_Upgrade
             COMMAND sh ${CMAKE_CURRENT_SOURCE_DIR}/tests/package_upgrade.sh
                     ${CMAKE_CURRENT_SOURCE_DIR}/ci/package/postinst
    )
    add_test(NAME Y_SchemaDialect
             COMMAND ${Python3_EXECUTABLE}
                     ${CMAKE_CURRENT_SOURCE_DIR}/tests/schema_dialect.py
    )
    if(CORECI_WITH_SNODEC)
        foreach(scenario A_WebhookHmac A_CallbackHmac A_TagPages A_AppToken)
            add_executable(${scenario} tests/${scenario}.cpp)
            target_link_libraries(${scenario} PRIVATE coreci_github)
            add_test(NAME ${scenario} COMMAND ${scenario})
            set_tests_properties(${scenario} PROPERTIES LABELS adapters)
        endforeach()
    endif()
endif()

if(BUILD_DEVELOPMENT_TESTS AND CORECI_WITH_SNODEC)
    find_package(PkgConfig REQUIRED)
    pkg_check_modules(BENCH_MARIADB REQUIRED IMPORTED_TARGET libmariadb)
    add_executable(
        transition_bench EXCLUDE_FROM_ALL tests/transition_bench.cpp
                                          tests/bench_alloc.cpp
    )
    target_link_libraries(
        transition_bench PRIVATE coreci_persistence PkgConfig::BENCH_MARIADB
    )
    add_library(coreci-test-clock SHARED tests/dashboard/Clock.cpp)
    # The loader calls the clock interposer before the sanitizer runtime
    # initializes.
    target_compile_options(coreci-test-clock PRIVATE -fno-sanitize=all)
    add_executable(wave_payloads EXCLUDE_FROM_ALL tests/wave_payloads.cpp)
    target_link_libraries(wave_payloads PRIVATE coreci_mariadb)
    add_executable(
        coreci-test-apply-failure app/main.cpp tests/apply_failure.cpp
    )
    target_link_libraries(coreci-test-apply-failure PRIVATE coreci_app)
    target_link_options(
        coreci-test-apply-failure PRIVATE
        "LINKER:--wrap=_ZN6coreci7Changes5applyERNS_5StateE"
    )

    add_test(
        NAME A_SlimSource
        COMMAND
            ${Python3_EXECUTABLE}
            ${CMAKE_CURRENT_SOURCE_DIR}/tests/slim_source.py
            $<TARGET_FILE:core-ci>
    )
    set_tests_properties(A_SlimSource PROPERTIES LABELS adapters)
    add_test(NAME Y_RevisionFloors
             COMMAND ${Python3_EXECUTABLE}
                     ${CMAKE_CURRENT_SOURCE_DIR}/tests/revision_floor.py --test
    )
    add_test(
        NAME Y_WavesHistory
        COMMAND
            ${Python3_EXECUTABLE}
            ${CMAKE_CURRENT_SOURCE_DIR}/tests/waves_history.py
            ${CMAKE_BINARY_DIR}
    )
    set_tests_properties(
        Y_WavesHistory PROPERTIES LABELS "integration;mariadb" TIMEOUT 150
                                  ENVIRONMENT "PYTHONDONTWRITEBYTECODE=1"
    )
    add_test(
        NAME Y_WaveControls
        COMMAND
            ${Python3_EXECUTABLE}
            ${CMAKE_CURRENT_SOURCE_DIR}/tests/wave_controls.py
            ${CMAKE_BINARY_DIR}
    )
    set_tests_properties(
        Y_WaveControls PROPERTIES LABELS "integration;mariadb" TIMEOUT 150
                                  ENVIRONMENT "PYTHONDONTWRITEBYTECODE=1"
    )
    foreach(scenario IN ITEMS order tls)
        add_test(
            NAME Y_Discovery_${scenario}
            COMMAND
                ${Python3_EXECUTABLE}
                ${CMAKE_CURRENT_SOURCE_DIR}/tests/discovery_${scenario}.py
                ${CMAKE_BINARY_DIR}
        )
        set_tests_properties(
            Y_Discovery_${scenario}
            PROPERTIES LABELS "integration;mariadb" TIMEOUT 150 ENVIRONMENT
                       "PYTHONDONTWRITEBYTECODE=1"
        )
    endforeach()
    find_program(CHROME_BROWSER NAMES google-chrome chromium chromium-browser)
    add_test(NAME Y_API_examples
             COMMAND ${Python3_EXECUTABLE}
                     ${CMAKE_CURRENT_SOURCE_DIR}/tests/dashboard_examples.py
    )
    set(api_cases
        routing
        controls
        recovery
        conflict
        invalid
        retry
        writer
        provenance
        wire
        shared
        late
        retirement
        mixed
        successor
        policies
    )
    if(NODE_EXECUTABLE)
        list(APPEND api_cases precision)
        add_test(
            NAME Y_API_reader
            COMMAND ${NODE_EXECUTABLE}
                    ${CMAKE_CURRENT_SOURCE_DIR}/tests/dashboard/contract.mjs
        )
        add_test(
            NAME Y_API_forecast
            COMMAND
                ${NODE_EXECUTABLE}
                ${CMAKE_CURRENT_SOURCE_DIR}/tests/dashboard/forecast.mjs
                $<TARGET_FILE:SchedulerTests>
        )
        if(CHROME_BROWSER)
            list(APPEND api_cases loss)
            add_test(
                NAME Y_OperatorBrowser
                COMMAND
                    ${NODE_EXECUTABLE}
                    ${CMAKE_CURRENT_SOURCE_DIR}/tests/dashboard/operator_browser.mjs
            )
            add_test(
                NAME Y_DispatchBrowser
                COMMAND ${NODE_EXECUTABLE}
                        ${CMAKE_CURRENT_SOURCE_DIR}/tests/dashboard/dispatch.mjs
            )
            set_tests_properties(
                Y_OperatorBrowser Y_DispatchBrowser
                PROPERTIES
                    LABELS "browser" TIMEOUT 90 ENVIRONMENT
                    "CHROME_BIN=${CHROME_BROWSER};TMPDIR=${CMAKE_BINARY_DIR}"
            )
        endif()
    endif()
    set(CORECI_TEST_PREVIOUS_BUILD
        ""
        CACHE PATH "Optional earlier daemon for disposable upgrade checks"
    )
    if(CORECI_TEST_PREVIOUS_BUILD)
        list(APPEND api_cases upgrade)
    endif()
    foreach(scenario IN LISTS api_cases)
        add_test(
            NAME Y_API_${scenario}
            COMMAND
                ${Python3_EXECUTABLE}
                ${CMAKE_CURRENT_SOURCE_DIR}/tests/dashboard_contract.py
                ${CMAKE_BINARY_DIR} ${scenario}
        )
        set_tests_properties(
            Y_API_${scenario}
            PROPERTIES LABELS "integration;mariadb" TIMEOUT 150 ENVIRONMENT
                       "PYTHONDONTWRITEBYTECODE=1;CHROME_BIN=${CHROME_BROWSER}"
        )
    endforeach()
    if(CORECI_TEST_PREVIOUS_BUILD)
        set_property(
            TEST Y_API_upgrade
            APPEND
            PROPERTY ENVIRONMENT
                     "CORECI_TEST_PREVIOUS_BUILD=${CORECI_TEST_PREVIOUS_BUILD}"
        )
    endif()
    set(qualification
        closure
        hooks
        repair
        paused_repair
        canceled_repair
        causes
        actors
        dependencies
        exclusions
        oversized
        migration
        utf8
        transition_loss
        verification
        cutover
        legacy_writer
        unknown_shape
        verification_retry
    )
    if(NODE_EXECUTABLE)
        set_property(
            TEST Y_API_wire
            APPEND
            PROPERTY ENVIRONMENT "CORECI_READER_NODE=${NODE_EXECUTABLE}"
        )
        list(APPEND qualification independent independent_cold
             independent_empty explicit
        )
        if(CHROME_BROWSER)
            list(APPEND qualification command_browser)
        endif()
    endif()
    foreach(scenario IN LISTS qualification)
        add_test(
            NAME Y_API_${scenario}
            COMMAND
                ${Python3_EXECUTABLE}
                ${CMAKE_CURRENT_SOURCE_DIR}/tests/dashboard_qualification.py
                ${CMAKE_BINARY_DIR} ${scenario}
        )
        set_tests_properties(
            Y_API_${scenario}
            PROPERTIES LABELS "integration;mariadb" TIMEOUT 300 ENVIRONMENT
                       "PYTHONDONTWRITEBYTECODE=1;CHROME_BIN=${CHROME_BROWSER}"
        )
    endforeach()
    if(CHROME_BROWSER)
        add_test(
            NAME Y_WaveControlsBrowser
            COMMAND
                ${Python3_EXECUTABLE}
                ${CMAKE_CURRENT_SOURCE_DIR}/tests/wave_controls.py
                ${CMAKE_BINARY_DIR} --browser
        )
        set_tests_properties(
            Y_WaveControlsBrowser
            PROPERTIES LABELS "integration;mariadb;browser" TIMEOUT 100
                       ENVIRONMENT
                       "PYTHONDONTWRITEBYTECODE=1;CHROME_BIN=${CHROME_BROWSER}"
        )
        add_test(
            NAME Y_WavesBrowser
            COMMAND
                ${Python3_EXECUTABLE}
                ${CMAKE_CURRENT_SOURCE_DIR}/tests/waves_browser.py
                ${CMAKE_BINARY_DIR}
        )
        set_tests_properties(
            Y_WavesBrowser
            PROPERTIES LABELS "integration;mariadb;browser" TIMEOUT 360
                       ENVIRONMENT
                       "PYTHONDONTWRITEBYTECODE=1;CHROME_BIN=${CHROME_BROWSER}"
        )
    endif()
    set(http_cases
        Http
        Http_Dashboard
        Http_Auth
        ListenerRecovery
        ClaimDeadline
        DispatchTitles
        DashboardGuidance
        Http_StreamResume
        Http_StreamRows
        Http_SseCoalescing
        Http_SseUnchangedRun
        Http_SseExpiry
        Http_SseRevocation
        Http_SseKeepalive
        Http_Recovery
        Http_Dispatch_4xx
        Http_Dispatch_5xx
        Http_Dispatch_Connection
        Http_Claimed_Cancel
        Http_Kill_Pending
        Http_Kill_Sent
        Http_Kill_Claimed
        Http_Pagination
        Http_Rerun
        Http_CatalogWaves
        Http_WaveUpgrade
        Http_Report_Size
        Http_Apply_Recovery
        Http_Atomic_Publication
        Http_Publish_Pending
        Http_Repository_Policy
        Http_Restore
    )
    foreach(mode IN LISTS http_cases)
        add_test(
            NAME Y_${mode}
            COMMAND
                ${Python3_EXECUTABLE}
                ${CMAKE_CURRENT_SOURCE_DIR}/tests/scheduler_http.py
                ${CMAKE_BINARY_DIR} ${mode}
        )
    endforeach()
    list(TRANSFORM http_cases PREPEND Y_)
    set_tests_properties(
        Y_RevisionFloors ${http_cases}
        PROPERTIES LABELS "integration;mariadb" TIMEOUT 150 ENVIRONMENT
                   "PYTHONDONTWRITEBYTECODE=1"
    )
endif()
# Explicit discovery stays within owned source directories.
file(
    GLOB_RECURSE
    CORECI_FORMAT_SOURCES
    CONFIGURE_DEPENDS
    core/*.h
    core/*.cpp
    persistence/*.h
    persistence/*.cpp
    adapters/github/*.h
    adapters/github/*.cpp
    app/*.h
    app/*.cpp
    adapters/mariadb/*.h
    adapters/mariadb/*.cpp
    tests/*.h
    tests/*.cpp
    GitHubSim/src/*.h
    GitHubSim/src/*.cpp
)
find_program(CLANG_FORMAT clang-format)
find_program(CMAKE_FORMAT cmake-format)
if(CLANG_FORMAT AND CMAKE_FORMAT)
    file(GLOB CORECI_FORMAT_CMAKE CONFIGURE_DEPENDS
         "${CMAKE_CURRENT_SOURCE_DIR}/cmake/*.cmake"
         "${CMAKE_CURRENT_SOURCE_DIR}/GitHubSim/CMakeLists.txt"
    )
    add_custom_target(
        format
        COMMAND ${CLANG_FORMAT} -i ${CORECI_FORMAT_SOURCES}
        COMMAND ${CMAKE_FORMAT} -i ${CMAKE_CURRENT_SOURCE_DIR}/CMakeLists.txt
                ${CORECI_FORMAT_CMAKE}
    )
    add_custom_target(
        format-check
        COMMAND ${CLANG_FORMAT} --dry-run --Werror ${CORECI_FORMAT_SOURCES}
        COMMAND
            ${CMAKE_FORMAT} --check ${CMAKE_CURRENT_SOURCE_DIR}/CMakeLists.txt
            ${CORECI_FORMAT_CMAKE}
    )
endif()
include(cmake/Packing.cmake)
find_program(CLANG_TIDY clang-tidy)
if(CLANG_TIDY)
    if(TARGET githubsim)
        get_target_property(GITHUBSIM_SOURCES githubsim SOURCES)
        list(TRANSFORM GITHUBSIM_SOURCES
             PREPEND "${CMAKE_CURRENT_SOURCE_DIR}/GitHubSim/"
        )
    endif()
    add_custom_target(
        analyze
        COMMAND
            ${CLANG_TIDY} -p ${CMAKE_BINARY_DIR}
            ${CMAKE_CURRENT_SOURCE_DIR}/core/Version.cpp
            ${CMAKE_CURRENT_SOURCE_DIR}/core/Scheduler.cpp
            ${CMAKE_CURRENT_SOURCE_DIR}/core/Retention.cpp
            ${CMAKE_CURRENT_SOURCE_DIR}/core/Badge.cpp
            ${CMAKE_CURRENT_SOURCE_DIR}/persistence/StateSession.cpp
            ${CMAKE_CURRENT_SOURCE_DIR}/persistence/StateSql.cpp
            ${GITHUBSIM_SOURCES}
    )
endif()
