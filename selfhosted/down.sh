#!/usr/bin/env bash
# Stops the self-hosted stack. Pass -v to also delete its database volume and the local credentials.
set -euo pipefail
cd "$(dirname "$0")"
DOCKER="${DOCKER:-docker}"
$DOCKER compose -p expdrift-flagsmith -f docker-compose.yml down "$@"
if [ "${1:-}" = "-v" ]; then rm -rf .state; fi
