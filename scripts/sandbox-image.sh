#!/usr/bin/env bash
# Builds the sandbox image: the root filesystem of a Volumio V4 release, imported into Docker and
# ready to boot with systemd. Usage: scripts/sandbox-image.sh <amd64|armhf> [tag]
# Needs only Docker: download, checks and extraction run in a pinned Debian container.
# The work happens in a Docker volume: case-sensitive on macOS too (the rootfs has names that
# differ only by case), and nothing root-owned is left on the host. Peak use is about 13 GB.
# ponytail: digs the rootfs out of the release image. Upgrade path: volumio-os publishes
# volumio-sandbox:<version>-<arch> at each release and this becomes a docker pull.
set -euo pipefail

# The release the sandbox runs, pinned with its sha256: bump it on purpose, never by accident.
VOLUMIO_VERSION=4.245
TOOLS_IMAGE=debian:bookworm-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc

arch=${1:-}
case $arch in
  amd64)
    platform=linux/amd64
    url=https://updates2.volumio.org/x86_amd64/volumio/4.245/Volumio-4.245-2026-11-06-x86_amd64.zip
    sha256=d9d101c738bdeeb60910c33949b7925e10b2458ccf283e819afef9ae841f8ff3 ;;
  armhf)
    platform=linux/arm/v7
    url=https://updates2.volumio.org/pi/volumio/4.245/Volumio-4.245-2026-11-06-pi.zip
    sha256=ea877655619d52b87684f1f9be327cdd7731b898e8f192e8d646c4f5ea72e469 ;;
  *) echo "Usage: $0 <amd64|armhf> [tag]" >&2; exit 2 ;;
esac
tag=${2:-volumio-sandbox:$VOLUMIO_VERSION-$arch}
work=$(docker volume create)
trap 'docker volume rm "$work" > /dev/null' EXIT

# The tools run on the host's own architecture: they only read the image, they run nothing in it.
docker run --rm -v "$work:/work" -e URL="$url" -e SHA256="$sha256" -e VOLUMIO_VERSION="$VOLUMIO_VERSION" \
  "$TOOLS_IMAGE" bash -euo pipefail -c '
    apt-get update -qq && apt-get install -y -qq curl ca-certificates unzip fdisk e2fsprogs jq squashfs-tools > /dev/null
    cd /work
    curl -fsSL -o image.zip "$URL"
    echo "$SHA256  image.zip" | sha256sum -c --quiet -
    unzip -q -p image.zip "*.img" > disk.img
    rm image.zip
    # volumio_current.sqsh sits on one of the partitions (images on x86, imgpart on the Pi): try each.
    for part in $(sfdisk -J disk.img | jq -r ".partitiontable.partitions[] | \"\(.start):\(.size)\""); do
      dd if=disk.img of=part.img bs=4M iflag=skip_bytes,count_bytes \
        skip=$(( ${part%%:*} * 512 )) count=$(( ${part##*:} * 512 )) status=none
      debugfs -R "dump /volumio_current.sqsh volumio_current.sqsh" part.img 2> /dev/null || true
      [ -s volumio_current.sqsh ] && break
      rm -f volumio_current.sqsh
    done
    rm -f disk.img part.img
    [ -s volumio_current.sqsh ] || { echo "no partition holds volumio_current.sqsh" >&2; exit 1; }
    unsquashfs -q -n -d rootfs volumio_current.sqsh
    rm volumio_current.sqsh
    version=$(sed -n "s/^VOLUMIO_VERSION=\"\{0,1\}\([^\"]*\)\"\{0,1\}$/\1/p" rootfs/etc/os-release)
    [ "$version" = "$VOLUMIO_VERSION" ] || { echo "rootfs is $version, expected $VOLUMIO_VERSION" >&2; exit 1; }
    # A container has no disks: a mount by UUID fails local-fs.target and sends systemd to
    # emergency mode, so the backend never starts. Keep only the tmpfs and proc lines.
    sed -i -E "/^(UUID|LABEL|PARTUUID|\/dev)/d" rootfs/etc/fstab
    # udev in a container never sees eth0: without this the boot waits 90 s for it.
    ln -sf /dev/null "rootfs/etc/systemd/system/ifup@eth0.service"'

docker run --rm -v "$work:/work" "$TOOLS_IMAGE" \
  bash -euo pipefail -c 'tar -C /work/rootfs --numeric-owner -cf - .' |
  docker import --platform "$platform" \
    --change 'ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' \
    --change "LABEL org.volumio.version=$VOLUMIO_VERSION" \
    --change 'CMD ["/sbin/init"]' \
    - "$tag" > /dev/null

# Smoke check: the backend and its Node are where the plugin manager expects them.
docker run --rm --platform "$platform" "$tag" sh -c 'test -f /volumio/index.js && node --version' > /dev/null
echo "$tag"
