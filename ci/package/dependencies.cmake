# The IDP client is linked statically. Only SNode.C has runtime libraries.
if(DEFINED ENV{DEPENDENCIES_JSON})
    set(dependencies "$ENV{DEPENDENCIES_JSON}")
    string(JSON count LENGTH "${dependencies}")
    if(NOT count EQUAL 2)
        message(FATAL_ERROR "Expected two resolved dependencies")
    endif()
    foreach(index RANGE 0 1)
        string(JSON package GET "${dependencies}" ${index} package)
        string(JSON version GET "${dependencies}" ${index} version)
        string(JSON revision GET "${dependencies}" ${index} revision)
        list(APPEND producers "${package}")
        if(package STREQUAL "snodec")
            set(release "${version}-${revision}")
        endif()
    endforeach()
    list(SORT producers)
    if(NOT producers STREQUAL "snodec;snodec-idp")
        message(
            FATAL_ERROR "Expected resolved snodec and snodec-idp dependencies"
        )
    endif()
    if(CPACK_GENERATOR STREQUAL "DEB")
        string(JSON suffix GET "$ENV{TARGET_JSON}" codename)
        set(bound " (= ${release}~${suffix})")
    else()
        string(JSON suffix GET "$ENV{TARGET_JSON}" disttag)
        set(bound " = ${release}.${suffix}")
    endif()
endif()

# Debian's packaged SDK supplies exact shlibs records. RPM only supplies
# SONAMEs, and local builds may use an unpackaged SDK.
if(CPACK_GENERATOR STREQUAL "DEB")
    set(variable CPACK_DEBIAN_PACKAGE_DEPENDS)
    execute_process(
        COMMAND dpkg-query -W "-f=\${db:Status-Status}" snodec-core
        OUTPUT_VARIABLE db_status
        ERROR_QUIET
    )
else()
    set(variable CPACK_RPM_PACKAGE_REQUIRES)
endif()
if(NOT db_status STREQUAL "installed")
    execute_process(
        COMMAND
            env LC_ALL=C readelf -d
            "${CPACK_TEMPORARY_DIRECTORY}${CPACK_PACKAGING_INSTALL_PREFIX}/bin/core-ci"
        OUTPUT_VARIABLE dynamic COMMAND_ERROR_IS_FATAL ANY
    )
    string(REGEX MATCHALL
                 "Shared library: \\[libsnodec-[a-z0-9-]+[.]so[.0-9]+\\]"
                 required "${dynamic}"
    )
    list(TRANSFORM required REPLACE ".*lib(snodec-[a-z0-9-]+)[.]so.*"
                                    "\\1${bound}"
    )
    foreach(name IN LISTS required)
        string(APPEND ${variable} ", ${name}")
    endforeach()
endif()
