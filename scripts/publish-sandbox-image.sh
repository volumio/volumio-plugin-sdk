#!/usr/bin/env bash
# Builds the sandbox image for one architecture and pushes it to GHCR. Prints <image>@<digest>, the
# reference src/sandbox.js pins. Usage: TOKEN=<token with packages:write> scripts/publish-sandbox-image.sh armhf|amd64
set -euo pipefail

arch=${1:?Usage: $0 armhf|amd64}
: "${TOKEN:?TOKEN must hold a token that can write packages}"
version=$(sed -n 's/^VOLUMIO_VERSION=//p' "$(dirname "$0")/sandbox-image.sh")
image=ghcr.io/volumio/volumio-sandbox:$version-$arch

"$(dirname "$0")/sandbox-image.sh" "$arch" "$image" > /dev/null
printf '%s' "$TOKEN" | docker login ghcr.io -u "${GITHUB_ACTOR:-volumio}" --password-stdin > /dev/null
docker push -q "$image" > /dev/null
# RepoDigests names the repository only: keep the tag beside the digest, for whoever reads the pin.
digest=$(docker inspect --format '{{index .RepoDigests 0}}' "$image")
pinned=$image@${digest#*@}
echo "$pinned"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "\`$pinned\`" >> "$GITHUB_STEP_SUMMARY"; fi
