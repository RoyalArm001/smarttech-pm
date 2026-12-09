#!/bin/bash
set -euo pipefail
exec /bin/bash "$(dirname -- "$0")/dispatch.sh" daily-backup
