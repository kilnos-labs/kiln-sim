#!/bin/sh
# Moonraker for kiln-sim, with the bridge to the tab's klippy (bridge.py)
#
# This file may be distributed under the terms of the GNU GPLv3 license.
set -eu
data=/data/printer_data
mkdir -p "$data/config" "$data/logs" "$data/gcodes" "$data/database"
# the image's config on every start: it is part of the sim, not edited here
cp /opt/kiln/moonraker.conf "$data/config/"
python3 /opt/kiln/bridge.py &
cd /opt/moonraker
exec python3 -m moonraker -d "$data"
