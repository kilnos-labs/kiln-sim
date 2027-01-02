#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# The Snapmaker U1 for ?engine=klipper, all from Snapmaker's published
# Klipper source (https://github.com/Snapmaker/u1-klipper, GPLv3), at the
# release KLIPPER_REV. Nothing in it is from the printer's own firmware
# file. Goes to src/u1/, which is committed: kilnos.org and a fresh clone
# run it.
#
#  - u1-main, u1-head (.mjs, .wasm, .dict): the main board's and the
#    toolheads' firmware as WebAssembly (mcu/build.sh), with Snapmaker's
#    own configs (lava/at32f403a_config, at32f415_config)
#  - klippy.zip: its klippy and config, unpacked at / (stage_klippy.sh)
#
# The same printer on the emulated boards (?engine=emulated): stage_u1.sh.
#
# usage: py/u1/stage_u1_wasm.sh [<u1-klipper checkout>]
#   (without one it is cloned into build/u1/)
# Needs arm-none-eabi-gcc (the real builds' dictionaries: the boards' pins
# and constants) and docker (Emscripten).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SIM=$(cd "$HERE/../.." && pwd)
KLIPPER_REPO=${KLIPPER_REPO:-https://github.com/Snapmaker/u1-klipper.git}
KLIPPER_REV=7ac453b50fe6779b2ec0b759038a17da5e6d671d # release 2.1.0
OUT=$SIM/src/u1
W=$SIM/build/u1
mkdir -p "$W/fw" "$OUT"
# A clone of our own, at the release: nothing of the checkout's changes
if [ "$(git -C "$W/klipper" rev-parse HEAD 2>/dev/null)" != "$KLIPPER_REV" ]; then
    rm -rf "${W:?}/klipper" "$W/fw"
    git clone -q --no-checkout "${1:-$KLIPPER_REPO}" "$W/klipper"
    git -C "$W/klipper" checkout -q --detach "$KLIPPER_REV"
fi
"$HERE/build_firmware.sh" "$W/klipper" "$W/fw"
docker run --rm -u "$(id -u):$(id -g)" -v "$SIM:$SIM" -w "$SIM" -e HOME=/tmp \
    -e U1="$W" -e DEST="$OUT" emscripten/emsdk:4.0.21 mcu/build.sh u1-main u1-head
"$HERE/stage_klippy.sh" "$W/klipper" "$OUT/klippy.zip" /home/lava/printer_data
ls -la "$OUT"
