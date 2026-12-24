# The real HelixScreen on the emulated printer

The page's touchscreen is an HTML copy of HelixScreen's layout. This runs
the real one instead, on a real Moonraker, against the klippy in the
browser tab:

```
tab: klippy (Pyodide) ── /dev/kiln-api ── worker ── websocket /kiln-bridge/
                                                          │ (the page's server)
container kiln-sim-moonraker: bridge.py ── klippy_uds ── Moonraker :7125
containers kiln-sim-helix-*: HelixScreen (home server build) ── Moonraker,
                          one per version and panel size, on :7130-7135 (AD5X :7137-7138)
                          ── /helixscreen/<ver>/<w>x<h>/ (the page's server) ── iframe in the bezel
```

- `bridge.py` serves `klippy_uds` to Moonraker and passes the bytes to and
  from the tab. One tab at a time: a new one takes over.
- In the tab, `py/kiln_lockstep.py` hands them to klippy's own `webhooks`
  (a `ClientConnection` on `/dev/kiln-api`, `src/emu/klippyhost.js`), so
  Moonraker sees klippy as it would over its socket.
- HelixScreen is Preston Brown's home server image
  (`ghcr.io/prestonbrown/helixscreen-homeserver`), headless, with Screen
  Sharing on.

## Run

```
docker compose -f server/docker-compose.yml up -d --build
```

HelixScreen picks its layout at start, so there is one for each panel
size, and one set for each version the page offers:

| version | 480x272 (T1) | 1024x600 (V400) | 800x480 (Creator 5) |
| --- | --- | --- | --- |
| `kiln`: Kiln OS's own build (below) | :7130 | :7131 | :7132 |
| `dev`: HelixScreen's dev builds | :7133 | :7134 | :7135 |

The AD5X's panel is the Creator 5's size, but HelixScreen keeps the printer
it is set to (`HELIX_PRINTER_TYPE`), so the AD5X has its own pair, set to
the FlashForge Adventurer 5X: `kiln` on :7137, `dev` on :7138, at
`/helixscreen/<ver>/ad5x/` (`helixPanel` in src/sim/profiles.ts).

