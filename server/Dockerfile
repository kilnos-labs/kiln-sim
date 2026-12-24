# Moonraker for kiln-sim's emulated printer, and the bridge that hands it
# the klippy running in the browser tab (server/README.md)
#
# This file may be distributed under the terms of the GNU GPLv3 license.
FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
        git libsodium23 curl iproute2 && \
    rm -rf /var/lib/apt/lists/*

ARG MOONRAKER_REF=master
RUN git clone --depth 1 --branch "$MOONRAKER_REF" \
        https://github.com/Arksine/moonraker /opt/moonraker && \
    pip install --no-cache-dir -r /opt/moonraker/scripts/moonraker-requirements.txt

COPY bridge.py entrypoint.sh moonraker.conf /opt/kiln/
RUN chmod 0755 /opt/kiln/entrypoint.sh

EXPOSE 7125 7127
ENTRYPOINT ["/opt/kiln/entrypoint.sh"]
