#!/usr/bin/env bash
# TEMP diagnostic, never merged.
set -uo pipefail
img=$(node -e "import('./sdk/src/sandbox.js').then(m=>console.log(m.sandboxImage('armhf')))")
echo "image $img"
start=$(date +%s)
docker run -d -t --name diag --hostname volumio --platform linux/arm/v7 --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock -p 127.0.0.1::3000 "$img" /sbin/init
for i in $(seq 1 24); do
  state=$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' diagiag)
  boot=$(timeout 20 docker exec diag systemctl is-system-running 2>&1 | head -1)
  api=$(timeout 20 docker exec diag curl -fsS localhost:3000/api/v1/getState 2>&1 | head -c 60)
  echo "t=$(( $(date +%s) - start ))s state=[$state] systemd=[$boot] api=[$api]"
  case $state in exited*) break ;; esac
  case $api in \{*) break ;; esac
  [ $((i % 6)) = 0 ] && docker logs diag 2>&1 | tail -5
  sleep 5
done
docker logs diag 2>&1 | tail -40
