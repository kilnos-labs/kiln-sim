#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Klipper's MCU code in WebAssembly, one module per Creator 5 board
# (src/mcu/wasm/<board>.mjs/.wasm/.dict): Kiln OS's Klipper firmware tree
# (with its MCU patches) and this repo's board layer (mcu/board/: a
# virtual clock, serial queues, pin events, Kiln's step glue on simulated
# power stages, the frequency counter on a simulated input) in place of
# the chip. Each board's options (clock, MCU name, the WANT_* features,
# edge optimization, PWM_MAX, the step glue, the frequency counter) come
# from Kiln's own build config and the real board's dictionary, so the
# simulated board answers klippy with the real one's command set
# (mcu/check_dicts.py compares them).
#
# usage: [KILN=<Kiln OS checkout>] mcu/build.sh [board...]
#   boards: main eboard heater level (the Creator 5's) adxl (default: these),
#   ad5x-main ad5x-eboard ad5x-ifs (the AD5X's), m1d-bridge m1d-f407
#   m1d-f103 (the Sovol M1D's: py/m1d/stage_m1d.sh), u1-main u1-head (the
#   Snapmaker U1's: py/u1/stage_u1_wasm.sh), flsun-main (the FLSun
#   T1's and V400's mainboard, one build for both: an STM32F103VE each).
#   adxl: the V400's accelerometer, a USB board (STM32F103) that is only an
#   ADXL345. Kiln has no build of these two, so their configs and the
#   dictionaries of native builds of them on the same Klipper tree are here
#   (mcu/configs/). KILN defaults to
#   ~/workspace/kiln-c5-dl: firmware/builds/klipper-mainline (its patched
#   Klipper tree, never written to: linked into build/mcu/<board>/tree),
#   klipper/mcu-configs, klipper/creator5/motor, firmware/builds/creator5,
#   firmware/builds/simplefoc (SimpleFOC, pinned: Kiln's
#   tools/fetch_simplefoc.sh; SIMPLEFOC= for another).
#   Needs gcc (Klipper's own build makes the command tables and the data
#   dictionary) and emcc (Emscripten 4.x).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
KILN=${KILN:-$HOME/workspace/kiln-c5-dl}
KLIPPER=$KILN/firmware/builds/klipper-mainline
MOTOR=$KILN/klipper/creator5/motor
SIMPLEFOC=${SIMPLEFOC:-$KILN/firmware/builds/simplefoc}
DICTS=
DEST=${DEST:-$HERE/../src/mcu/wasm}
BOARDS=("$@")
[ ${#BOARDS[@]} -gt 0 ] || BOARDS=(main eboard heater level adxl)
# The Sovol M1D's boards run Sovol's Klipper, which isn't in this
# repository: M1D is the folder py/m1d/stage_m1d.sh made, with that Klipper
# (the published one, or a printer's own from its owner's backup) and the
# real builds' config and dictionary (fw/). Seven boards, three
# builds: the CAN bridge, the other STM32F407 and the five STM32F103s
case " ${BOARDS[*]} " in
    *" m1d-"*)
        for b in "${BOARDS[@]}"; do
            [[ $b = m1d-* ]] || { echo "the M1D's boards are built by themselves" >&2; exit 1; }
        done
        KLIPPER=${M1D:?the folder py/m1d/stage_m1d.sh made}/klipper ;;
    # The Snapmaker U1's run Snapmaker's published Klipper: U1 is the folder
    # py/u1/stage_u1_wasm.sh made, as the M1D's
    *" u1-"*)
        for b in "${BOARDS[@]}"; do
            [[ $b = u1-* ]] || { echo "the U1's boards are built by themselves" >&2; exit 1; }
        done
        KLIPPER=${U1:?the folder py/u1/stage_u1_wasm.sh made}/klipper ;;
    *) # The real boards' dictionaries from the same Klipper revision as the tree
        DICTS=$KILN/firmware/builds/creator5/$(git -C "$KLIPPER" describe --tags --always)
        # not built here: the ones Kiln keeps of what its printers run
        [ -d "$DICTS" ] || DICTS=$KILN/klipper/mcu-dicts/creator5/$(cat "$KILN/klipper/mcu-dicts/FLASHED_CREATOR5" 2>/dev/null || echo none)
        [ -d "$DICTS" ] || { echo "no real build for $(basename "$DICTS") in $(dirname "$DICTS")" >&2; exit 1; } ;;
