#!/bin/bash
set -eu
exec /bin/bash "$(dirname -- "$0")/dispatch.sh" doctor
