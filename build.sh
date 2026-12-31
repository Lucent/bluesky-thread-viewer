#!/bin/sh
set -eu

# Invalidate only the account-fetch layer so every scripted build refreshes the
# public repository configured by BASE_ACCOUNT in .env.
export ARCHIVE_REFRESH
ARCHIVE_REFRESH="$(date -u +%Y%m%d%H%M%S)"
exec docker compose build "$@" app