esac
declare -A KCONF=([main]=creator5-mainboard-stageb [eboard]=creator5-eboard [heater]=creator5-heaterboard [level]=creator5-levelboard [adxl]=flsunv400-adxl [flsun-main]=flsun-main
    [ad5x-main]=ad5x-mainboard [ad5x-eboard]=ad5x-eboard [ad5x-ifs]=ad5x-ifs
    [m1d-bridge]=m1d-bridge [m1d-f407]=m1d-f407 [m1d-f103]=m1d-f103
    [u1-main]=u1-main [u1-head]=u1-head)
declare -A DICT=([main]=mainboard-stageb [eboard]=eboard [heater]=heaterboard [level]=levelboard [adxl]=flsunv400-adxl)
# The AD5X's dictionaries: the ones Kiln keeps of what the printers run
AD5X_DICTS=$KILN/klipper/mcu-dicts
declare -A DICT_FILE=([adxl]=$HERE/configs/flsunv400-adxl.dict [flsun-main]=$HERE/configs/flsun-main.dict
    [m1d-bridge]=${M1D:-}/fw/bridge.dict
    [m1d-f407]=${M1D:-}/fw/f407.dict [m1d-f103]=${M1D:-}/fw/f103.dict
    [u1-main]=${U1:-}/fw/main.dict [u1-head]=${U1:-}/fw/head.dict)
if [ -d "$AD5X_DICTS" ]; then
    DICT_FILE[ad5x-main]=$AD5X_DICTS/$(cat "$AD5X_DICTS/FLASHED")/mainboard.dict
    DICT_FILE[ad5x-eboard]=$AD5X_DICTS/$(cat "$AD5X_DICTS/FLASHED")/eboard.dict
    DICT_FILE[ad5x-ifs]=$AD5X_DICTS/$(cat "$AD5X_DICTS/FLASHED_IFS")/ifs.dict
fi
mkdir -p "$DEST"

