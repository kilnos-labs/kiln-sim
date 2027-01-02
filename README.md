# Kiln printer simulator

A printer you can run in the browser: a 3D view of a Flashforge Creator 5
Pro or AD5X running Kiln OS, and its touchscreen next to it. Print the
sample files or drop your own G-code on the page.

```sh
npm install
# HelixScreen's built files (helix/README.md builds them from source)
gh release download "$(cat helix/RELEASE)" -R kilnos-labs/kiln-sim -D public/helix
npm run dev      # http://localhost:5173
npm test         # the engine's tests
npm run build    # static site in dist/
```

Without `public/helix/` the page shows the sim's own touchscreen on Kiln
OS's Klipper and says HelixScreen didn't start.

The page opens on the Creator 5 Pro (`?printer=ad5x`: the AD5X) running
Kiln OS's own Klipper (its three boards in WebAssembly, Kiln's klippy and config) with Kiln's
HelixScreen on the touchscreen (`helix/`). Klipper needs WebAssembly JSPI
(Chrome 137 or later, Edge); other browsers get the simulated printer.
HelixScreen also needs the page cross-origin isolated (shared memory for
its threads): the dev server sends the headers, and on a host that can't,
a service worker does on the first visit (one reload, over HTTPS or
localhost); where neither works the sim's own touchscreen takes its place.

- `?engine=sim`: the simulated printer below (TypeScript, any printer).
- `?screen=sim`: the sim's own touchscreen instead of HelixScreen.
- `?printer=ad5x` or `?printer=creator5pro` and `?speed=20` set the
  printer and the simulation speed at load; the touchscreen's Settings
  change both.
- `?printer=flsunt1` or `?printer=flsunv400`: the FLSun deltas, on Kiln's
  Klipper and the sim's own touchscreen ([below](#the-flsun-t1-and-v400)).
