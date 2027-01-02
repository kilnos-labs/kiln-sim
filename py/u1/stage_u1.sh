#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# The Snapmaker U1 on the emulated boards (?engine=emulated), all from Snapmaker's published Klipper
# source (https://github.com/Snapmaker/u1-klipper, GPLv3):
#   git clone https://github.com/Snapmaker/u1-klipper.git
#   git -C u1-klipper checkout 7ac453b5     # release 2.1.0
#
#  - public/fw/u1-main.bin, u1-head.bin: its firmware for the main board and
#    the toolheads (build_firmware.sh; needs arm-none-eabi-gcc)
#  - public/klippy/u1.zip: its klippy and config (stage_klippy.sh)
#  - Pyodide's numpy and cryptography wheels (flow_calibrator,
#    filament_protocol) in public/pyodide/, checked against its
#    lock file, if they aren't there yet
#
# usage: py/u1/stage_u1.sh [<u1-klipper checkout>]   (after py/stage.sh)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SIM=$(cd "$HERE/../.." && pwd)
U1=$(cd "${1:-$HOME/workspace/u1-klipper-2.1.0}" && pwd)
T=$(mktemp -d)
trap 'rm -rf "${T:?}"' EXIT
mkdir -p "$SIM/public/fw" "$SIM/public/klippy"
"$HERE/build_firmware.sh" "$U1" "$T"
for b in main head; do install -m 644 "$T/$b.bin" "$SIM/public/fw/u1-$b.bin"; done
"$HERE/stage_klippy.sh" "$U1" "$SIM/public/klippy/u1.zip"
# Pyodide's own packages the U1's klippy imports, beside the others
PY=$SIM/public/pyodide
VER=$(jq -r .version "$SIM/node_modules/pyodide/package.json")
for pkg in numpy cryptography six; do
    f=$(jq -r --arg p "$pkg" '.packages[$p].file_name // empty' "$PY/pyodide-lock.json")
    [ -n "$f" ] || continue
    if [ ! -f "$PY/$f" ]; then
        curl -fsSL -o "$T/whl" "https://cdn.jsdelivr.net/pyodide/v$VER/full/$f"
        echo "$(jq -r --arg p "$pkg" '.packages[$p].sha256' "$PY/pyodide-lock.json")  $T/whl" | sha256sum -c --quiet
        install -m 644 "$T/whl" "$PY/$f"
    fi
    echo "pyodide: $f"
done
