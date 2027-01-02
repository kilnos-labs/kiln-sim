// Klipper's MCU code in WebAssembly: pins. The real board's pin names and
// numbers (board_dict.c, from its dictionary), so a printer's own config
// resolves. Output changes are events with their clock, for the host's
// models (steppers, heaters, fans); inputs and ADC readings are what the
// host sets (an input the host never set reads its pull-up).
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

#include <stdint.h>
#include "autoconf.h" // CONFIG_SIM_C5_MOTORS
#include "board/gpio.h" // gpio_out_write
#include "command.h" // DECL_CONSTANT
#include "i2ccmds.h" // I2C_BUS_SUCCESS
#include "sched.h" // sched_shutdown
#include "wasm_board.h"
#if CONFIG_SIM_C5_MOTORS
#include "stepglue_klipper.h" // stepglue_vpin_write
#endif
#if CONFIG_SIM_LDC1612
#include "sim_ldc1612.h" // ldc1612_i2c_read
#endif
#if CONFIG_SIM_LIS2DW_SW
#include "sim_lis2dw_sw.h" // lis2dw_out
#endif
#if CONFIG_SIM_DELTA
#include "sim_delta.h" // delta_out
#endif
#define SIM_U1 (CONFIG_SIM_U1_MAIN || CONFIG_SIM_U1_HEAD)
#if SIM_U1
#include "sim_u1.h" // u1_out
#endif

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define EXPORT
#endif

#if SIM_U1
#define I2C_BUS_SUCCESS 0 // (Snapmaker's older Klipper has no status)
#endif

#define NPINS 256
#if CONFIG_SIM_C5_MOTORS
#define IS_VPIN(p) ((p) >= STEPGLUE_VPIN_BASE && (p) < STEPGLUE_VPIN_BASE + 9)
#else
#define IS_VPIN(p) 0
#endif

DECL_CONSTANT_STR("MCU", CONFIG_MCU);
#if CONFIG_SIM_PWM_MAX
DECL_CONSTANT("PWM_MAX", CONFIG_SIM_PWM_MAX);
#endif

static uint8_t out_level[NPINS], in_level[NPINS], in_set[NPINS], pull[NPINS];
#if CONFIG_SIM_C5_MOTORS
// Each motor's steps as the glue counts them (its dir pin: 1 forward)
static int32_t motor_pos[3];
EXPORT int wasm_motor_position(int ch) { return ch >= 0 && ch < 3 ? motor_pos[ch] : 0; }
#endif
static uint16_t adc_value[NPINS];

// Output events: clock (64 bit), pin, value (0/1; hardware PWM: the duty
// with bit 31 set); the host drains them
#define EVQ 65536
static struct { uint64_t clock; uint32_t value; uint16_t pin; } evq[EVQ];
static uint32_t ev_head, ev_tail, ev_lost;

static void
event(uint8_t pin, uint32_t value)
{
    if (ev_head - ev_tail >= EVQ) {
        ev_lost++;
        return;
    }
    evq[ev_head % EVQ].clock = wasm_clock64();
    evq[ev_head % EVQ].pin = pin;
    evq[ev_head % EVQ].value = value;
    ev_head++;
}

// Copies out up to max events as 3 doubles each: clock, pin, value
EXPORT int
wasm_events(double *out, int max)
{
    int n = 0;
    while (n < max && ev_tail != ev_head) {
        out[3 * n] = (double)evq[ev_tail % EVQ].clock;
        out[3 * n + 1] = evq[ev_tail % EVQ].pin;
        out[3 * n + 2] = evq[ev_tail % EVQ].value;
        ev_tail++;
        n++;
    }
    return n;
}

EXPORT int wasm_events_lost(void) { return ev_lost; }
EXPORT void
wasm_set_input(int pin, int v)
{
    if (pin >= 0 && pin < NPINS) {
        in_level[pin] = !!v;
        in_set[pin] = 1;
    }
}
EXPORT void wasm_set_adc(int pin, int v) { if (pin >= 0 && pin < NPINS) adc_value[pin] = v; }
EXPORT int wasm_get_output(int pin) { return pin >= 0 && pin < NPINS ? out_level[pin] : 0; }

