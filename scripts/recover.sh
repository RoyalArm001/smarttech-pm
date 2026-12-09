#!/bin/bash
# Restore a missing active.json. Without an argument the worker selects the last healthy release
# (shared/active.json) or the newest retained release that passes SHA-256 file verification,
# the migration ledger check and the live schema check. Data, .env and keys are never modified.
set -eu
[[ $# -le 1 ]] || { echo "Usage: recover.sh [VERIFIED_RELEASE_UUID]" >&2; exit 2; }
exec /bin/bash "$(dirname -- "$0")/dispatch.sh" recover "${1:-}"
