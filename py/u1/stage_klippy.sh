#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# The Snapmaker U1's klippy for Pyodide, from Snapmaker's published source,
# for stage_u1.sh and stage_u1_wasm.sh: a zip unpacked at /.
#
#  - /klippy, with its chelper built for Pyodide (build_chelper.sh)
#  - the lockstep glue (greenlet.py, kiln_lockstep.py) and the U1 host's
#    stand-ins: py/u1/host (spidev, gpiod), py/u1/pyodide (paho-mqtt with no
#    broker)
#  - its config: lava/printer.cfg with the main board on the page's
#    device
#
# usage: py/u1/stage_klippy.sh <u1-klipper checkout> <out.zip> [<printer_data>]
# <printer_data>: config/ and gcodes/ there, as on the printer (/home/lava/printer_data),
# instead of /config/u1 and /gcodes
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SIM=$(cd "$HERE/../.." && pwd)
U1=$(cd "${1:?u1-klipper checkout}" && pwd)
OUT=$(realpath -m "${2:?out.zip}")
CFG=${3:+$3/config} GCODES=${3:+$3/gcodes}
CFG=${CFG:-/config/u1} GCODES=${GCODES:-/gcodes}
T=$(mktemp -d)
CH=$(mktemp -d)
trap 'rm -rf "${T:?}" "${T:?}.zip" "${CH:?}"' EXIT
mkdir -p "$T/klippy" "$T/home/pyodide" "$T$CFG" "$T$GCODES"
touch "$T$GCODES/.keep"
(cd "$U1/klippy" && find . -name __pycache__ -prune -o \( -name '*.py' -o -name '*.cfg' \) -print | cpio -pdm --quiet "$T/klippy")
CHELPER_OUT=$CH "$SIM/py/build_chelper.sh" "$U1/klippy"
cp "$CH/c_helper.so" "$T/klippy/chelper/"
cp "$SIM/py/greenlet.py" "$SIM/py/kiln_lockstep.py" "$SIM/py/kiln_shims.py" "$SIM/py/u1/host/spidev.py" "$SIM/py/u1/host/gpiod.py" "$T/home/pyodide/"
cp -r "$HERE/pyodide/paho" "$HERE/pyodide/pwd.py" "$HERE/pyodide/grp.py" "$HERE/pyodide/kiln_bundle.py" "$T/home/pyodide/"
# the RFID reader's thread runs as a reactor callback (py/kiln_shims.py)
echo /klippy/extras/fm175xx_reader.py > "$T/home/pyodide/kiln-sim-addons.txt"
# the main board on the page's device; the toolheads keep Snapmaker's
# USB names (the page puts their boards at /dev/serial/by-path/..., the
# head machine is a USB CDC device, src/emu/u1world.js U1_HEAD_PATHS)
cp "$U1/lava/printer.cfg" "$U1/lava/fluidd.cfg" "$U1/lava/xyz_offset_calibration.cfg" "$T$CFG/"
MCU_CFG=$T$CFG/printer.cfg
# (and the G-code files where the page puts them)
sed -i "s|^path: /home/lava/printer_data/gcodes\$|path: $GCODES|" "$T$CFG/fluidd.cfg"
sed -i -e 's|^serial: /dev/ttyS6$|serial: /dev/kiln|' "$MCU_CFG"
for d in kiln serial/by-path/platform-xhci-hcd.0.auto-usb-0:1.3:1.0 serial/by-path/platform-xhci-hcd.0.auto-usb-0:1.4:1.0 \
         serial/by-path/platform-xhci-hcd.0.auto-usb-0:1.2:1.0 serial/by-path/platform-xhci-hcd.0.auto-usb-0:1.1:1.0; do
    grep -q "^serial: /dev/$d$" "$MCU_CFG" || { echo "no /dev/$d in $MCU_CFG" >&2; exit 1; }
done
# the factory's bed mesh, where Snapmaker's bed_mesh keeps it
# (snapmaker/bed_mesh_default.json; without it klippy says "Failed to
# decode JSON from profile [default]" and takes printer.cfg's placeholder,
# 12 mm all over): the simulator's bed is flat, so a flat mesh on
# printer.cfg's grid
mkdir -p "$T$CFG/snapmaker"
python3 - "$T$CFG/snapmaker/bed_mesh_default.json" <<'PY'
import json, sys
mesh = {"version": 1, "profile": {"points": [[0.0] * 5 for _ in range(5)], "mesh_params": {
    "min_x": 20.0, "max_x": 240.0, "min_y": 20.0, "max_y": 240.0, "x_count": 5, "y_count": 5,
    "mesh_x_pps": 2, "mesh_y_pps": 2, "algo": "lagrange", "tension": 0.2}}}
json.dump(mesh, open(sys.argv[1], "w"))
PY
rm -f "$OUT"
(cd "$T" && zip -qr "$T.zip" .)
mv -f "$T.zip" "$OUT"
ls -la "$OUT"