#if CONFIG_SIM_TACHO
// Inputs that swing by themselves, faster than the host could set them: a
// fan's tachometer. Each keeps its phase (half periods) when its rate
// changes
static struct { double rate, phase; uint64_t at; } tacho[NPINS];
static double
tacho_phase(int pin)
{
    return tacho[pin].phase
        + (double)(wasm_clock64() - tacho[pin].at) * tacho[pin].rate;
}
EXPORT void
wasm_set_tacho(int pin, double hz)
{
    if (pin < 0 || pin >= NPINS)
        return;
    tacho[pin].phase = tacho_phase(pin);
    tacho[pin].at = wasm_clock64();
    tacho[pin].rate = 2. * hz / CONFIG_CLOCK_FREQ;
}
#endif

struct gpio_out
gpio_out_setup(uint8_t pin, uint8_t val)
{
    struct gpio_out g = { .pin = pin };
    gpio_out_write(g, val);
    return g;
}
void
gpio_out_reset(struct gpio_out g, uint8_t val)
{
    gpio_out_write(g, val);
}
void
gpio_out_write(struct gpio_out g, uint8_t val)
{
    val = !!val;
#if CONFIG_SIM_C5_MOTORS
    if (IS_VPIN(g.pin)) {
        out_level[g.pin] = val;
        stepglue_vpin_write(g.pin, val);
        return;
    }
#endif
#if CONFIG_SIM_LIS2DW_SW
    if (lis2dw_out(g.pin, val)) {
        out_level[g.pin] = val;
        return;
    }
#endif
#if CONFIG_SIM_DELTA
    if (delta_out(g.pin, val)) {
        out_level[g.pin] = val;
        return;
    }
#endif
#if SIM_U1
    if (u1_out(g.pin, val)) {
        out_level[g.pin] = val;
        return;
    }
#endif
    if (out_level[g.pin] != val) {
        out_level[g.pin] = val;
        event(g.pin, val);
    }
}
void
gpio_out_toggle_noirq(struct gpio_out g)
{
#if CONFIG_SIM_C5_MOTORS
    if (IS_VPIN(g.pin)) {
        uint32_t n = g.pin - STEPGLUE_VPIN_BASE;
        out_level[g.pin] = !out_level[g.pin];
        if (n % 3 == 0)
            motor_pos[n / 3] += out_level[g.pin - n % 3 + 1] ? 1 : -1;
        stepglue_vpin_toggle(g.pin);
        return;
    }
#endif
    gpio_out_write(g, !out_level[g.pin]);
}
void
gpio_out_toggle(struct gpio_out g)
{
    gpio_out_toggle_noirq(g);
}

struct gpio_in
gpio_in_setup(uint8_t pin, int8_t pull_up)
{
    if (IS_VPIN(pin))
        shutdown("Not a valid pin");
    pull[pin] = pull_up > 0;
    return (struct gpio_in){ .pin = pin };
}
void gpio_in_reset(struct gpio_in g, int8_t pull_up) { pull[g.pin] = pull_up > 0; }
uint8_t
gpio_in_read(struct gpio_in g)
{
#if CONFIG_SIM_LIS2DW_SW
    int v = lis2dw_in(g.pin);
    if (v >= 0)
        return v;
#endif
#if CONFIG_SIM_DELTA
    int bit = delta_in(g.pin);
    if (bit >= 0)
        return bit;
#endif
#if SIM_U1
    int u1 = u1_in(g.pin);
    if (u1 >= 0)
        return u1;
#endif
#if CONFIG_SIM_TACHO
    if (tacho[g.pin].rate)
        return (uint64_t)tacho_phase(g.pin) & 1;
#endif
    return in_set[g.pin] ? in_level[g.pin] : pull[g.pin];
}

