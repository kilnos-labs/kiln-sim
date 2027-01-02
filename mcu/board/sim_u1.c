// The Snapmaker U1's boards in WebAssembly: what on them is too fast for
// the host to see, as qemu/hw/arm/kiln_u1.c has it on the emulated ones.
//
//  - the main board (AT32F403A): the X, Y and Z motors, stepped as their
//    drivers are set (microsteps, both edges, off), the walls they stall
//    at and the drivers' stall outputs (kiln_u1_motion.h); the X and Y
//    drivers, TMC2240s on SPI
//  - a toolhead (AT32F415): the extruder's motor; the coil that looks at
//    the bed
//
// The drivers on UARTs are tmcuart.c's. The pins are the ones in
// Snapmaker's published configuration (u1-klipper lava/printer.cfg). The
// rest (docks, feeders, heaters, switches) is src/emu/u1world.js.
//
// The chips' own parts that Snapmaker's MCU code works by their registers
// (inductance_coil.c, power_loss_check.c) are in at32/at32.h.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

#include <math.h> // lround
#include <string.h> // memset
#include "autoconf.h" // CONFIG_SIM_U1_HEAD
#include "at32/at32.h"
#include "board/misc.h" // timer_read_time
#include "command.h" // DECL_CONSTANT
#include "sched.h" // sched_add_timer
#include "sim_tmcuart.h" // tmcuart_regs
#include "sim_u1.h"
#include "wasm_board.h"

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define EXPORT
#endif

#define PIN(port, n) (((port) - 'A') * 16 + (n))
enum { GCONF = 0x00, GSTAT = 0x01, IOIN = 0x04, ADC_VSUPPLY_AIN = 0x50
       , ADC_TEMP = 0x51, MSCNT = 0x6a, CHOPCONF = 0x6c };
#define EN_PIN PIN('B', 2) // on every board, low: the motors on

static uint8_t level[256];

// A driver's settings: microsteps, a step on both edges; 0: it is off
static unsigned
driver_steps(const uint32_t *regs, int mstep_pins, int *dedge)
{
    uint32_t chop = regs[CHOPCONF];
    if (!(chop & 0xf))
        return 0;
    *dedge = chop >> 29 & 1;
    // a TMC2209 without mstep_reg_select takes its MS pins: 8
    if (mstep_pins && !(regs[GCONF] >> 7 & 1))
        return 8;
    unsigned mres = chop >> 24 & 0xf;
    return 256 >> (mres > 8 ? 8 : mres);
}

// The driver's place in its sine table: up with the direction pin low
// (Klipper checks it against its step count)
static void
count_mscnt(uint32_t *regs, int dir, unsigned microsteps)
{
    regs[MSCNT] = (regs[MSCNT] + (dir ? -1 : 1) * (int)(256 / microsteps)) & 1023;
}


/****************************************************************
 * The main board
 ****************************************************************/

#if CONFIG_SIM_U1_MAIN
#include "kiln_u1_motion.h"

// The motors' places, for the host: read, and set before the start (it
// keeps them over a reset of the board)
EXPORT double *wasm_u1_axes(void) { return u1_pos; }
EXPORT void wasm_u1_bed_top(double z) { u1_bed_top = z; }

// `up`: the direction pin's level for a move Klipper counts up
static const struct { uint8_t step, dir, up; } motors[U1_MOTORS] = {
    { PIN('C', 11), PIN('C', 12), 0 },  // stepper_x: !PC12
    { PIN('D', 2), PIN('B', 3), 1 },    // stepper_y
    { PIN('E', 7), PIN('E', 8), 1 },    // stepper_z
};
#define Z_UART PIN('B', 4)

// The X and Y drivers, each alone on its bus (spi2, spi4)
#define SPI2 0
#define SPI4 6
static struct { uint32_t regs[128]; uint8_t last; } tmc2240[2];

void
u1_drivers_init(void)
{
    for (int i = 0; i < 2; i++) {
        tmc2240[i].regs[IOIN] = 0x40000000;             // VERSION 0x40
        tmc2240[i].regs[ADC_TEMP] = 2038 + 231;         // 30 C
        tmc2240[i].regs[ADC_VSUPPLY_AIN] = 0x00000a3c;  // 24 V
    }
}
DECL_INIT(u1_drivers_init);

// A datagram: the address (bit 7: write) and 32 bits. The answer is the
// status byte and the register the datagram before named
void
u1_spi(uint8_t bus, uint8_t receive_data, uint8_t len, uint8_t *data)
{
    if (len != 5 || (bus != SPI2 && bus != SPI4)) {
        if (receive_data)
            memset(data, 0, len);
        return;
    }
    uint32_t *regs = tmc2240[bus == SPI4].regs;
    uint8_t *last = &tmc2240[bus == SPI4].last, addr = data[0] & 0x7f;
    uint32_t out = regs[*last], in = ((uint32_t)data[1] << 24 | data[2] << 16
                                      | data[3] << 8 | data[4]);
    if (data[0] & 0x80 && addr != IOIN && addr != ADC_VSUPPLY_AIN
        && addr != ADC_TEMP && addr != MSCNT)
        regs[addr] = addr == GSTAT ? 0 : in;            // GSTAT: cleared
    *last = addr;
    if (receive_data) {
        data[0] = 0;
        data[1] = out >> 24;
        data[2] = out >> 16;
        data[3] = out >> 8;
        data[4] = out;
    }
}

