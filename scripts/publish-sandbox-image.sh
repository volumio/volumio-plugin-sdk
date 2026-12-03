#!/usr/bin/env bash
# Names and pushes the sandbox image on GHCR, in two steps so that the build never sees the token:
#   scripts/publish-sandbox-image.sh --ref armhf|amd64    prints ghcr.io/volumio/volumio-sandbox:<version>-<arch>
#   TOKEN=<packages:write> scripts/publish-sandbox-image.sh --push <image>
#                                                         pushes it; prints <image>@<digest>, the pin for src/sandbox.js
set -euo pipefail

case ${1:-} in
  --ref)
    arch=${2:?Usage: $0 --ref armhf|amd64}
    version=$(sed -n 's/^VOLUMIO_VERSION=//p' "$(dirname "$0")/sandbox-image.sh")
    echo "ghcr.io/volumio/volumio-sandbox:$version-$arch" ;;
  --push)
    image=${2:?Usage: $0 --push <image>}
    : "${TOKEN:?TOKEN must hold a token that can write packages}"
    printf '%s' "$TOKEN" | docker login ghcr.io -u "${GITHUB_ACTOR:-volumio}" --password-stdin > /dev/null
    docker push -q "$image" > /dev/null
    # RepoDigests names the repository only: keep the tag beside the digest, for whoever reads the pin.
    digest=$(docker inspect --format '{{index .RepoDigests 0}}' "$image")
    pinned=$image@${digest#*@}
    echo "$pinned"
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "\`$pinned\`" >> "$GITHUB_STEP_SUMMARY"; fi ;;
  *) echo "Usage: $0 --ref armhf|amd64 | --push <image>" >&2; exit 2 ;;
esac
