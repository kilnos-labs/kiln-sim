#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Make a flash image for the kiln-flsun-t1 machine from a T1 klipper.bin
# (the application Kiln OS flashes at 0x08007000, after the MKS
# boot loader): 28 KiB of erased flash, then the application.
# usage: qemu/flsun_t1_image.sh <klipper.bin> <flash image out>
set -euo pipefail
APP=${1:?klipper.bin}
OUT=${2:?output}
{ head -c $((0x7000)) /dev/zero | tr '\0' '\377'; cat "$APP"; } > "$OUT"
