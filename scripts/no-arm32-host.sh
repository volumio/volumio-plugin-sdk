#!/usr/bin/env bash
# Fails the last armhf sandbox attempt: no host ran 32-bit ARM natively.
# Usage: scripts/no-arm32-host.sh <attempts> <cpu> [<cpu>...]   The CPUs are those the attempts landed on.
set -euo pipefail

attempts=${1:?attempts}
shift
cpus=$(printf '%s\n' "$@" | grep -v '^$' | paste -sd, - | sed 's/,/, /g' || true)
msg="no 32-bit ARM host after $attempts attempts (CPUs seen: ${cpus:-none})"
echo "::error::$msg"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  printf '### 32-bit ARM\n\n%s\n' "$msg" >> "$GITHUB_STEP_SUMMARY"
fi
exit 1
