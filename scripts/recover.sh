#!/bin/bash
set -eu
[[ $# == 1 ]] || { echo "Usage: recover.sh VERIFIED_RELEASE_UUID" >&2; exit 2; }
exec /bin/bash "$(dirname -- "$0")/dispatch.sh" recover "$1"