# One board's WebAssembly module from its native build's sources: board,
# build dir, variant (one; the main board's demo or foc), C flags
link_variant() {
    local b=$1 W=$2 v=$3 CFLAGS=$4
    local VW=$W/wasm-$v name=$b vflags=""
    [ "$v" = foc ] && name=$b-foc
    [ "$v" = demo ] && vflags="-DSIM_CONTROL_HZ=2000"
    mkdir -p "$VW"
    local objs=() o rel src obj
    while read -r o; do
        rel=${o#"$W/native/"}
        src=$W/tree/${rel%.o}.c
        obj=$VW/$(echo "$rel" | tr / _)
        # sched.c: run_tasks kept out of sched_main, whose setjmp makes
        # Emscripten send every call in it through JS (invoke_*): the
        # scheduler's loop then calls irq_wait and irq_poll directly
        local fl=""
        [ "$rel" = src/sched.o ] && fl=-fno-inline
        [ "$rel" = src/debugcmds.o ] && fl=-Dcommand_decode_ptr=wasm_debug_ptr
        # the demo: the glue's stage C calls to sim_demo.c's (only here)
        [ "$v" = demo ] && [ "$rel" = src/stepglue/stepglue.o ] && \
            fl="-Dstagec_create=sim_demo_stagec_create -Dstagec_run=sim_demo_stagec_run -Dstagec_voltage=sim_demo_stagec_voltage"
        # shellcheck disable=SC2086
        emcc $CFLAGS $vflags $fl -c "$src" -o "$obj" &
        objs+=("$obj")
    done < <(find "$W/native/src" -name '*.o' | sort)
    # The main board's motors. The demo: sim_demo.c. Else the C++: Kiln's
    # SimpleFOC side of the step glue, SimpleFOC itself (pinned and
    # patched, firmware/builds/simplefoc: Kiln's tools/fetch_simplefoc.sh)
    # with Kiln's Arduino shim, as Kiln's firmware.mk builds them, and the
    # motor model
    if [ "$v" = demo ]; then
        # shellcheck disable=SC2086
        emcc $CFLAGS $vflags -I$HERE/board -c "$HERE/board/sim_demo.c" -o "$VW/sim_demo.o" &
        objs+=("$VW/sim_demo.o")
    elif [ "$v" = foc ]; then
        local FOC=$SIMPLEFOC/Arduino-FOC/src DRV=$SIMPLEFOC/Arduino-FOC-drivers/src
        local CXXFLAGS="-std=c++17 -O2 -fno-exceptions -fno-rtti -fno-threadsafe-statics
 -DSIMPLEFOC_DISABLE_DEBUG -I$MOTOR/shim -I$FOC -I$DRV -I$MOTOR/stepglue -I$MOTOR/stagec
 -I$MOTOR/sim -I$HERE/board"
        for src in "$FOC"/common/base_classes/FOCMotor.cpp "$FOC"/common/base_classes/CurrentSense.cpp \
                   "$FOC"/common/base_classes/Sensor.cpp "$FOC"/common/foc_utils.cpp \
                   "$FOC"/common/lowpass_filter.cpp "$FOC"/common/pid.cpp "$FOC"/common/time_utils.cpp \
                   "$FOC"/communication/SimpleFOCDebug.cpp "$FOC"/StepperMotor.cpp \
                   "$FOC"/drivers/StepperDriver4PWM.cpp "$FOC"/current_sense/GenericCurrentSense.cpp \
                   "$FOC"/sensors/GenericSensor.cpp \
                   "$DRV"/encoders/MXLEMMING_observer/MXLEMMINGObserverSensor.cpp \
                   "$MOTOR"/shim/arduino_shim.cpp "$MOTOR"/stepglue/stepglue_foc.cpp \
                   "$MOTOR"/stagec/stagec_foc.cpp "$MOTOR"/sim/hybrid_stepper.cpp \
                   "$HERE"/board/sim_plant.cpp; do
            obj=$VW/cxx_$(basename "${src%.cpp}").o
            # shellcheck disable=SC2086
            em++ $CXXFLAGS -c "$src" -o "$obj" &
            objs+=("$obj")
        done
    fi
    wait
    # shellcheck disable=SC2086
    emcc $CFLAGS -c "$W/native/compile_time_request.c" -o "$VW/ctr.o"
    local exports=_wasm_main,_wasm_grant,_wasm_now,_wasm_rx,_wasm_tx,_wasm_events,_wasm_events_lost,_wasm_set_input,_wasm_set_adc,_wasm_get_output,_malloc,_free
    grep -q '^CONFIG_SIM_C5_MOTORS=y' "$W/.config" && exports+=,_wasm_motor_position,_wasm_motor_on,_wasm_motor_angle,_wasm_plant_model,_wasm_shake_ripple,_wasm_shake_axis,_wasm_shake_read
    grep -q '^CONFIG_SIM_FREQCOUNT=y' "$W/.config" && exports+=,_wasm_set_freq
    grep -q '^CONFIG_SIM_ADXL345=y' "$W/.config" && exports+=,_wasm_set_accel
    grep -q '^CONFIG_SIM_CAN=y' "$W/.config" && exports+=,_wasm_set_uuid
    grep -q '^CONFIG_SIM_LDC1612=y' "$W/.config" && exports+=,_wasm_set_freq
    grep -q '^CONFIG_SIM_LIS2DW_SW=y' "$W/.config" && exports+=,_wasm_lis2dw
    grep -q '^CONFIG_SIM_DELTA=y' "$W/.config" && exports+=,_wasm_delta,_wasm_delta_switches,_wasm_delta_axes,_wasm_delta_drivers
    grep -q '^CONFIG_SIM_TACHO=y' "$W/.config" && exports+=,_wasm_set_tacho
    grep -q '^CONFIG_SIM_LIS2DW=y' "$W/.config" && exports+=,_wasm_lis_on,_wasm_lis_push
    grep -q '^CONFIG_SIM_U1_MAIN=y' "$W/.config" && exports+=,_wasm_u1_axes,_wasm_u1_bed_top
    grep -q '^CONFIG_SIM_U1_HEAD=y' "$W/.config" && exports+=,_wasm_u1_axes,_wasm_set_freq
    # Asyncify: only the scheduler's path to irq_wait (the one place a board
    # waits for the host) and command_reset unwind; the timer code (the
    # motor control) needs no instrumentation
    local noasync="['irq_poll','timer_dispatch_many','sched_timer_dispatch','*_event','FOCMotor::*','StepperMotor::*','Sensor::*','GenericSensor::*','MXLEMMINGObserverSensor::*','GenericCurrentSense::*','StepperDriver4PWM::*','stagec_*','stepglue_*','trsync_*','trigger_analog_update']"
    # shellcheck disable=SC2086
    em++ -O2 ${MCU_LDFLAGS:-} "${objs[@]}" "$VW/ctr.o" \
        -sASYNCIFY "-sASYNCIFY_REMOVE=$noasync" -sMODULARIZE -sEXPORT_ES6 -sEXPORT_NAME=createKlipperMcu \
        -sENVIRONMENT=web,worker,node -sALLOW_MEMORY_GROWTH -sSTACK_SIZE=262144 \
        -sEXPORTED_FUNCTIONS=$exports \
        -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAPF64,ccall \
        -o "$DEST/$name.mjs"
}

build_board() {
    local b=$1 W=$HERE/../build/mcu/$1
    local kconf=$KILN/klipper/mcu-configs/${KCONF[$b]}.mainline.config
    local dict=${DICT_FILE[$b]:-$DICTS/${DICT[$b]:-}.dict}
    # a board Kiln has no build of: its config from here
    if [ -f "$HERE/configs/${KCONF[$b]}.config" ]; then
        kconf=$HERE/configs/${KCONF[$b]}.config
    fi
    [[ $b = m1d-* ]] && kconf=$M1D/fw/${b#m1d-}.config
    [[ $b = u1-* ]] && kconf=$U1/fw/${b#u1-}.config
    rm -rf "${W:?}"
    mkdir -p "$W/tree"
    (cd "$KLIPPER" && git ls-files) | while read -r f; do
        mkdir -p "$W/tree/$(dirname "$f")"
        ln -s "$KLIPPER/$f" "$W/tree/$f"
    done
    rm -f "$W/tree/src/simulator/"*
    # the TMC drivers' UART: a driver that answers (board/tmcuart.c)
    rm "$W/tree/src/tmcuart.c"
    cp "$HERE/board/tmcuart.c" "$W/tree/src/tmcuart.c"
    cp "$HERE"/board/*.c "$HERE"/board/*.h "$HERE/board/Kconfig" "$HERE/board/Makefile" "$W/tree/src/simulator/"
    rm "$W/tree/src/simulator/tmcuart.c"
    if [[ $b = u1-* ]]; then
        # Snapmaker's code for its chips (sim_u1.c): the vendor library it
        # uses is at32.h, and it reads the flash through at32_flash_byte
        cp -r "$HERE/board/at32" "$W/tree/src/simulator/"
        cp "$HERE/../qemu/hw/arm/kiln_u1_motion.h" "$W/tree/src/simulator/"
        local h
        for h in at32f415_crm at32f415_tmr at32f403a at32f403a_407_crm at32f403a_407_tmr; do
            echo '#include "at32.h"' > "$W/tree/src/simulator/at32/$h.h"
        done
        rm "$W/tree/src/stm32/Kconfig" "$W/tree/src/stm32/power_loss_check.c"
        touch "$W/tree/src/stm32/Kconfig"
        sed 's/\*((uint8_t\*)read_addr)/at32_flash_byte(read_addr)/' "$KLIPPER/src/stm32/power_loss_check.c" > "$W/tree/src/stm32/power_loss_check.c"
        grep -q 'at32_flash_byte(read_addr)' "$W/tree/src/stm32/power_loss_check.c" \
            || { echo "power_loss_check.c no longer reads the flash as it did" >&2; exit 1; }
    fi
    python3 "$HERE/gen_board.py" "$dict" > "$W/tree/src/simulator/board_dict.c"
    if [[ $b != m1d-* && $b != u1-* ]]; then # (Kiln's step glue, not in others' Klipper)
    mkdir -p "$W/tree/src/stepglue"
    # the demo maps these calls of the glue (sim_demo.c): they must be there
    local fn
    for fn in stagec_create stagec_run stagec_voltage; do
        grep -q "$fn(ch, " "$MOTOR/stepglue/stepglue.c" || { echo "stepglue.c no longer calls $fn" >&2; exit 1; }
    done
    for f in stepglue/stepglue.c stepglue/stepglue_klipper.c stagec/stagec.c \
             stepglue/stepglue.h stepglue/stepglue_hw.h stepglue/stepglue_klipper.h \
             stepglue/stepglue_foc.h stagec/stagec.h stagec/stagec_foc.h; do
        ln -s "$MOTOR/$f" "$W/tree/src/stepglue/$(basename "$f")"
    done
    fi
    # The board's Kconfig: the simulator target with the real board's
    # settings and features
    {
        echo "CONFIG_LOW_LEVEL_OPTIONS=y"
        echo "CONFIG_MACH_SIMU=y"
        grep -E '^CONFIG_(MCU|CLOCK_FREQ|SERIAL_BAUD|WANT_[A-Z0-9_]+|NEED_[A-Z0-9_]+|INLINE_STEPPER_HACK)=|^# CONFIG_(WANT|NEED)_[A-Z0-9_]+ is not set' "$kconf"
        # A chip whose real build shows Klipper's optional-features menu
        # (N32G45x, small flash): what it leaves out stays out here
        if grep -qE '^CONFIG_(MACH_N32G455|MACH_N32G430|HAVE_LIMITED_CODE_SIZE)=y' "$kconf"; then
            echo "CONFIG_SIM_OPTIONAL_FEATURES=y"
            local opt
            for opt in $(grep -ohE '^config (WANT|NEED)_[A-Z0-9_]+' "$KLIPPER/src/Kconfig" | cut -d' ' -f2 | sort -u); do
                grep -qE "^CONFIG_$opt=y|^# CONFIG_$opt is not set" "$kconf" || echo "# CONFIG_$opt is not set"
            done
        fi
        grep -q '^CONFIG_HAVE_STEPPER_OPTIMIZED_BOTH_EDGE=y' "$kconf" && echo "CONFIG_SIM_OPTIMIZED_EDGE=y"
        grep -q '^CONFIG_GD32H7_CREATOR5_MOTORS=y' "$kconf" && echo "CONFIG_SIM_C5_MOTORS=y"
        grep -q '^CONFIG_STM32_FREQCOUNT=y' "$kconf" && echo "CONFIG_SIM_FREQCOUNT=y"
        # The real chip's SPI and I2C (the GD32H7 port has neither)
        python3 -c "import json,sys; 'spi_bus' in json.load(open(sys.argv[1]))['enumerations'] and print('CONFIG_SIM_SPI_I2C=y')" "$dict"
        python3 -c "import json,sys; v=json.load(open(sys.argv[1]))['config'].get('PWM_MAX'); v and print('CONFIG_SIM_PWM_MAX=%d' % v)" "$dict"
        # the accelerometer board: the chip on its SPI bus (sim_adxl345.c)
        [ "$b" = adxl ] && echo "CONFIG_SIM_ADXL345=y"
        # the FLSuns' mainboard: the delta around it (sim_delta.c)
        [ "$b" = flsun-main ] && echo "CONFIG_SIM_DELTA=y"
        # the M1D's boards: a CAN port, and their TMC2209s at address 3
        [[ $b = m1d-* ]] && printf 'CONFIG_SIM_CAN=y\nCONFIG_SIM_TMC_ADDR=3\n'
        # its STM32F103s: the toolheads' chips and the fans' tachometers
        # (the world says which board has them: src/emu/m1dworld.js)
        [ "$b" = m1d-f103 ] && printf 'CONFIG_SIM_%s=y\n' LDC1612 LIS2DW_SW TACHO
        # the U1's: what its pins are at the start, and its TMC2209s' address
        if [[ $b = u1-* ]]; then
            grep '^CONFIG_INITIAL_PINS=' "$kconf"
            [ "$b" = u1-main ] && echo "CONFIG_SIM_U1_MAIN=y" || printf 'CONFIG_SIM_U1_HEAD=y\nCONFIG_SIM_TMC_ADDR=3\n'
        fi
        true
        # the Creator 5's toolhead: its accelerometer (sim_lis2dw.c)
        [ "$b" = eboard ] && echo "CONFIG_SIM_LIS2DW=y"
    } > "$W/.config"
    make -s -C "$W/tree" KCONFIG_CONFIG="$W/.config" OUT="$W/native/" olddefconfig >/dev/null
    # Klipper's build up to its command tables and dictionary (no link: the
    # C++ side is linked with emcc below)
    make -s -C "$W/tree" KCONFIG_CONFIG="$W/.config" OUT="$W/native/" -j16 \
        "$W/native/compile_time_request.o" >/dev/null
    test -f "$W/native/compile_time_request.c" -a -f "$W/native/klipper.dict"

    # The same sources, with emcc
    local extra=""
    grep -q '^CONFIG_SIM_C5_MOTORS=y' "$W/.config" && \
        extra="-I$W/tree/src/stepglue -DSTEPGLUE_VPIN_BASE=192 -DSTEPGLUE_STAGEC=1"
    grep -q '^CONFIG_SIM_CAN=y' "$W/.config" && extra+=" -I$W/tree/lib/fast-hash"
    [[ $b = u1-* ]] && extra+=" -I$W/tree/src/simulator/at32"
    local CFLAGS="-std=gnu11 -O2 -Wall -Wno-unused-function -ffunction-sections -fdata-sections
 -fno-delete-null-pointer-checks -Wno-unknown-attributes -I$W/native/ -I$W/tree/src -I$W/native/board-generic/ $extra"
    # The main board twice: main (the demo: Kiln's glue at 2 kHz on ideal
    # motors, sim_demo.c) and main-foc (SimpleFOC, stage C and the motor
    # model, the real board's control path); the others once
    local variants=(one)
    grep -q '^CONFIG_SIM_C5_MOTORS=y' "$W/.config" && variants=(demo foc)
    local v
    for v in "${variants[@]}"; do
        link_variant "$b" "$W" "$v" "$CFLAGS"
    done
    cp "$W/native/klipper.dict" "$DEST/$b.dict"
    local names=("$b") n
    [ "$b" = main ] && names+=("$b-foc")
    for n in "${names[@]}"; do
        [[ $n = m1d-* || $n = u1-* ]] && { echo "$n: its own Klipper $(git -C "$KLIPPER" rev-parse --short HEAD), emcc $(emcc --version | head -1 | sed 's/.*) //')"; continue; }
        echo "$n: Kiln $(git -C "$KILN" rev-parse --short HEAD), Klipper $(git -C "$KLIPPER" describe --always --tags 2>/dev/null), real dict $(basename "$(dirname "$dict")")/$(basename "$dict"), emcc $(emcc --version | head -1 | sed 's/.*) //')"
    done >> "$DEST/BUILD.txt.new"
}

rm -f "$DEST/BUILD.txt.new"
for b in "${BOARDS[@]}"; do
    echo "== $b"
    build_board "$b"
done
# the boards not rebuilt keep their lines
for b in main main-foc eboard heater level adxl flsun-main ad5x-main ad5x-eboard ad5x-ifs m1d-bridge m1d-f407 m1d-f103 u1-main u1-head; do
    grep -q "^$b: " "$DEST/BUILD.txt.new" || grep "^$b: " "$DEST/BUILD.txt" >> "$DEST/BUILD.txt.new" 2>/dev/null || true
done
sort -o "$DEST/BUILD.txt" "$DEST/BUILD.txt.new"
rm -f "$DEST/BUILD.txt.new"
for b in "${BOARDS[@]}"; do
    python3 "$HERE/check_dicts.py" "${DICT_FILE[$b]:-$DICTS/${DICT[$b]:-}.dict}" "$DEST/$b.dict"
done
ls -la "$DEST"
