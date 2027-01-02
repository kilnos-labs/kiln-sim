#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# The Snapmaker U1's firmware for its real boards, with Snapmaker's own
# configs: main.bin, head.bin, and each one's .config and .dict, for
# stage_u1.sh (the emulated boards run them) and stage_u1_wasm.sh (the
# boards in WebAssembly have their pins and constants).
#
# usage: py/u1/build_firmware.sh <u1-klipper checkout> <out folder>
#   (the checkout stays as it is)
set -euo pipefail
U1=$(cd "${1:?u1-klipper checkout}" && pwd)
mkdir -p "${2:?out folder}"
FW=$(cd "$2" && pwd)
# CONFIG_WANT_SC7A20 on the make line: Snapmaker's configs set it, but its
# src/Kconfig has no such symbol, so make's config sync drops it and the
# toolheads would miss query_sc7a20 (the accelerometer)
for b in main:at32f403a_config head:at32f415_config; do
    n=${b%%:*}
    [ -f "$FW/$n.dict" ] && continue
    mkdir -p "$FW/$n"
    cp "$U1/lava/${b#*:}" "$FW/$n/.config"
    make -s -C "$U1" KCONFIG_CONFIG="$FW/$n/.config" OUT="$FW/$n/out/" olddefconfig
    make -s -C "$U1" KCONFIG_CONFIG="$FW/$n/.config" OUT="$FW/$n/out/" CONFIG_WANT_SC7A20=y -j"$(nproc)"
    cp "$FW/$n/.config" "$FW/$n.config"
    cp "$FW/$n/out/klipper.bin" "$FW/$n.bin"
    cp "$FW/$n/out/klipper.dict" "$FW/$n.dict"
done