static void
step_pin(int m, int rising)
{
    uint32_t *regs = m == U1_Z ? tmcuart_regs(Z_UART) : tmc2240[m].regs;
    int dedge = 0;
    unsigned microsteps = regs ? driver_steps(regs, m == U1_Z, &dedge) : 0;
    if (!microsteps || level[EN_PIN] || (!rising && !dedge))
        return;
    int dir = level[motors[m].dir];
    double mm = u1_step_mm(m, microsteps);
    if (u1_step(m, dir == motors[m].up ? mm : -mm))
        count_mscnt(regs, dir, microsteps);
}

// An output pin written; 1: nothing in it for the host
int
u1_out(uint8_t pin, uint8_t val)
{
    int changed = level[pin] != val;
    level[pin] = val;
    for (int m = 0; m < U1_MOTORS; m++) {
        if (pin == motors[m].step) {
            if (changed)
                step_pin(m, val);
            return 1;
        }
        if (pin == motors[m].dir)
            return 1;
    }
    return 0;
}

// The drivers' stall outputs: X's and Y's DIAG0 low, Z's DIAG high; -1:
// another pin
int
u1_in(uint8_t pin)
{
    switch (pin) {
    case PIN('C', 10): return !u1_stalled[U1_A];
    case PIN('C', 14): return !u1_stalled[U1_B];
    case PIN('C', 15): return u1_stalled[U1_Z];
    }
    return -1;
}
#endif


/****************************************************************
 * A toolhead
 ****************************************************************/

#if CONFIG_SIM_U1_HEAD

#define E_STEP PIN('A', 8)
#define E_DIR PIN('A', 9)
#define E_UART PIN('A', 15)
#define E_MM_TURN 4.95

// Filament the extruder has moved, mm
static double filament;
EXPORT double *wasm_u1_axes(void) { return &filament; }

int
u1_out(uint8_t pin, uint8_t val)
{
    int changed = level[pin] != val;
    level[pin] = val;
    if (pin == E_DIR)
        return 1;
    if (pin != E_STEP)
        return 0;
    uint32_t *regs = tmcuart_regs(E_UART);
    int dedge = 0;
    unsigned microsteps = regs ? driver_steps(regs, 1, &dedge) : 0;
    if (changed && microsteps && !level[EN_PIN] && (val || dedge)) {
        int dir = level[E_DIR];
        filament += (dir ? 1 : -1) * E_MM_TURN / (200. * microsteps);
        count_mscnt(regs, dir, microsteps);
    }
    return 1;
}
int u1_in(uint8_t pin) { (void)pin; return -1; }

// The accelerometer (SC7A20, spi1): none yet, it reads 0
void
u1_spi(uint8_t bus, uint8_t receive_data, uint8_t len, uint8_t *data)
{
    (void)bus;
    if (receive_data)
        memset(data, 0, len);
}

// The coil's oscillation is TMR2's clock. Every time TMR2 has counted its
// pulses, TMR5 captures the core clock's ticks they took and starts over:
// its interrupt is Snapmaker's InputCapture_IRQHandler
static double coil_hz;
static struct timer coil_timer;
EXPORT void wasm_set_freq(double hz) { coil_hz = hz; }

static uint_fast8_t
coil_event(struct timer *t)
{
    double ticks = coil_hz > 0. ? (at32_tmr[2].pr + 1.) * CONFIG_CLOCK_FREQ / coil_hz : 0.;
    if (!ticks) { // not told yet
        t->waketime += CONFIG_CLOCK_FREQ / 1000;
        return SF_RESCHEDULE;
    }
    at32_tmr[5].c1dt = lround(ticks);
    // (written whole: the handler clears a flag by writing 0 to it and 1 to
    // the others, which on the chip leaves those as they are)
    at32_tmr[5].ists = TMR_C1_FLAG;
    at32_tmr[5].handler();
    t->waketime += at32_tmr[5].c1dt;
    return SF_RESCHEDULE;
}

static void
coil_start(void)
{
    if (!at32_tmr[5].on || !at32_tmr[5].handler || !(at32_tmr[5].irqs & TMR_C1_INT))
        return;
    sched_del_timer(&coil_timer);
    coil_timer.func = coil_event;
    coil_timer.waketime = timer_read_time() + CONFIG_CLOCK_FREQ / 1000;
    sched_add_timer(&coil_timer);
}
#else
static void coil_start(void) {}
#endif


/****************************************************************
 * The chips' timers and flash (at32/at32.h)
 ****************************************************************/

struct at32_tmr at32_tmr[AT32_TIMERS];
struct at32_gpio at32_gpio[5];

void
tmr_counter_enable(struct at32_tmr *t, int on)
{
    t->on = on;
    coil_start();
}

// The two sectors of flash the power-loss record is in: erased at every
// start (the boards keep nothing). Kept inverted, so that is so before any
// code runs
static uint8_t flash[2 * AT32_SECTOR];
static int
flash_at(uint32_t addr)
{
    return addr >= AT32_RECORD_FLASH && addr - AT32_RECORD_FLASH < sizeof(flash)
        ? (int)(addr - AT32_RECORD_FLASH) : -1;
}
uint8_t
at32_flash_byte(uint32_t addr)
{
    int i = flash_at(addr);
    return i < 0 ? 0xff : ~flash[i];
}
flash_status_type
flash_halfword_program(uint32_t addr, uint16_t v)
{
    int i = flash_at(addr);
    if (i >= 0) {
        flash[i] |= ~v;
        flash[i + 1] |= ~v >> 8;
    }
    return FLASH_OPERATE_DONE;
}
flash_status_type
flash_sector_erase(uint32_t addr)
{
    int i = flash_at(addr);
    if (i >= 0)
        memset(&flash[i], 0, AT32_SECTOR);
    return FLASH_OPERATE_DONE;
}