// Hardware PWM: one event per duty change (0 to PWM_MAX)
struct gpio_pwm
gpio_pwm_setup(uint8_t pin, uint32_t cycle_time, uint32_t val)
{
    (void)cycle_time;
    struct gpio_pwm g = { .pin = pin };
    gpio_pwm_write(g, val);
    return g;
}
void
gpio_pwm_write(struct gpio_pwm g, uint32_t val)
{
    event(g.pin, 0x80000000u | val);
}

struct gpio_adc
gpio_adc_setup(uint8_t pin)
{
    if (IS_VPIN(pin))
        shutdown("Not a valid ADC pin");
    return (struct gpio_adc){ .pin = pin };
}
// debug_read and debug_write's memory (mcu/build.sh names this for
// debugcmds.c): the chip's own addresses don't exist here. What klippy reads
// is the GD32H757's factory calibration of its temperature sensor
// (temperature_mcu): the ADC's counts at 25 C and -40 C, values of ours
// (src/emu/thermal.js sets ADC_TEMPERATURE by them). The rest reads 0
void *
wasm_debug_ptr(uint32_t addr)
{
    static uint16_t factory[2];
    static uint32_t none;
    factory[0] = 993;
    factory[1] = 799;
    none = 0;
    if (addr == 0x1FF0F7C0 || addr == 0x1FF0F7C2)
        return &factory[(addr - 0x1FF0F7C0) / 2];
    return &none;
}

uint32_t gpio_adc_sample(struct gpio_adc g) { (void)g; return 0; }
uint16_t gpio_adc_read(struct gpio_adc g) { return adc_value[g.pin]; }
void gpio_adc_cancel_sample(struct gpio_adc g) { (void)g; }

// SPI and I2C: no devices, reads return zeros; on a board that is an
// ADXL345 (SIM_ADXL345, sim_adxl345.c) its SPI bus has the chip, on the
// Creator 5's toolhead board its LIS2DW (SIM_LIS2DW, sim_lis2dw.c); on one
// with an LDC1612 (SIM_LDC1612, sim_ldc1612.c) its I2C bus has that
#if CONFIG_SIM_ADXL345
#include "sim_adxl345.h"
#endif
#if CONFIG_SIM_LIS2DW
#include "sim_lis2dw.h"
#endif
struct spi_config
spi_setup(uint32_t bus, uint8_t mode, uint32_t rate)
{
    (void)rate;
    return (struct spi_config){ .bus = bus, .mode = mode };
}
void spi_prepare(struct spi_config config) { (void)config; }
void
spi_transfer(struct spi_config config, uint8_t receive_data, uint8_t len, uint8_t *data)
{
    (void)config;
#if CONFIG_SIM_ADXL345
    adxl345_spi(receive_data, len, data);
    return;
#elif CONFIG_SIM_LIS2DW
    lis2dw_spi(receive_data, len, data);
    return;
#elif SIM_U1
    u1_spi(config.bus, receive_data, len, data);
    return;
#endif
    if (receive_data)
        for (int i = 0; i < len; i++)
            data[i] = 0;
}

struct i2c_config
i2c_setup(uint32_t bus, uint32_t rate, uint8_t addr)
{
    (void)rate;
    return (struct i2c_config){ .bus = bus, .addr = addr };
}
int
i2c_write(struct i2c_config config, uint8_t write_len, uint8_t *write)
{
#if CONFIG_SIM_LDC1612
    return ldc1612_i2c_write(config.addr, write_len, write);
#endif
    (void)config; (void)write_len; (void)write;
    return I2C_BUS_SUCCESS;
}
int
i2c_read(struct i2c_config config, uint8_t reg_len, uint8_t *reg
         , uint8_t read_len, uint8_t *read)
{
#if CONFIG_SIM_LDC1612
    return ldc1612_i2c_read(config.addr, reg_len, reg, read_len, read);
#endif
    (void)config; (void)reg_len; (void)reg;
    for (int i = 0; i < read_len; i++)
        read[i] = 0;
    return I2C_BUS_SUCCESS;
}
