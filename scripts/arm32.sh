#!/usr/bin/env bash
# Makes sure this host runs 32-bit ARM (linux/arm/v7) containers. The armhf jobs run on a 64-bit ARM
# runner and run them natively, but some hosts behind that label cannot execute 32-bit ARM code: the
# first binary fails with "exec format error". Then this registers QEMU for arm and checks again.
# Usage: scripts/arm32.sh        SANDBOX_FORCE_QEMU=1 registers QEMU even on a host that runs it natively.
#        scripts/arm32.sh --check  only reports: writes native=true|false and cpu=<model> to $GITHUB_OUTPUT,
#                                  never registers QEMU, and exits 0. For jobs that cannot use QEMU.
# Prints the mode, native or qemu, and the CPU model to the step summary; exits 1 if armv7 cannot run.
set -euo pipefail

# Pinned by digest: bump them on purpose, never by accident.
CHECK_IMAGE=alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc
BINFMT_IMAGE=tonistiigi/binfmt:qemu-v9.2.2-52@sha256:1b804311fe87047a4c96d38b4b3ef6f62fca8cd125265917a9e3dc3c996c39e6

runs_arm32() { docker run --rm --platform linux/arm/v7 "$CHECK_IMAGE" true > /dev/null 2>&1; }

cpu=$( (grep -m1 -E 'model name|Model|Hardware' /proc/cpuinfo || lscpu | grep -m1 'Model name') 2> /dev/null | sed 's/^[^:]*:[[:space:]]*//' || true)
cpu=${cpu:-unknown}

if [ "${1:-}" = --check ]; then
  if [ -z "${SANDBOX_FORCE_NOT_NATIVE:-}" ] && runs_arm32; then native=true; else native=false; fi
  echo "linux/arm/v7 runs natively on this host: $native (CPU: $cpu)"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf 'native=%s\ncpu=%s\n' "$native" "$cpu" >> "$GITHUB_OUTPUT"
  fi
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    printf '### 32-bit ARM\n\nNative: **%s**. CPU: %s\n' "$native" "$cpu" >> "$GITHUB_STEP_SUMMARY"
  fi
  exit 0
fi

if [ "${SANDBOX_FORCE_QEMU:-}" = 1 ]; then
  mode=qemu
elif runs_arm32; then
  mode=native
else
  mode=qemu
fi

if [ "$mode" = qemu ]; then
  echo "Registering QEMU for arm" >&2
  docker run --privileged --rm "$BINFMT_IMAGE" --install arm >&2
  if ! runs_arm32; then
    echo "This host cannot run linux/arm/v7 containers, natively or with QEMU (CPU: $cpu)." >&2
    exit 1
  fi
fi

echo "linux/arm/v7 runs on this host: $mode (CPU: $cpu)"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  printf '### 32-bit ARM\n\nMode: **%s**. CPU: %s\n' "$mode" "$cpu" >> "$GITHUB_STEP_SUMMARY"
fi
