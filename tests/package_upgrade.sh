#!/bin/sh
# Exercise the packaged maintainer script without touching the host service manager.
set -eu
script=$1
run_case() (
    has_systemd=$1 active=$2 expected=$3
    shift 3
    observed=$(
        # The shell's test builtin still handles all package arguments normally.
        # Supply the fixture's /run/systemd/system check inside the isolated shell.
        alias '[=test_condition' systemd-sysusers=sysusers_call deb-systemd-invoke=invoke_call
        test_condition() {
            if test "$1" = -d && test "$2" = /run/systemd/system; then
                test "$has_systemd" = yes
            else
                command '[' "$@"
            fi
        }
        sysusers_call() { echo "sysusers $*"; }
        systemctl() {
            echo "systemctl $*"
            case "$*" in
                daemon-reload) return 0 ;;
                'is-active --quiet coreci.service') test "$active" = yes ;;
                *) exit 89 ;;
            esac
        }
        invoke_call() { echo "deb-systemd-invoke $*"; }
        . "$script"
    )
    if test "$observed" != "$expected"; then
        printf 'postinst %s produced\n%s\nexpected\n%s\n' "$*" "$observed" "$expected" >&2
        exit 1
    fi
)
sysusers='sysusers /usr/lib/sysusers.d/core-ci.conf'
reload="$sysusers
systemctl daemon-reload"
probe="$reload
systemctl is-active --quiet coreci.service"
run_case yes yes "$probe
deb-systemd-invoke restart coreci.service" configure '2.0.2-1~trixie'
run_case yes no "$probe" configure '2.0.2-1~trixie'
run_case yes no "$reload" configure
run_case yes yes "$reload" abort-upgrade '2.0.2-1~trixie'
run_case yes yes "$reload" 2
run_case no yes "$sysusers" configure '2.0.2-1~trixie'