- `?printer=u1`: the Snapmaker U1, on Snapmaker's own Klipper and the sim's own
  touchscreen ([below](#the-snapmaker-u1)).
- `?printer=ad5x&nozzle=0.6`: the AD5X with that nozzle size saved (0.2 to
  1 mm, 0.4 without it), also in the top bar. In the tests:
  `startPrinter({ nozzle: 0.6 })`.

In Christmas week (December 20 to 26) it snows, and the touchscreen starts
with a snowball fight (`sleigh/`). `?xmas=1` shows it any day, `?xmas=0`
never.

## The public page stays lean

[kilnos.org/sim](https://kilnos.org/sim/) is for anyone who wants to try a
printer: it opens fast, needs nothing installed and talks to no server.
Developer tools are welcome in this repository, as a **dev mode** that the
public page doesn't load. When you add something:

- **A printer runs in the browser.** Klipper's own MCU code compiled to
  WebAssembly (`mcu/`) is the way for the public page: three boards run at
  about 20x real time there. Emulated chips (QEMU) and anything that needs
  a server are dev mode.
- **Fetch only what is shown.** A printer's boards, klippy, screen and 3D
  model load when that printer is picked, by a dynamic `import()` or a
  fetch, never in the first download. `npm run build:site` prints the
  sizes; the first download (`main-*.js`) is about 230 KB compressed: say
  in the pull request if it grows by more than a few KB.
- **Dev mode is asked for, never on by default**: connecting the page to a
  simulator on your own computer (`server/`, a real Moonraker, slicers),
  the emulated boards (`?engine=emulated`), the peripherals, host load and
  tests. None of it runs on the public page, and it shouldn't be in its
  first download either.
- **The public page never connects anywhere on its own**: not to
  `localhost`, not to the visitor's network.

What is left to do for this: one switch for dev mode (`?dev=1`), with the
code of its cards loaded only then. The emulated boards and `server/` are
already left out of the public build (`vite.site.config.ts`); the Host load
card still shows there, and the code of the tests and peripherals cards is
still in its first download.

## What is simulated (`?engine=sim`)

- **Motion** (`src/sim/planner.ts`): Klipper's model. Trapezoid moves,
  corner speed from `square_corner_velocity` (junction deviation and the
  centripetal limit, as `toolhead.py`'s `calc_junction`), a lookahead
  queue. The limits, homing and heater PIDs come from Kiln OS's configs
  (`src/sim/profiles.ts`).
- **G-code** (`src/sim/printer.ts`): moves, homing, G90/G91/G92, M82/M83,
  heaters with waits (M104/M109, M140/M190, `SET_HEATER_TEMPERATURE`,
  `TEMPERATURE_WAIT`), fan, M220/M221, `SET_VELOCITY_LIMIT`, M400, M84,
  M112 and `FIRMWARE_RESTART`, print start, pause, resume and cancel.
  Errors read as Klipper's ("Must home axis first", "Move out of range").
  One deviation: an unknown command is reported and skipped instead of
  stopping a print, because slicer files call macros this printer
  doesn't have. `PRINT_START`/`START_PRINT` and `PRINT_END`/`END_PRINT`
  are built in.
- **Heaters**: a first-order thermal model under Klipper's PID law.
  The thermal figures are plausible, not measured.
- **The interface** (`src/sim/moonraker.ts`): the status objects carry
  Klipper's names and fields (`toolhead`, `extruder`, `heater_bed`, `fan`,
  `print_stats`, `virtual_sdcard`, `webhooks`, `motion_report`,
  `gcode_move`); the methods carry Moonraker's names. The touchscreen
  talks only to this, so a WebSocket transport to a real Moonraker can
  take its place.

## The view and the screen

- `src/view/scene.ts`: three.js. A CoreXY frame with the bed moving in Z,
  the printed lines as one instanced mesh, the CoreXY motor pulleys
  turning by X+Y and X−Y, the nozzle and bed glowing with heat.
- `src/panel/`: the touchscreen, 800×480, laid out after HelixScreen
  (navigation rail, emergency stop, its Nord colors). It is a lookalike
  in HTML, not HelixScreen itself.
- The readout over the 3D view shows the CoreXY motors' turn and step
  rates and, on the Creator 5, the belt speed against Kiln's open-loop
  speed cap.
- The right column is cards (`src/cards.ts`; the top bar's **Cards**
  menu shows, hides and folds them): the screen, klippy's **Console**,
  **Simulator Settings** (speed, pause, and on an emulated printer its
  config, its **Kiln OS build** (Release, Kiln's latest release tag, or Dev, a development branch: `py/stage.sh`, `public/klippy/builds.json`; the T1 and V400 are on Dev only until a release has them) and, with `server/`, the HelixScreen version), the motor model. Drag a card by the grip at its header's left (or press Up/Down on the grip) to change the order; the page remembers it.
  The **Tests** card (emulated printers, with `server/`) runs tests in the
  page itself, so the 3D view, the console and HelixScreen show them: a
  test square, and a power cut in the 3rd layer then RESUME_INTERRUPTED
  (it carries on across the reloads). `?test=print` or
  `?test=power-resume` starts one.
  The **Peripherals** card plugs hardware into the printer's host (the
  emulated deltas, AD5X and U1, and the emulated Creator 5 on Kiln OS's
  config):
  - a card reader (`src/emu/pn532.js`): a PN532 on a USB-serial adapter
    (`/dev/ttyUSB0`), or a LaneTag Bridge, a PN532 and an HX711 scale on
    USB (`/dev/ttyACM0`), with a spool tag to lay on it (OpenSpool, or a
    blank NTAG215) and the weight on the scale;
  - a Flashforge VDS filament dryer (`src/emu/vds.js`): two chambers, their
    faults and the room's humidity. In the Creator 5's socket
    (`/dev/ttyS3`), elsewhere on a USB to RS-485 adapter (`/dev/ttyUSB0`,
    or `/dev/ttyUSB1` after a PN532);
  - a USB camera (the deltas, with `server/`): the chamber from the 3D
    view, served as Kiln serves a camera (`server/camera.py`) and listed in
    Moonraker's webcams, so HelixScreen and slicers show it;
  - the AD5X's IFS (`src/emu/ad5xifs.js`): its cable, its power, its four
    spools (in, or run out) and its faults;
  - the deltas' level switch, plugged in or not (Kiln OS's config);
  - the Snapmaker U1's own, the only rows on its card: four lanes with a
    spool each (loaded to the head, at the feeder's port, or none; **Run
    out** ends it mid-print) and the RFID tag on it, the build plate (off
    for the XYZ offset calibration) and the top cover with its two fans;
  - the V400's accelerometer (`src/emu/adxlfeed.ts`), an ADXL345 on a USB
    board of its own: Klipper's code for that board in WebAssembly with a
    model of the chip (`mcu/build.sh adxl`, `mcu/board/sim_adxl345.c`),
    which feels the effector's moves. ACCELEROMETER_QUERY and
    SHAPER_CALIBRATE run; the shaper's numbers mean nothing, as the
    simulated frame has no resonances.

  Adding a reader, a dryer or the accelerometer restarts the printer; plugging it in and out,
  tags, weights and faults are live. They are the hardware only: no Klipper
  add-on that reads them is part of the simulator. Add-ons go on top, as on
  a printer: `KILN_SIM_ADDONS=<folder>[:<folder>...] py/stage.sh` lays each
  folder over the printer's files: its modules in `klippy/extras/`, a Python
  package of its own in `home/pyodide/`, and its config as
  `config/kiln-sim-<name>.cfg`.
  Their threads, clock and serial ports are the simulator's
  (`py/kiln_shims.py`).
  Pause holds the whole printer: the boards wait on klippy, so firmware,
  klippy and the printer's clock all stop.
- **Printer host** (the **Host load** card's header: T1 host or V400 host,
  for the printer on the page, on or off) charges
  klippy's own work to the printer's clock at that host's speed. In
  lockstep the board waits while klippy works, as if the host were
  infinitely fast; with a host chosen, the wall time klippy works between
  pauses, times how much slower that host runs Python than this tab
  (measured once in the tab against the printers' numbers:
  `py/kiln_lockstep.py`, `server/README.md`), passes on the printer's
  clock before klippy's commands go out. A host too slow for what klippy
  runs is late with them, as on the printer ("Timer too close"). The
  **Host load** card shows klippy's work per printer second as a share of
  one of the host's cores (idle on the T1: about 7%, as measured on the
  printer), and with `server/` Moonraker's and HelixScreen's load under
  the same host's limits.
- The top bar shows the page's version and build commit, and on the
  Klipper and emulated printers a power button: it pulls the plug. The
  printer stops dead mid-move with no shutdown, and what its disk held
  (`~/printer_data`, the G-code files: `src/emu/disk.ts`) is kept in the
  browser (`src/power.ts`) until it is plugged back in, when it boots on
  that disk. Off stays off across a reload. On the FLSun deltas Kiln's
  power-loss recovery then offers the interrupted print
  (`RESUME_INTERRUPTED`), as on the printer.

## The motor model

`src/motor/`: Kiln OS's step glue simulation (the glue, SimpleFOC and the
hybrid stepper model; `klipper/creator5/motor/sim` in Kiln OS), compiled
unmodified to WebAssembly by `motor/build.sh`, with the Creator 5 board's
22.08 V limit. The panel under the touchscreen runs it on 1.5 s of one
CoreXY motor's motion (A = X + Y, B = X − Y): on Kiln OS's Klipper the
last 1.5 s, as the world recorded the head every lockstep step; on the
simulated printer (`?engine=sim`) the next 1.5 s its planner has. A
lead-in from rest and a lead-out to rest are shaded on the charts. It also
runs on a test move (50 mm
at 150 mm/s, out and back: 13.2 / 55.3 µm rms / max error, 1.50 A peak,
the native simulation's figures within a micron). `src/motor/wasm/BUILD.txt`
names the Kiln OS commit it was built from. To rebuild:

```sh
source ~/.local/emsdk/emsdk_env.sh   # Emscripten 4.x
KILN=~/workspace/kiln-c5-integration3 motor/build.sh
```

## Klipper's MCU code in WebAssembly

`mcu/`: the Creator 5's three Klipper boards (main board, toolhead
"eboard", heater board) built from Kiln OS's own Klipper tree, with
Kiln's MCU patches, for WebAssembly. Klipper's code is the real code;
this repo supplies only the chip layer (`mcu/board/`):

- a virtual clock at the real chip's frequency, event driven: when
  nothing is due it jumps to the next timer, so every timer runs on its
  scheduled tick; reading the clock costs a sixteenth of a tick (busy
  waits end); it never runs past the time the host granted, and yields to
  JavaScript there (Asyncify);
- the serial port as byte queues the host fills and drains;
- the real chip's pins and buses, generated from the real build's data
  dictionary (`mcu/gen_board.py`); output changes come out as events
  with their clock, inputs and ADC readings are what the host sets;
- main board: Kiln's step glue (`klipper/creator5/motor/`) on simulated
  power stages (`c5_motor.c`) and an ideal motor in place of SimpleFOC
  (`foc_stub.c`; open loop only, a motor in mode hybrid never becomes
  ready);
- toolhead: Kiln's frequency counter (`freqcount.c`) on a simulated
  input frequency.

`mcu/build.sh` builds each board with the real build's Kconfig
(`klipper/mcu-configs/creator5-*.mainline.config` of a Kiln OS checkout,
`KILN=`), lets Klipper's native build make the command tables and the
data dictionary, then compiles the same sources with Emscripten
(`src/mcu/wasm/<board>.mjs/.wasm/.dict`, 60-110 KB each).
`mcu/check_dicts.py` then compares each dictionary with the real board's
(`firmware/builds/creator5/<version>/`): commands, responses,
enumerations and constants must match; only shutdown messages may differ.
`node mcu/test/identify.mjs` runs each board and reads its dictionary
back over Klipper's protocol.

Run one board under a real klippy:

```sh
cd mcu/harness
BOARD=main MCU_STATS=/tmp/mcu.json python3 pty_bridge.py /tmp/kiln-sim-mcu &
```

### The FLSun T1 and V400

`?printer=flsunt1` and `?printer=flsunv400` run in the tab like the Creator
5: Klipper's own MCU code in WebAssembly, Kiln's klippy in Pyodide, in
lockstep. FLSun puts the same chip (STM32F103VE) and link on both mainboards,
so both run one build (`mcu/build.sh flsun-main`).

A delta homes and probes on its steps, so what the steps move is on the
board's side, at their own clock (`mcu/board/sim_delta.c`): the drivers, the
three carriages, the tower endstops, and the probe, exact to the step. The
T1's TMC5160s answer on their software SPI pins (`sim_tmc5160.c`), the
V400's TMC2209s on their UART pins (`tmcuart.c`). `src/emu/deltaworld.js`
has each printer's pins and geometry, the heaters and the filament sensor,
and notes a nozzle driven into the bed.

No Kiln OS release has these printers yet, so klippy runs the
bare-hardware configs, FLSun's stock pins and limits
(`py/config/t1-stage-b.cfg`, `v400-stage-b.cfg`), with start and end macros
of this repository (`py/config/flsun-print.cfg`). There is no HelixScreen
build for them here either: the page shows the sim's own touchscreen.
`py/stage_flsun.sh` packs klippy (`src/kiln/klippy-flsun.zip`).

`npm run test:flsun` homes, moves, probes, heats, prints, restarts the
firmware and runs out of filament on both, without the page.

The heaters are fitted to a heat-up and cool-down of a real T1 and a real
V400; the part fan and the plastic don't cool the nozzle here. The V400's accelerometer board is only on the emulated chip (below).

## The real firmware on an emulated chip (QEMU)

Closest to the hardware: the exact images Kiln OS flashes, on an emulated
GD32H757. `qemu/hw/arm/kiln_c5_mainboard.c` is a QEMU machine
(`kiln-c5-mainboard`, GPL-2.0-or-later like QEMU): QEMU's Cortex-M7 at
600 MHz, flash/ITCM/DTCM/AXI SRAM, a DWT cycle counter (Klipper's clock),
RCU and PMU ready bits, USART0 on a pseudo-terminal; every other
peripheral register reads back what was written and its first access is
logged (`-d unimp`), which says what to model next.
`qemu/patches/0001-armv7m_systick-reload-on-CVR-write.patch` fixes QEMU's
SysTick for Klipper's one-shot ("RVR = n; CVR = 0; RVR = 0"): the hardware
reloads on the next clock edge, before the RVR = 0 lands; QEMU deferred
the reload and stopped the timer.

```sh
git clone --depth 1 --branch v11.1.4 https://gitlab.com/qemu-project/qemu.git ~/workspace/qemu-kiln
qemu/setup.sh ~/workspace/qemu-kiln
cd ~/workspace/qemu-kiln && mkdir build && cd build
../configure --target-list=arm-softmmu --disable-docs --disable-tools --disable-pixman \
  --disable-sdl --disable-gtk --disable-vnc --disable-slirp --disable-werror
ninja qemu-system-arm
qemu/run_c5.sh <kiln>/firmware/builds/creator5/<version>/mainboard.bin
```

Also modeled: GPIO ports A-K (modes, outputs, inputs the host sets),
TIMER0-7 (counting on the emulated clock, update interrupts, PWM
registers reported), the free watchdog (a reset when it isn't fed, with
RCU_RSTSCK's flag; RAM keeps its contents over a reset, as on the chip).
With `-chardev socket,id=kiln,path=SOCK,server=on,wait=on` the machine
streams pin and timer events and takes input levels;
`qemu/kiln_board.py SOCK` is the host side.

So far: stage A's and stage B's images boot and identify to a real klippy
(gd32h757zg, 600 MHz); stage A configures, runs its timers (SET_PIN,
periodic stats) and stays up; SET_PIN on PB5 comes out as level events at
the scheduled times; at boot the motor pins become low outputs
(creator5_stage_off); the bench image's debug_test_hang ends in a free
watchdog reset, RCU_RSTSCK 0x0c000003 at power-on, 0x20000003 after it, as
read on the printer after its hangs.

Timing: the whole printer can run on the chip's time. With
`KILN_VCLOCK=<file>` the machine publishes its emulated clock in a shared
page, and `qemu/klippy_tree.sh` makes a klippy (`build/klippy/`) whose
`get_monotonic()` reads it: its reactor, serial queue and clock sync all
run on the emulated clock. With exact instruction counting
(`-icount shift=0,...`, one instruction per cycle of the 600 MHz core)
klippy measures the chip at 600.000 MHz with a 1 ms round trip.

Klipper's idle loop on the M7 spins (`cpsie i; nop; cpsid i`, no wfi,
which can stop the cycle counter).
`qemu/patches/0002-arm-m-profile-idle-Klipper-loop-to-next-event.patch`
recognizes that exact sequence: right after the `cpsie`, with no
interrupt pending, nothing can happen before the next timer event, so the
clock goes straight there, as through a wfi (`KILN_IDLE_WFI=0` turns it
off). The firmware can't tell: its clock (DWT) is the emulated clock.
Since emulated time then moves in jumps, the machine holds it to wall time
for a host on wall time: the idle helper calls the machine
(`arm_kiln_idle_pace`) before each jump, without QEMU's big lock, and it
sleeps until wall time gets there (sleeping in a timer callback without
the lock deadlocked QEMU's shutdown, so SIGINT hung). With
`KILN_FREE_RUN=1` it runs as fast as it can instead, for a host on the
emulated clock. Stage B's image, native: 1x real time on about a fifth of
one core, or about 25x real time free-running.
`qemu/patches/0003-icount-notify-only-AioContexts-with-a-timer-due.patch`
stops QEMU waking its main loop on every timer deadline under icount
(the vCPU thread runs those timers itself).

### The FLSun T1 and V400 mainboards

`qemu/hw/arm/kiln_flsun.c` has two machines with the same chip and image,
one board table each: `kiln-flsun-t1` (below) and `kiln-flsun-v400`
(after the T1). `kiln-flsun-t1` is the FLSun T1 / T1 Pro
mainboard: one STM32F103VE (Cortex-M3, 72 MHz), built on the Creator 5's
N32G455 machine. Its link is USART3 (PB11/PB10, 250000 baud), and its
application sits at 0x08007000, after the MKS boot loader, which isn't
emulated. Also modeled: GPIO A-G in the STM32F1 layout, ADC1 and ADC2 in
the STM32F1 layout (calibration done at once, the chip's temperature
sensor on channel 16), the independent watchdog and the DWT cycle
counter. The hotend (heater PA5, thermistor PA4 with a 510 Ohm pullup)
and the bed (heater PA2, thermistor PA1) are thermal models, not yet
fitted to a real T1. The tower endstops (PD4, PD14, PE10) and the probe
(PA3) read open, and the filament sensor (PE7) reads "present". Pins come
from FLSun's stock printer.cfg.

The image is the `klipper.bin` that Kiln OS flashes
(`stm32f103xe`, 8 MHz crystal, USART3, 28 KiB boot loader).
`qemu/flsun_t1_image.sh` puts it in a flash image:

```sh
make OUT=<out>/ menuconfig   # in a Klipper tree: STM32F103, 28KiB bootloader, 8 MHz crystal, USART3 PB11/PB10, 250000 baud
make OUT=<out>/
qemu/flsun_t1_image.sh <out>/klipper.bin t1-flash.bin
cp t1-flash.bin public/fw/      # for the page
KILN_VCLOCK=/tmp/t1.vclock ICOUNT=shift=0,align=off,sleep=on qemu/run_flsun_t1.sh t1-flash.bin
```

`py/config/t1-stage-a.cfg` is the first config (no motion): with
klippy on the emulated clock (`KILN_VCLOCK`), the board configures, the
hotend reaches 200 C and holds it, the bed heats, and `mcu_temp` reads
35 C. Images built from mainline Klipper and from Kiln's
Klipper tree both run.

The TMC5160s: each axis's driver sits on its own software SPI bus, as on
the board (`[tmc5160 ...]`'s `spi_software_*` pins), in SPI mode 3 with
40-bit datagrams. A reply carries the status byte and the register read
before, or the data written before, which is how Klipper checks every
write. The driver comes up as the chip does: GSTAT's reset flag set and
CHOPCONF 0x10410150, so TOFF is 0 (the driver is off) at 256 microsteps.
It moves only once Klipper has set it, by the microsteps its MRES gives,
and with DEDGE on both edges of the step pin. Also modeled: IOIN (version
0x30), DRV_STATUS (standstill, CS_ACTUAL from IHOLD_IRUN, no errors),
TSTEP and MSCNT from the steps. The drivers keep their settings over an
MCU reset. CHOPCONF changes are logged.

The delta: the machine counts the step pulses through the drivers and
moves the three carriages and the extruder. It uses FLSun's factory
calibration (delta_radius 171.22, arms 335, the towers at 210.82, 329.33
and 90 degrees, position_endstop 332). The endstops close at the top of
the towers. The effector comes from the carriages as in Klipper's delta
kinematics, and the probe closes 0.18 mm into a flat bed at z 0 (FLSun's
z_offset -0.18). The carriages start 50 mm below the top and keep their
places over a reset. The switches' changes and, once a second while
anything moves, the positions are logged with the effector's position.
The carriages' heights and the filament moved (mm) go to the bridge's
`motor_angle[0-3]`. The step and SPI pins send no level events.

`py/config/t1-stage-b.cfg` is the stock printer, from the printer.cfg of
FLSun's firmware 1.0.9.8: its pins, its four TMC5160s, its limits (1000
mm/s, 30000 mm/s2), PID, fan and probe values, and the factory
calibration. In lockstep (Node, klippy in
Pyodide):

```sh
node --experimental-wasm-jspi spike/lockstep_t1.mjs public/qemu/qemu-system-arm.js t1-flash.bin
```

klippy sets the drivers (32 microsteps on the towers, 16 on the extruder,
DEDGE on), clears their reset flags at the first enable, and G28 homes in
two touches to X0 Y0 Z332. PROBE at the center and at X60 Y40 reports
contact at z -0.014 and -0.010, within one tower step of the bed.
With the hotend hot (M109), G1 E10 moves the filament 10 mm, and
DUMP_TMC reads the driver back.
Natively (`KILN_VCLOCK`), the drivers' first enable, a burst of
synchronous SPI round trips, stalls klippy long enough to starve the
homing move ("Timer too close"); enabling the steppers before G28 avoids
it.

In the page: `/?engine=emulated&printer=flsunt1` runs the T1 with klippy
in lockstep (`public/fw/t1-flash.bin`, `/config/t1-stage-b.cfg`). The 3D
view has a delta (`src/view/deltaview.ts`): three towers, a carriage on
each at the height the board reports, the arm pairs, the effector, and a
fixed round bed. The nozzle is found from the carriages
(`src/sim/delta.ts`, as Klipper's delta kinematics), and the filament the
board counts lays the lines. The touchscreen runs on klippy's objects as
for the Creator 5. G28 homes to Z332, and a square at Z40 prints on the
bed.

The V400: `kiln-flsun-v400` is the V400's MKS Robin Nano V2, the same
STM32F103VE and link, so it runs the T1's image (FLSun ships one build
for both). Its pins come from FLSun's stock V400 printer.cfg: steppers PE3/PE2/!PE4, PE0/PB9/!PE1,
PB5/PB4/!PB8, extruder PD6/!PD3/!PB3; endstops PA15, PA12, PC4; the
leveling switch !PA11; hotend PC3/PC1 and bed PA0/PC0 (EPCOS 100K); the
filament sensor PA4. The geometry is the nominal calibration
(delta_radius 161.75, arms 345, the towers at 210, 330 and 90 degrees,
position_endstop 417), and the probe closes with the nozzle 16 mm above
the bed (FLSun's z_offset 16: the switch hangs below the nozzle).

Its drivers are TMC2209s, each on its own single-wire UART (`uart_pin`
PD5, PD7, PD4, PD9), which Klipper bit-bangs (`src/tmcuart.c`). The
driver timestamps the request's edges on the emulated clock, takes the
bit time from Klipper's sync byte (0xf5: five one-bit edges), decodes the
8N1 frames and checks the CRC. A write sets the register and counts in
IFCNT (Klipper reads it back to check the write); a read is answered 8
bit times after the request (sync 0x05, master address 0xff, the
register, the data, the CRC) by the line's level at the time the MCU
samples it, half a bit off its bit clock. The registers are the
TMC5160's model with the TMC2209's power-on values (TOFF 3), IOIN version
0x21, and 8 microsteps from the MS pins until GCONF's mstep_reg_select.

`py/config/v400-stage-b.cfg` is the stock V400, from FLSun's printer.cfg
"Vol:1.4" of 2023-06-21 (600 mm/s, 10000 mm/s2; FLSun's older
"Pad-Vol:1.2" has 400 and 8000), with the nominal calibration.
Natively and in lockstep (`MACHINE=kiln-flsun-v400 spike/lockstep_t1.mjs`,
which then uses that config), klippy sets the drivers over UART (16
microsteps, DEDGE on) with no retries, G28 homes to X0 Y0 Z417, PROBE
reports contact at z 0.000 and -0.008, G1 E10 moves 10 mm, and DUMP_TMC
reads version 0x21. In the page, `/?engine=emulated&printer=flsunv400`
runs it (the same view, scaled by its geometry); G28 homes to Z417 and a
square at Z40 prints.

The deltas run the bare hardware config. `&config=kiln` runs Kiln OS's
config of that printer (its `PRINT_START`, macros and extras), staged from
a Kiln OS tree with the FLSun printers (`py/kiln_flsun_config.py`,
`KILN_FLSUN=<tree> py/stage.sh`; no Kiln OS release has them yet). The page gives klippy the
printer's stock host name (`FLSunT1Pro`, `flsun-v400`).

With `server/` running (`docker compose -f server/docker-compose.yml up -d
--build`, `server/README.md`), an emulated printer also has a real
Moonraker on the LAN (:7125, OctoPrint-compatible: OrcaSlicer's **Upload
and Print** starts the print in the tab) and the real HelixScreen in its
bezel. Without it the page is as before; the kilnos.org build never
looks for it.
Its **Printer host** setting puts Moonraker and HelixScreen under the CPU
and memory of the T1's or the V400's host (measured on them), and the
**Host load** card shows their load against it (`server/README.md`).

#### The V400's accelerometer board

The V400's ADXL345 sits on a USB board of its own, with its own chip (an
STM32F103 clone) and Klipper on it. `qemu/hw/arm/kiln_adxl.c` (machine
`kiln-flsun-v400-adxl`) is that board: the chip's whole flash and its
controller, with the read protection FLSun sets, the USB device
controller with a host at the other end, SPI and the ADXL345. It boots
what FLSun ships, Klipper v0.10, and keeps what is written to its flash.

In the page it is the Peripherals card's **Accelerometer**, with
`&config=kiln`. Kiln OS can't use FLSun's firmware, so it does what it does
on the printer: it checks the board before Klipper starts, asks on the
screen (**Flash** or **Keep stock**), and flashes its own firmware in
place, over USB. The tool is Kiln's (`kiln-flsun-adxl`), as is Klipper's
side (`[kiln_flsun_mcu]`, `KILN_ADXL`, `KILN_ADXL_FLASH`);
`py/kiln_adxl.py` stands in for what starts it, the printer's init and its
root agent. The browser keeps the board's flash and Kiln's backup of
FLSun's firmware across reloads. The card has the board's cable, live;
**Roll back**, the tool's own rollback from that backup; and **As
shipped**, a board with FLSun's firmware and no backup. A flash is some
40,000 exchanges with the board, one after the other: about 2 minutes on
the printer, longer here, with the printer's clock nearly standing still
meanwhile.

`py/stage.sh` needs three things for it: a Kiln OS tree with the tool
(`KILN_FLSUN`; no release has it yet), a build of Kiln's firmware for the
board (`KILN_ADXL_FW=<dir>`: `klipper.bin`, `klipper.dict`,
`ramflash.bin`, `shim.bin`), and a dump of a board's flash as FLSun ships
it, 128 KB (`KILN_ADXL_FLASH=<file>`, or `stock.bin` in that folder). None
is in this repository. Without them the accelerometer is Klipper's code in
WebAssembly, already set up, with nothing to flash.

Natively, on a pty, with any Klipper built for the board (STM32F103, no
boot loader, USB) as the flash's start:

```sh
truncate -s 128K flash.bin && dd if=out/klipper.bin of=flash.bin conv=notrunc
qemu-system-arm -M kiln-flsun-v400-adxl,flash=flash.bin -display none -serial pty -icount shift=0,align=off,sleep=on
```

### The Flashforge AD5X's two boards

The AD5X's main board and toolhead board are the same N32G455 as the
Creator 5's heater and toolhead boards: `kiln-ad5x-mainboard` and
`kiln-ad5x-eboard` (`qemu/hw/arm/kiln_n32g455.c`) run Kiln OS's own
builds for them (`klipper/mcu-firmware/`, staged as
`public/fw/ad5x-mainboard.bin` and `ad5x-eboard.bin` by `py/stage.sh`).
The main board steps the CoreXY motors and Z through TMC2209s on
single-wire UARTs, heats the bed and reads the Y and Z switches and the
bed weighing board's probe line; the toolhead board heats the hotend
behind its 24 V switch and steps the extruder. What crosses between them
is `src/emu/ad5xworld.js`: the X switch is on the toolhead board, set
from the head's place on the main board. It also answers for the weighing
board on its host UART (tare, read: the nozzle's push on the bed), and is
the cutter, the lever at the frame's front left: the head touches it at
x 12 and has it fully in at x -1.3, and its Hall sensor (eboard PA2) rises
from 0.50 to 1.0, most of it at the end, as measured on one printer
(kilnos-labs/kiln-os#120). KILN_CUT_CALIBRATE starts at x 4, where that
lever is well touched, so it refuses here as it did there (v1.3.0).

Klippy runs Kiln OS's AD5X config (`py/kiln_ad5x_config.py`), from the
Kiln OS release tree the Creator 5's comes from; there is no
bare-hardware config. In the page: `?engine=emulated&printer=ad5x`.

Its IFS is on Flashforge's firmware, as Kiln OS drives it by default
(`src/emu/ad5xifs.js`, for `ifs.py`'s serial mode): four channels, each
with a strand that feeds and pulls move. One fed to the head reads on the
head's filament sensor (the toolhead board's ADC on PA3), and the extruder
carries it in its gears. At the bottom of the cutter's lever the blade
cuts it 25 mm past the sensor, so the IFS's stock 60 mm pull clears it.
The Peripherals card has the IFS's cable, its power, its four spools and
its faults. A spool that runs out empties its channel at once; the strand's
end follows the extruder through the tube, and the head's sensor clears when
it has passed. A channel can jam (the IFS stalls, state 127), and the IFS
can fail to home (state 126). With the cable out its port stays, silent.
Kiln OS's own firmware for the IFS (`ifs.py`'s MCU mode) isn't emulated.
The 3D view draws the printer from photos of it (`src/view/ad5x.ts`); a
spool shows where its channel holds one.

Without the browser, on a Kiln OS tree (a check before a release):

```sh
KILN=<Kiln OS tree> node --experimental-wasm-jspi spike/lockstep_ad5x.mjs public/qemu/qemu-system-arm.js public/fw
```

It homes, heats, loads, changes and unloads filament, and exits with 1 if a
step goes wrong. `STEPS` is a list of its own: G-code, spools that run out,
IFS faults, waits (the script's head has them all). It needs `public/` as
`py/stage.sh` makes it, and Node 24 or later.

Natively: run each board with `KILN_VCLOCK=<file> -icount
shift=0,align=off,sleep=on` on a pty, and klippy on the main board's
clock (`KILN_VCLOCK=<main board's file>`); the X switch has no host
there (home X in the page, or `SET_KINEMATIC_POSITION`).

### The Sovol M1D

The M1D (`?printer=m1d`) runs in the tab like the Creator 5 and the AD5X:
Klipper's own MCU code in WebAssembly, klippy in Pyodide, in lockstep. It
isn't on Kiln OS but on Sovol's fork of Klipper, which kilnos-labs
publishes (https://github.com/kilnos-labs/klipper-sovol-m1d, GPLv3).
`src/m1d/` has it built, so a fresh clone and kilnos.org run it as they are.
To build it again (another revision, or `py/kiln_lockstep.py` changed):

    py/m1d/stage_m1d.sh

clones it, builds the boards (docker with Emscripten; `arm-none-eabi-gcc` for
the real builds' dictionaries) and packs klippy, all into `src/m1d/`.

The config is this repository's own, `py/m1d/config/`: the printer's pins,
currents and distances, with macros written for the simulator. Sovol's has no
license, so none of it is here. Ours homes, levels, changes nozzles, loads and
unloads filament (`LOAD_FILAMENT`, `UNLOAD_FILAMENT`) and prints
(`START_PRINT`, `END_PRINT`, pause, resume, cancel); it has no camera
calibration, copy or mirror prints, or resume after a power cut. Don't put it
on a real M1D.

Your own printer's Klipper and config run too, and stay on your computer.
They go into `public/m1d/` (git-ignored), which the dev server's page takes
instead when it's there, and which no build takes along:

    py/m1d/save_m1d.sh sovol@PRINTER
    py/m1d/stage_m1d.sh m1d.tar.gz

`py/m1d/save_m1d.sh` copies only what is needed, into `m1d.tar.gz`:
`~/klipper`, the config's `.cfg` files and the screen's filament settings, no
passwords or account. Add-ons put on the printer since are left out.

Its seven boards are three builds: the USB-to-CAN bridge and the motion
board (STM32F407) and five STM32F103s, two of them the toolheads. They sit
on a CAN bus (`src/emu/canbus.js`) and run Klipper's own `canserial.c`; their
ids on it are the ones Sovol builds into every M1D. The F103's chips the
printer needs are in the board layer: the bed probe's LDC1612, the LIS2DW
accelerometers, the fans' tachometers.

Around them (`src/emu/m1dworld.js`): the two heads on the gantry and its
four Z motors, the endstops, the bed under the eddy coil, the six docks and
the lock that takes a nozzle along, the calibration switch, the feeder's six
channels, the heaters and the fans. The Peripherals card has the filaments,
the nozzles in their docks, and the two boards the printer does without: the
chamber heater (out, on a new one) and the feeder.

`node --experimental-wasm-jspi mcu/test/m1d.mjs` homes it, levels the
gantry, changes nozzles and loads a filament without the page
(`npm run test:m1d`).

Its touchscreen is upstream HelixScreen, which knows the printer
(`PRINTER=m1d helix/build.sh`, `PRINTER=m1d py/stage_helix.sh`; the release
`helix/RELEASE` names has it built).

Not here: Sovol's own touchscreen program, and its nozzle calibration by
camera. The bus carries every frame at once and in order: no arbitration, no
errors. The heaters' powers and masses, how far the filaments run and what
turns the lock are estimates.

#### Your own firmware on its emulated boards

To try a firmware before flashing it, build it from any Klipper tree,
Sovol's or stock, and run the files on the seven boards in QEMU
(`qemu/hw/arm/kiln_m1d.c`), in Node:

    qemu/wasm/build.sh <QEMU v11.1.4 checkout>      # once: public/qemu/
    py/m1d/stage_firmware.sh <Klipper checkout>     # build/m1d-firmware/
    npm run m1d:firmware
    npm run m1d:firmware -- G28 "M109 S200" "G1 X100 Y100 F9000"

It builds what is committed there, and runs that tree's klippy with the
boards in lockstep and the printer around them. A line of G-code that fails
ends it with exit code 1; `mcu/test/m1dfirmware.mjs` has the rest (faults,
filaments, a config of your own). Nothing runs outside Node, and nothing
goes near a printer.

Sovol's Klipper gets the config in `py/m1d/config/`. Stock Klipper gets
`py/m1d/stock/printer.cfg`, a start with T0 only: homing, leveling, a bed
mesh, heating and printing work. Of the nozzle changer it has only the
carriage, homed and parked out of T0's way; the feeder isn't in it.

It can't show how a GD32 differs from the STM32 the boards are emulated as,
the boot loaders and the flashing, or the CAN bus's errors.

### The same tests on every printer with several heads

`mcu/test/heads.mjs` runs one set of tests on each printer that uses Kiln's
shared code for several heads: changes by hand, moves into the docks refused,
prints, a change that fails in a print, then `RESUME` or a cancel, heaters and
sensors that fail, an emergency stop, homing and the mesh, and above all that
no nozzle gets below the bed. What a printer has of its own is in `heads-c5.mjs` and
`heads-m1d.mjs`; another one needs a file like these. How a printer finds
its nozzles' places (a bowl, a camera, a switch) is in Kiln OS's description
of it, which picks the test; a way with no test yet is listed as a gap.

    KILN=<Kiln OS checkout> py/stage_kiln.sh        # Creator 5
    KILN=<Kiln OS checkout> py/m1d/stage_kiln.sh    # M1D, on its QEMU boards
    npm run test:heads                              # all; or: -- m1d docks

The checkout needs `klipper/common/kiln-multihead.cfg` and, for the M1D,
`docs/multihead/m1d`.

### The Snapmaker U1

The U1 (`?printer=u1`) runs in the tab like the Creator 5 and the AD5X: its
main board (AT32F403A) and its four toolhead boards (AT32F415) as Klipper's
own MCU code in WebAssembly, under Snapmaker's own klippy and config, all
from the Klipper source Snapmaker publishes
(https://github.com/Snapmaker/u1-klipper, GPLv3, release 2.1.0). `src/u1/` has
it built, so a fresh clone and kilnos.org run it as they are. To build it
again (needs `arm-none-eabi-gcc` and docker):

    py/u1/stage_u1_wasm.sh

It clones that source into `build/u1/`, builds both boards twice (for the
chips, with Snapmaker's `lava/at32f403a_config` and `at32f415_config`, for
the real builds' dictionaries, and as WebAssembly, `mcu/build.sh`) and packs
klippy. Nothing in it comes from the printer's own firmware file. Snapmaker's
code for the toolheads' coil and the power-loss check runs as it is, on
stand-ins for the chip maker's library (`mcu/board/at32/`).

`npm run test:u1` homes it, changes heads, calibrates on the hole under the
plate, unloads and loads a lane, and prints on two heads, a printer each at
the same time; `node --experimental-wasm-jspi mcu/test/u1.mjs hole` runs one
of them.

The same firmware as it would be flashed runs on five QEMU machines
(`qemu/hw/arm/kiln_u1.c`) with `?engine=emulated&printer=u1`:

    git clone https://github.com/Snapmaker/u1-klipper.git
    git -C u1-klipper checkout 7ac453b5      # release 2.1.0
    py/stage.sh && py/u1/stage_u1.sh u1-klipper

`py/u1/stage_u1.sh` puts both images in `public/fw/` (`u1-main.bin`,
`u1-head.bin`) and klippy in `public/klippy/u1.zip`. The QEMU build has to be
of this tree (`qemu/setup.sh`, `qemu/wasm/build.sh`): an older one still has
the docks, feeders and heaters in it and doesn't go with this `u1world.js`.
`npm run test:u1 -- --qemu` is the test above on these boards.

Both kinds of boards have their motors, the drivers and the walls the motors
stall at (`qemu/hw/arm/kiln_u1_motion.h`), and the same printer around them.

Modeled around the boards (`src/emu/u1world.js`): the four docks and the
hall sensors that tell a parked head from a held one, each head's
inductance coil over the bed (homing Z, the mesh, the XYZ offset
calibration's hole), the feeders with their switches, the heaters, the top
cover's fans, and the supplies klippy switches at start (`lava_io`). The
host's RFID readers, two FM175xx on SPI, are `py/u1/host/spidev.py`.
Snapmaker's reader takes only MIFARE Classic tags with its signature, so
the tags the page can make read as no spool, as on the printer; a dump of
a real one can be loaded from a file.

Not here: HelixScreen for it (the touchscreen is the sim's own), Snapmaker's
touchscreen and the other programs on its host, its flow calculator, its
cameras (and the detection that runs on them), and its cloud (paho-mqtt has
no broker). The heads' accelerometers read 0. The plate's
thickness, the calibration hole's size and how the coils' frequency follows
the bed are guesses. The simulated engine (`?engine=sim&printer=u1`) has the same model
and its tool changes without any firmware.

### Firmware images

The images the boards boot aren't in this repository; `public/fw/` is
git-ignored. The Creator 5's come from a Kiln OS checkout's build
(`firmware/builds/creator5/<version>/`); `py/stage.sh` puts them there
(`KILN_FW=<that folder>`). The FLSun T1 and V400 share one,
`public/fw/t1-flash.bin`: Klipper built for their mainboard and made into a
flash image with `qemu/flsun_t1_image.sh` (above). The U1's two are built by
`py/u1/stage_u1.sh` (above). A board whose image is
missing says which file the page looked for.

### In the browser

`qemu/wasm/build.sh <QEMU v11.1.4 checkout>` builds the same machine for
the browser (in QEMU's emsdk cross image, `emsdk-wasm64-cross.docker`)
and puts `qemu-system-arm.js`/`.wasm` (19 MB) in `public/qemu/`; copy a
firmware image to `public/fw/` ("Firmware images", above) and open
`/emu.html` (`npm run dev`). The
build carries QEMU's proposed wasm64 TCG backend (Kohei Tokunaga's v4
series, not merged; `qemu/wasm/0001-*.patch` is it rebased onto v11.1.4),
which compiles hot code to wasm. QEMU runs on its own threads over shared
memory (the page is cross-origin isolated, `vite.config.ts`); the page
reads the machine's bridge (`KilnBridge` in the machine: the clock,
USART0's bytes both ways, the event records) with atomics. In Chromium:
stage B at 1.00x real time, or about 9x with "Run as fast as possible"
(the bridge's `KB_FREE_RUN` flag). `qemu/wasm/run_node.mjs` runs it under
Node.

### Klippy in the page, in lockstep

`/emu.html` with "Klippy in lockstep" runs the whole printer on the
board's clock: klippy itself (Kiln's tree, unmodified) under Pyodide,
with the emulated board. The machine's lockstep mode (`KB_LOCKSTEP`)
parks the board at an idle point once it reaches the host's limit, or
50 us after it sends bytes (the serial line's latency), and holds the
clock there; klippy's clock is the board's, so klippy does its work while
nothing moves, then lets the board run to its next timer
(`py/kiln_lockstep.py`: a reactor whose "sleep" is that run, klippy's
serialqueue without its thread, a pyserial stand-in). Klippy's C helper is
built for Pyodide (`py/build_chelper.sh`, Emscripten 5.0.3 like Pyodide
314; `py/chelper_wasm.c` adds a one-pass serialqueue step and the settable
clock). The page wires them up (`src/emu/kilnboard.js`: the bridge;
`src/emu/klippyhost.js`: `/dev/kiln`, the board's UART, and
`/dev/kiln-gcode`, klippy's G-code terminal, as Pyodide devices).
`py/stage.sh` puts Pyodide, klippy's tree and chelper in `public/`.

Stage A: klippy configures the board ("Configured MCU", 600.000 MHz, a
round trip of zero: the board stands still while klippy works), and
`SET_PIN PIN=chamber_light VALUE=1` typed in the page drives PB5 high on
the emulated chip. Real time, or about 12x with "Run as fast as possible"
(in lockstep the pace is klippy's: it waits before letting the board run
on). `spike/lockstep_klippy.mjs` runs the same under Node.

## Next

`docs/feature-gaps.md` lists what the default page doesn't do yet.

- Stage B in lockstep: the motors under klippy's moves, shown in the 3D
  view; the screen panel on klippy's objects.
- G-code reaches klippy at its next wake (up to a second of emulated time
  when idle): a page-side "attention" to park the board early.
- A WebSocket transport, so the screen can drive a real printer.

## License

Two licenses, by directory; each file says which in its header
(`SPDX-License-Identifier`).

- **Everything outside `qemu/`**: GNU GPL v3 or later (`LICENSE`): the
  page, the simulated printer, klippy's lockstep host (`py/`, with
  Klipper's klippy, GPLv3), the spikes. The committed WebAssembly builds
  come from GPLv3 sources: `src/mcu/wasm/` from Klipper, `src/u1/` from
  Snapmaker's, `src/m1d/` from
  Sovol's fork of it, `src/motor/wasm/`
  from Kiln OS's step glue with SimpleFOC (MIT) compiled in; their
  `BUILD.txt` says which versions.
- **`qemu/`**: the emulated boards are QEMU machines, so this directory
  follows QEMU, which as a whole is GNU GPL v2 (`qemu/COPYING`):
  - our machines (`qemu/hw/arm/kiln_*`) and scripts: GPL v2 or later;
  - the patches (`qemu/patches/`, `qemu/wasm/0002-*`) change QEMU files
    and are under those files' licenses: GPL-2.0-or-later
    (`target/arm/ptw.c`, `m_helper.c`, `helper-defs.h`,
    `hw/timer/armv7m_systick.c`, `include/exec/icount.h`, the wasm
    backend's `tcg/wasm64.c`), LGPL-2.1-or-later (`accel/tcg/cputlb.c`,
    `cpu-exec.c`, `target/arm/tcg/translate.c`, `op_helper.c`,
    `target/arm/cpu.h`) or MIT (the icount and timer files in `accel/tcg/`
    and `util/`, the backend's `tcg-target.*`); files with no license
    header (`include/qemu/timer.h`, build files) are GPL v2, QEMU's
    default;
  - `qemu/wasm/0001-*` is the wasm64 TCG backend series (Kohei
    Tokunaga, v4) rebased onto v11.1.4, under its files' own headers.

  A QEMU built from v11.1.4 with these patches is GPL v2; its source is
  QEMU v11.1.4 plus this directory.

Dependencies keep their own licenses: three.js (MIT), Pyodide (MPL-2.0,
staged into `public/pyodide/`, not committed).