The `kiln` screens run HelixScreen as Kiln OS builds it: the version
kiln-os pins (`HELIXSCREEN_VERSION`, now 1.2.0-beta.1) with the patches
its images apply (`buildroot/patches/shared/helixscreen`, and for the
Creator 5 `creator5/helixscreen` after them), built with Kiln's options.
`server/helix-vendored.sh <Kiln OS tree>` builds them once, as local
images (`kiln-sim/helixscreen-homeserver:kiln-flsun`, `:kiln-c5`; about
an hour on 4 cores); `KS_HELIX_KILN_FLSUN` and `KS_HELIX_KILN_C5` name
other images (Preston's `ghcr.io/prestonbrown/helixscreen-homeserver:1.2.0-beta.1`
is stock HelixScreen, without Kiln's screens).

All of them are on the one Moonraker all the time. Idle, each takes about
30 MB and under 1% of a core. The page's server passes
`/helixscreen/<ver>/<w>x<h>/`, `/kiln-bridge/` (to :7127) and `/moonraker/`
through (`vite.config.ts`), the screens with the page's cross-origin
isolation headers, since the page frames them.

An emulated printer's tab (QEMU: `?engine=emulated`) asks the page's
server for Moonraker when it opens; when Moonraker answers, the tab serves
it its klippy through the bridge and shows the real HelixScreen. Without
the containers the page is as it always was (the kilnos.org build never
asks). The newest tab has the bridge; an older one stops trying. In the
page, the Screen card's **Sim screen | HelixScreen** switch and the
Simulator Settings card's **HelixScreen** version only change what the
bezel shows: the printer, Moonraker and every HelixScreen keep running, mid
print too. Stop the containers with
`docker compose -f server/docker-compose.yml stop`.

## The screen outside the page

Each HelixScreen is also on its own, for a browser window, a tablet or a
phone on the LAN: the page's **Open it in its own window** link
(`/helixscreen/<ver>/<w>x<h>/` on the page's server), or each container's
Screen Sharing directly: `http://<sim host IP>:<port>/` (the table above).
Touch needs the
host as an IP address: HelixScreen refuses it with a host name.

## Files and slicers

Moonraker keeps the G-code files. A file dropped on the page is uploaded to
it too, and when a print starts (HelixScreen, Mainsail, a slicer, the
console's `SDCARD_PRINT_FILE`), the tab's klippy fetches the file from
Moonraker into its own `/gcodes` first (`/moonraker/` on the page's
server).

Moonraker is on the LAN at port 7125, with `[octoprint_compat]`. To send
prints from OrcaSlicer as to a real printer: in the printer's connection
settings pick **Octo/Klipper** and the host `http://<sim host>:7125`.
**Upload and Print** starts the job on the emulated printer open in the
tab.

The slicer's start G-code needs the macros it calls (`PRINT_START` ...).
The Simulator Settings card's **Printer config** switches to Kiln OS's
config (`&config=kiln`): on the deltas its `PRINT_START`, macros and extras
(`py/kiln_flsun_config.py`, when `py/stage.sh` had a Kiln OS tree with the
FLSun printers), on the Creator 5 Kiln's tool changer. That restarts the
printer.

## Which printer HelixScreen shows

The tab's klippy gives the stock host name of its printer (`FLSunT1Pro`,
`flsun-v400`, Kiln OS's `ad5x`), which is what HelixScreen's printer database knows it by.
HelixScreen detects the printer only when it has none saved, though, and
every screen here is on the one Moonraker, so each would keep whichever
printer ran first. The compose file sets each screen's printer on start
instead (`HELIX_PRINTER_TYPE`, a name from HelixScreen's
`printer_database.json`, and `HELIX_PRINTER_NAME`). The tab also writes its
printer's name to Mainsail's and Fluidd's settings in Moonraker.

## The printer's host

On the printer, Moonraker and HelixScreen run on a small ARM board; here
they have a Xeon. `limits.py` (the `limits` service, `127.0.0.1:7128`,
`/kiln-limits/` on the page's server) puts them under the CPU and memory
of a printer's host, live through Docker's API (nothing restarts), so a
plugin or a client that would strain the printer strains them here too.
The page's Simulator Settings card has **Printer host** (Off, T1 host,
V400 host), and the **Host load** card shows Moonraker's and the bezel's
HelixScreen's CPU against that limit and their memory, every 2 s.

The numbers were measured on the printers running Kiln OS, idle, on
2026-12-21, against ai-apps (Xeon E5-2699 v4):

| | T1 (RV1109) | V400 (Speeder Pad) |
|---|---|---|
| cores | 2x Cortex-A7 1.5 GHz | 4x Cortex-A7 1.5 GHz |
| memory free (klippy, Moonraker, HelixScreen running) | 871 MB of 1 GB | 835 MB of 1 GB |
| Python per core (a loop; JSON) | 14.9x, 14.0x slower | 11.3x, 9.5x slower |
| native per core (md5) | 2.8x slower | 1.8x slower |
| Moonraker `/server/config`, `/server/info` (median) | 16.4, 8.9 ms | 10.6, 7.0 ms |
| the same here under its limits | 14.7, 9.4–12.3 ms | 9.9, 6.4 ms |
| the same here with none | 1.9, 1.5 ms | |

Moonraker is one Python process, so its CPU share is set from its own
requests' times (0.138 of a core for the T1, 0.19 for the V400), not from
the host's core count. HelixScreen gets two of the host's cores, each that
much slower (native). Memory: what was free on the printer plus what that
container used there; no swap (the printers have none).

The CPU limit is a CFS quota with a short period (the quota 1 ms, the
period 1 ms divided by the share): with Docker's default 100 ms period a
request of a few milliseconds runs at full speed before the quota bites,
and only the slow tail would show the host.

Unlike the printer, this Moonraker has eight HelixScreens and the page as
clients, so its load reads higher than the printer's at the same moment;
`docker compose -f server/docker-compose.yml stop` the screens the page
isn't showing for a closer match. klippy itself runs in the page, not
here: these limits don't slow it.

The service has Docker's socket (root on this machine, in effect): it
listens on this machine only and updates only the `kiln-sim-*` containers.
A container that starts (recreated, restarted) gets the chosen host's
limits again. Docker can't take a limit away: Off gives the containers
the whole server instead.

## The camera

The Peripherals card's USB camera is `camera.py`, in Moonraker's
container's network (`network_mode: service:moonraker`) on port 80, as
Kiln serves its cameras: ustreamer behind nginx at `/webcam/`
(`/webcam/stream`, `/webcam/snapshot`, `?action=stream|snapshot`). Plugged
in, it adds Kiln's webcam to Moonraker's list ("Chamber/Bed",
`mjpegstreamer-adaptive`, relative URLs); HelixScreen opens those against
Moonraker's host, `http://moonraker/webcam/...`, as on the printer.
Unplugged, the webcam is disabled and the URLs answer 502. The picture is
the page's: 640x480 JPEG frames of the chamber from the 3D view, POSTed
to `/kiln-camera/frame` (:7129, the test stack's :7229) five times a
second while someone watches, else once every five.

## A second stack for tests

Tests that drive a hidden page (a browser with no window) take the
Moonraker their page bridges to, and the screens on it. So they get their
own: the same compose file with `server/test.env`, other container names,
volumes and ports (Moonraker :7225, the bridge :7227, limits :7228,
HelixScreen :7230-7235). A dev server on it with `KS_ENV`:

```sh
docker compose --env-file server/test.env -f server/docker-compose.yml up -d --build
KS_ENV=server/test.env npx vite --port 5174 --strictPort
```

The page's stack stays as it was; `limits.py` touches its own stack's
containers only (by compose project).

## Limits

- Moonraker trusts every client: a simulator on the LAN.
