#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Run a FLSun T1 mainboard flash image (qemu/flsun_t1_image.sh) on the
# kiln-flsun-t1 machine; prints the pseudo-terminal klippy's [mcu] serial
# goes to.
# usage: qemu/run_flsun_t1.sh <flash image> [QEMU build dir]
#   MACHINE: kiln-flsun-t1 (default) or kiln-flsun-v400 (the same image)
#   ICOUNT: QEMU's -icount; default shift=auto,sleep=on (near wall time,
#   for a stock klippy)
set -euo pipefail
IMG=${1:?image}
Q=${2:-$HOME/workspace/qemu-kiln/build}
exec "$Q/qemu-system-arm" -M "${MACHINE:-kiln-flsun-t1}" -icount "${ICOUNT:-shift=auto,sleep=on}" \
    -kernel "$IMG" -display none -monitor none -serial pty \
    -d unimp,guest_errors -D "${QEMU_LOG:-/tmp/kiln-flsun-t1-qemu.log}"
