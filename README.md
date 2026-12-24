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

The page opens on the Creator 5 Pro running Kiln OS's own Klipper (its
three boards in WebAssembly, Kiln's klippy and config) with Kiln's
HelixScreen on the touchscreen (`helix/`). Klipper needs WebAssembly JSPI
(Chrome 137 or later, Edge); other browsers get the simulated printer.
HelixScreen also needs the page cross-origin isolated (shared memory for
its threads): the dev server sends the headers, and on a host that can't,
a service worker does on the first visit (one reload, over HTTPS or
localhost); where neither works the sim's own touchscreen takes its place.

- `?engine=sim`: the simulated printer below (TypeScript, any printer);
  `?printer=ad5x` implies it.
- `?screen=sim`: the sim's own touchscreen instead of HelixScreen.
- `?printer=ad5x` or `?printer=creator5pro` and `?speed=20` set the
  printer and the simulation speed at load; the touchscreen's Settings
  change both.

In Christmas week (December 20 to 26) it snows, and the touchscreen starts
with a snowball fight (`sleigh/`). `?xmas=1` shows it any day, `?xmas=0`
never.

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
  emulated deltas and AD5X, and the emulated Creator 5 on Kiln OS's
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
  - the AD5X's IFS (`src/emu/ad5xifs.js`): its cable, its power and its
    four spools;
  - the deltas' level switch, plugged in or not (Kiln OS's config).

  Adding a reader or a dryer restarts the printer; plugging it in and out,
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

`py/config/t1-stage-b.cfg` is the stock printer: its pins, its four
TMC5160s and the factory calibration. In lockstep (Node, klippy in
Pyodide):

```sh
node --experimental-wasm-jspi spike/lockstep_t1.mjs public/qemu/qemu-system-arm.js t1-flash.bin
```

klippy sets the drivers (32 microsteps on the towers, 16 on the extruder,
DEDGE on), clears their reset flags at the first enable, and G28 homes in
two touches to X0 Y0 Z332. PROBE at the center and at X60 Y40 reports
contact at z -0.014 and -0.010, within one tower step of the bed.
G1 E10 moves the filament 10 mm, and DUMP_TMC reads the driver back.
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

`py/config/v400-stage-b.cfg` is the stock V400 with FLSun's PID values.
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
the cutter, the lever at the frame's front left: the head pushes it in
from x 1 to its bottom at x -2, and its Hall sensor (eboard PA2) follows.
KILN_CUT_CALIBRATE finds that bottom.

Klippy runs Kiln OS's AD5X config (`py/kiln_ad5x_config.py`), from the
Kiln OS release tree the Creator 5's comes from; there is no
bare-hardware config. In the page: `?engine=emulated&printer=ad5x`.

Its IFS is on Flashforge's firmware, as Kiln OS drives it by default
(`src/emu/ad5xifs.js`, for `ifs.py`'s serial mode): four channels, each
with a strand that feeds and pulls move. One fed to the head reads on the
head's filament sensor (the toolhead board's ADC on PA3), and the extruder
carries it in its gears. At the bottom of the cutter's lever the blade
cuts it 25 mm past the sensor, so the IFS's stock 60 mm pull clears it.
The Peripherals card has the IFS's cable, its power and its four spools.
Kiln OS's own firmware for the IFS (`ifs.py`'s MCU mode) isn't emulated.
The 3D view draws the printer from photos of it (`src/view/ad5x.ts`); a
spool shows where its channel holds one.

Natively: run each board with `KILN_VCLOCK=<file> -icount
shift=0,align=off,sleep=on` on a pty, and klippy on the main board's
clock (`KILN_VCLOCK=<main board's file>`); the X switch has no host
there (home X in the page, or `SET_KINEMATIC_POSITION`).

### In the browser

`qemu/wasm/build.sh <QEMU v11.1.4 checkout>` builds the same machine for
the browser (in QEMU's emsdk cross image, `emsdk-wasm64-cross.docker`)
and puts `qemu-system-arm.js`/`.wasm` (19 MB) in `public/qemu/`; copy a
firmware image to `public/fw/` and open `/emu.html` (`npm run dev`). The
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
  come from GPLv3 sources: `src/mcu/wasm/` from Klipper, `src/motor/wasm/`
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
