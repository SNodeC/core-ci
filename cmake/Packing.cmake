set(CPACK_PACKAGE_NAME "core-ci")
set(CPACK_PACKAGE_VENDOR "SNodeC")
set(CPACK_PACKAGE_VERSION "${PROJECT_VERSION}")
set(CPACK_PACKAGE_CONTACT "Volker Christian <me@vchrist.at>")
set(CPACK_PACKAGE_DESCRIPTION_SUMMARY "SNode.C package build orchestrator")
set(CPACK_VERBATIM_VARIABLES YES)
set(CPACK_STRIP_FILES YES)
# Shared parent directories must have the same modes across packages and
# builders.
set(CPACK_INSTALL_DEFAULT_DIRECTORY_PERMISSIONS
    OWNER_READ
    OWNER_WRITE
    OWNER_EXECUTE
    GROUP_READ
    GROUP_EXECUTE
    WORLD_READ
    WORLD_EXECUTE
)
set(CPACK_OUTPUT_FILE_PREFIX "${CMAKE_BINARY_DIR}/_packages")
set(CPACK_PACKAGING_INSTALL_PREFIX "${CMAKE_INSTALL_PREFIX}")
set(CPACK_DEBIAN_FILE_NAME DEB-DEFAULT)
set(CPACK_RPM_FILE_NAME RPM-DEFAULT)
set(CPACK_DEBIAN_PACKAGE_SHLIBDEPS ON)
set(CPACK_DEBIAN_PACKAGE_DEPENDS "systemd, init-system-helpers")
set(CPACK_RPM_PACKAGE_REQUIRES "systemd")
set(CPACK_DEBIAN_PACKAGE_CONTROL_STRICT_PERMISSION ON)
set(CPACK_RPM_PACKAGE_RELEASE 1)
set(CPACK_RPM_PACKAGE_RELEASE_DIST OFF)
set(CPACK_RPM_PACKAGE_RELOCATABLE OFF)
set(CPACK_SOURCE_IGNORE_FILES
    "/build[^/]*/;/checkouts/;/GitHubSim/;/.git/;/.qtcreator/;/.local-credentials/;/secrets/;~$"
)
set(CPACK_PROJECT_CONFIG_FILE "${PROJECT_SOURCE_DIR}/ci/package/config.cmake")
if(CORECI_WITH_SNODEC)
    configure_file(packaging/core-ci.service.in coreci.service @ONLY)
    install(FILES "${CMAKE_CURRENT_BINARY_DIR}/coreci.service"
            DESTINATION lib/systemd/system
    )
    install(
        FILES packaging/core-ci.sysusers.conf
        DESTINATION lib/sysusers.d
        RENAME core-ci.conf
    )
    install(FILES packaging/coreci.conf.example packaging/README.md
            DESTINATION ${CMAKE_INSTALL_DATAROOTDIR}/doc/core-ci
    )
    include(CPack)
endif()
