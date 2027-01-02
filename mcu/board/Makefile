# Klipper's MCU code in WebAssembly (kiln-sim mcu/board/): replaces
# src/simulator/Makefile in the build tree

dirs-y += src/simulator src/generic

src-y += simulator/main.c simulator/gpio.c simulator/timer.c
src-y += simulator/board_dict.c
src-y += generic/crc16_ccitt.c generic/alloc.c
src-y += generic/timer_irq.c
ifeq ($(CONFIG_SIM_CAN),y)
# (can.c includes canserial.c and fasthash.c)
CFLAGS += -Ilib/fast-hash
src-y += simulator/can.c
else
src-y += simulator/serial.c generic/serial_irq.c
endif
src-$(CONFIG_SIM_FREQCOUNT) += simulator/freqcount.c
src-$(CONFIG_SIM_ADXL345) += simulator/sim_adxl345.c
src-$(CONFIG_SIM_LDC1612) += simulator/sim_ldc1612.c
src-$(CONFIG_SIM_LIS2DW_SW) += simulator/sim_lis2dw_sw.c
src-$(CONFIG_SIM_DELTA) += simulator/sim_delta.c simulator/sim_tmc5160.c
src-$(CONFIG_SIM_LIS2DW) += simulator/sim_lis2dw.c
# The Snapmaker U1's: Snapmaker's own code for its chips, on at32/at32.h
ifneq ($(CONFIG_SIM_U1_MAIN)$(CONFIG_SIM_U1_HEAD),)
CFLAGS += -Isrc/simulator/at32
dirs-y += src/stm32
src-y += simulator/sim_u1.c stm32/inductance_coil.c stm32/power_loss_check.c
CFLAGS_klipper.elf += -lm
endif

# Kiln's step glue, as the GD32H7 build has it (mcu/build.sh links its
# sources into src/stepglue/), on simulated power stages (c5_motor.c). Its
# C++ side (SimpleFOC, stepglue_foc.cpp, stagec_foc.cpp) and the motor
# model (sim_plant.cpp) mcu/build.sh compiles and links itself: Klipper's
# build here only makes the command tables and the dictionary
ifeq ($(CONFIG_SIM_C5_MOTORS),y)
CFLAGS += -Isrc/stepglue -DSTEPGLUE_VPIN_BASE=192 -DSTEPGLUE_STAGEC=1
CFLAGS_klipper.elf += -lm
dirs-y += src/stepglue
src-y += simulator/c5_motor.c simulator/sim_shake.c
src-y += stepglue/stepglue.c stepglue/stepglue_klipper.c stepglue/stagec.c
endif
