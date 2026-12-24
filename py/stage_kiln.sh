#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# The Creator 5 Pro on Kiln OS for the page's WebAssembly boards (mcu/):
# Kiln's klippy (py/kiln_klippy.sh), its chelper for Pyodide, and Kiln's
# Klipper config laid out as the Creator 5 image has it, as one zip that
# unpacks at / in Pyodide (src/kiln/klippy.zip):
#
#   /usr/share/kiln/klipper/creator5/  klipper/creator5/*.cfg, read-only
#                                      in the image (all but printer.cfg
#                                      and unit.cfg, first-boot templates)
#   /usr/share/kiln/klipper/kiln.cfg, kiln-macros.cfg
#   /usr/share/ad5x/config/            kiln-macros.cfg, kiln-print.cfg,
#                                      kiln-tools.cfg (print.cfg's includes)
#   /usr/share/ad5x/                   plugin-catalog.json, catalog-key.json
#   /run/kiln/klipper/                 what the boot scripts write on a Pro
#                                      whose toolhead runs Kiln's firmware:
#                                      enclosure.cfg (kiln-model), probe.cfg
#                                      (S60kiln-boards-wake)
#   /home/klipper/printer_data/config/ printer.cfg: Kiln's first-boot one,
#                                      with the tool change switched on as
#                                      toolchanger.cfg says; unit.cfg:
#                                      Kiln's default with the sim's dock
#                                      positions (as ad5x-unit-cfg imports
#                                      stock's); variables.cfg: each tool's
#                                      nozzle height
#
# Kiln's files go in as they are. The boards' serial ports are where
# creator5.cfg has them (/dev/ttyS2, S5, S4: klippyhost.js's devices).
#
# usage: [KILN=<Kiln OS checkout>] py/stage_kiln.sh
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SIM=$(cd "$HERE/.." && pwd)
KILN=${KILN:-$HOME/workspace/kiln-c5-dl}
KL=$KILN/klipper
OUT=$SIM/src/kiln
"$HERE/kiln_klippy.sh"
KLIPPY=$SIM/build/klippy-kiln/klippy
mkdir -p "$OUT"
CHELPER_OUT=$SIM/build/klippy-kiln "$HERE/build_chelper.sh" "$KLIPPY"

T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/klippy" "$T/home/pyodide"
(cd "$KLIPPY" && find . -name __pycache__ -prune -o \( -name '*.py' -o -name '*.cfg' \) -print | cpio -pdm --quiet "$T/klippy")
cp "$SIM/build/klippy-kiln/c_helper.so" "$T/klippy/chelper/"
cp "$HERE/greenlet.py" "$HERE/kiln_lockstep.py" "$HERE/kiln_shims.py" "$T/home/pyodide/"

C5=$T/usr/share/kiln/klipper/creator5
mkdir -p "$C5" "$T/usr/share/ad5x/config" "$T/run/kiln/klipper"
for f in "$KL"/creator5/*.cfg; do
    case ${f##*/} in printer.cfg|unit.cfg) ;; *) cp "$f" "$C5/" ;; esac
done
cp "$KL/common/kiln.cfg" "$KL/common/kiln-macros.cfg" "$T/usr/share/kiln/klipper/"
# the printer's device description, as the image's build makes it from
# board/creator5/device.toml (Kiln's extras read its capabilities)
mkdir -p "$T/etc/kiln"
python3 "$KILN/buildroot/board/common/kiln_device.py" json "$KILN/buildroot/board/creator5/device.toml" \
    > "$T/etc/kiln/device.json"
cp "$KL/common/kiln-macros.cfg" "$KL/common/kiln-print.cfg" "$KL/common/kiln-tools.cfg" "$T/usr/share/ad5x/config/"
# the plugin list this release offers and the key its updates are signed with
# (ad5x_plugins.py: Settings > Plugins)
cp "$KL/plugin-catalog.json" "$KL/catalog-key.json" "$T/usr/share/ad5x/"
printf '# kiln-model: enclosure (model)\n[include /usr/share/kiln/klipper/creator5/creator5-pro.cfg]\n' \
    > "$T/run/kiln/klipper/enclosure.cfg"
echo "[include /usr/share/kiln/klipper/creator5/probe-kiln.cfg]" > "$T/run/kiln/klipper/probe.cfg"

CFG=$T/home/klipper/printer_data/config
mkdir -p "$CFG" "$T/home/klipper/printer_data/gcodes"
touch "$T/home/klipper/printer_data/gcodes/.keep"
python3 "$HERE/kiln_c5_user.py" "$KL/creator5" "$SIM/src/emu/c5docks.js" "$CFG"

rm -f "$OUT/klippy.zip"
(cd "$T" && zip -qr "$OUT/klippy.zip" .)
cp "$SIM/build/klippy-kiln/BUILD.txt" "$OUT/BUILD.txt"
ls -la "$OUT"
