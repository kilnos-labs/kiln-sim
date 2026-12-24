#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# HelixScreen as Kiln OS builds it, for the "Kiln OS" screens (docker-
# compose.yml's helix-kiln-*): the version Kiln pins (its buildroot/
# package/helixscreen/helixscreen.mk), with the patches its printers'
# images apply, in Buildroot's order (patch -p1, by name), built with
# Kiln's options for x86_64 Linux (HelixScreen's SDL desktop build), then
# put in place of the stock release in Preston's home-server image:
#
#   kiln-sim/helixscreen-homeserver:kiln-flsun  the FLSun T1's and V400's
#                                               (patches/shared)
#   kiln-sim/helixscreen-homeserver:kiln-c5     the Creator 5's (patches/
#                                               shared, then creator5)
#
# The build runs in HelixScreen's own x86 toolchain image (docker/
# Dockerfile.x86, built once); about an hour on 4 cores the first time.
#
# usage: server/helix-vendored.sh <Kiln OS tree> [flsun|c5]...
#        (default: both)   WORK=<folder> (default ~/.cache/kiln-sim-helix)
#        CPUS=<n> (default 4)
set -euo pipefail
KILN=$(cd "$1" && pwd); shift
TAGS=${*:-flsun c5}
WORK=${WORK:-$HOME/.cache/kiln-sim-helix}
CPUS=${CPUS:-4}
MK=$KILN/buildroot/package/helixscreen/helixscreen.mk
PATCHES=$KILN/buildroot/patches
VERSION=$(sed -n 's/^HELIXSCREEN_VERSION *= *//p' "$MK")
SITE=$(sed -n 's/^HELIXSCREEN_SITE *= *//p' "$MK")
BASE_IMAGE=ghcr.io/prestonbrown/helixscreen-homeserver:${VERSION#v}
mkdir -p "$WORK"
cd "$WORK"

if [ ! -d helixscreen ]; then
    git clone --filter=blob:none "$SITE" helixscreen
fi
git -C helixscreen fetch -q --tags origin
git -C helixscreen checkout -q "$VERSION"
git -C helixscreen submodule update -q --init --recursive

# the toolchain image has no zip (the release package's last step)
cat > zip <<'EOF'
#!/bin/sh
# zip -qr <out.zip> . : Python writes it
shift
exec python3 -c 'import os, sys, zipfile
z = zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED)
for root, dirs, files in os.walk("."):
    for n in files:
        p = os.path.join(root, n)
        z.write(p, os.path.relpath(p, "."))
z.close()' "$1"
EOF
chmod +x zip

docker image inspect helixscreen/toolchain-x86 >/dev/null 2>&1 ||
    docker build -q -t helixscreen/toolchain-x86 -f helixscreen/docker/Dockerfile.x86 helixscreen/docker

# Kiln OS's build options (helixscreen.mk): a packaging build without
# crash uploads, the remote-control server or mock backends. The desktop
# release asserts the features a public release has (diagnostic
# uploads among them): not this one.
OPTS="PLATFORM_TARGET=x86-desktop SKIP_OPTIONAL_DEPS=1 HELIX_PACKAGING=1 ENABLE_DIAGNOSTIC_UPLOADS=no ENABLE_REMOTE_CONTROL=no ENABLE_MOCKS=no"

for TAG in $TAGS; do
    case $TAG in
        flsun) DIRS="$PATCHES/shared/helixscreen" ;;
        c5) DIRS="$PATCHES/shared/helixscreen $PATCHES/creator5/helixscreen" ;;
        *) echo "unknown: $TAG (flsun or c5)" >&2; exit 1 ;;
    esac
    SRC=src-$TAG
    rm -rf "$SRC"
    cp -a helixscreen "$SRC"
    n=0
    for d in $DIRS; do
        for p in $(ls "$d"/*.patch | sort); do
            patch -d "$SRC" -p1 -s --no-backup-if-mismatch < "$p" || { echo "FAILED: $p" >&2; exit 1; }
            n=$((n + 1))
        done
    done
    echo "$TAG: HelixScreen $VERSION, $n patches"
    mkdir -p "$SRC/.kiln-bin" && cp zip "$SRC/.kiln-bin/zip"
    docker run --rm --cpus "$CPUS" --user "$(id -u):$(id -g)" -v "$PWD/$SRC":/src -w /src \
        -e HOME=/tmp helixscreen/toolchain-x86 bash -c "
        make $OPTS -j$CPUS &&
        PATH=/src/.kiln-bin:\$PATH make $OPTS release-assert-features= release-x86-desktop &&
        rm -rf releases/helixscreen && mkdir -p releases/helixscreen &&
        cd releases/helixscreen && python3 -m zipfile -e ../helixscreen-x86-desktop.zip . && chmod +x bin/* &&
        strip --strip-unneeded bin/helix-screen"
    cat > "$SRC/Dockerfile.kiln-homeserver" <<DOCKER
FROM $BASE_IMAGE
USER root
RUN rm -rf /opt/helixscreen/bin /opt/helixscreen/ui_xml /opt/helixscreen/assets /opt/helixscreen/config /opt/helixscreen/scripts
COPY --chown=helix:helix releases/helixscreen/ /opt/helixscreen/
USER helix
DOCKER
    docker build -q -t "kiln-sim/helixscreen-homeserver:kiln-$TAG" -f "$SRC/Dockerfile.kiln-homeserver" "$SRC"
    echo "image: kiln-sim/helixscreen-homeserver:kiln-$TAG"
done
