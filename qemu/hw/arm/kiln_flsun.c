/*
 * Kiln simulator: the STM32F103VE (Cortex-M3, 72 MHz) of FLSun's delta
 * mainboards, running the Klipper image Kiln OS builds for
 * them (stm32f103xe target, 8 MHz crystal, serial on USART3 PB11/PB10 at
 * 250000 baud; the application at 0x08007000, after the MKS boot loader,
 * which isn't emulated: the core starts at the application). Two
 * machines, one board each, with the same chip and image: kiln-flsun-t1
 * (the T1 / T1 Pro, TMC5160 drivers on software SPI) and kiln-flsun-v400
 * (the V400's MKS Robin Nano V2, TMC2209 drivers on single-wire UART).
 *
 * Modeled: flash, 64 KiB SRAM, system memory (flash size, unique ID);
 * RCC ready bits (Klipper's clock setup waits on them); GPIO A-G in the
 * STM32F1 layout (CRL/CRH modes, ODR/BSRR/BRR outputs, IDR from outputs,
 * pulls or the host's levels); USART3 (SR/DR, the host link, over the
 * browser bridge or a chardev); ADC1 and ADC2 in the STM32F1 layout
 * (calibration done at once, software start, the channel in SQR3, the
 * internal temperature sensor on channel 16, 14 us a conversion, DR, SR's
 * flags cleared by writing 0); the independent watchdog (a reset when it
 * isn't fed); the DWT cycle counter (Klipper's clock). Every other
 * peripheral register reads back what was written.
 *
 * The board's world (pins in the Board tables below): the hotend and the
 * bed as first-order thermal models; the stepper drivers (microsteps,
 * double-edge stepping, on/off as Klipper sets them over SPI or UART);
 * the delta: the step pulses move the three carriages and the extruder
 * through the drivers, the tower endstops close at the top, and the probe
 * closes when the effector reaches its trigger height (the effector from
 * the carriages, as Klipper's delta kinematics); the filament sensor
 * "filament present". The temperatures go out as events (type 7: unit 0
 * hotend, 1 bed, value centi-C), the carriages' heights and the filament
 * moved (mm) in the bridge's motor_angle[0-3]; the switches' changes are
 * logged (-D) with the effector's position.
 *
 * Pins from FLSun's stock printer.cfg files; register layouts from Klipper's
 * lib/stm32f1. Built on the Creator 5 N32G455 machine (kiln_n32g455.c).
 *
 * Copyright (C) 2026  Hunter Laux
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#include "qemu/osdep.h"
#include <math.h>
#include "qemu/units.h"
#include "qapi/error.h"
#include "qemu/error-report.h"
#include "qemu/log.h"
#include "qemu/timer.h"
#include "hw/core/boards.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/qdev-clock.h"
#include "hw/core/clock.h"
#include "hw/core/irq.h"
#include "hw/arm/armv7m.h"
#include "hw/arm/boot.h"
#include "hw/arm/machines-qom.h"
#include "target/arm/cpu.h"
#include "exec/icount.h"
#include "system/address-spaces.h"
#include "system/system.h"
#include "system/reset.h"
#include "system/runstate.h"
#include "chardev/char-fe.h"
#include "kiln_common.h"

#define CPU_HZ          72000000ULL
#define FLASH_BASE      0x08000000
#define FLASH_SIZE      (512 * KiB)
#define APP_BASE        0x08007000   /* after the MKS boot loader (28 KiB) */
#define SRAM_BASE       0x20000000
#define SRAM_SIZE       (64 * KiB)
#define SYSMEM_BASE     0x1ffff000
#define SYSMEM_SIZE     0x800
#define PERIPH_BASE     0x40000000
#define PERIPH_SIZE     0x20000000
#define RCC_BASE        0x40021000
#define GPIO_BASE       0x40010800   /* A; B-G every 0x400 */
#define NPORTS          7
#define USART3_BASE     0x40004800
#define USART3_IRQ      39
#define USART_BAUD      250000
#define IWDG_BASE       0x40003000
#define ADC1_BASE       0x40012400
#define ADC2_BASE       0x40012800
#define DWT_BASE        0xe0001000
#define NUM_IRQ         68

static ARMv7MState armv7m;
static MemoryRegion flash, flash_alias, sram, sysmem;

/****************************************************************
 * Peripheral registers without a model: a sparse store
 ****************************************************************/

static GHashTable *regs, *touched;
static MemoryRegion periph_mr;

static uint32_t store_get(hwaddr a)
{
    return GPOINTER_TO_UINT(g_hash_table_lookup(regs, GUINT_TO_POINTER(a)));
}

static void store_set(hwaddr a, uint32_t v)
{
    g_hash_table_insert(regs, GUINT_TO_POINTER(a), GUINT_TO_POINTER(v));
}

static void log_block(hwaddr a, bool write)
{
    hwaddr block = a & ~0x3ffULL;
    if (!g_hash_table_contains(touched, GUINT_TO_POINTER(block))) {
        g_hash_table_add(touched, GUINT_TO_POINTER(block));
        qemu_log_mask(LOG_UNIMP, "kiln-flsun: first %s in peripheral block 0x%08"
                      HWADDR_PRIx " (at 0x%08" HWADDR_PRIx ")\n",
                      write ? "write" : "read", block, a);
    }
}

static uint64_t periph_read(void *opaque, hwaddr off, unsigned size)
{
    hwaddr a = PERIPH_BASE + off;
    log_block(a, false);
    return store_get(a & ~3ULL) >> ((a & 3) * 8);
}

static void periph_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    hwaddr a = PERIPH_BASE + off;
    log_block(a, true);
    if (size == 4) {
        store_set(a, val);
    } else {
        uint32_t mask = (size == 2 ? 0xffff : 0xff) << ((a & 3) * 8);
        uint32_t v = store_get(a & ~3ULL);
        store_set(a & ~3ULL, (v & ~mask) | ((val << ((a & 3) * 8)) & mask));
    }
}

static const MemoryRegionOps periph_ops = {
    .read = periph_read,
    .write = periph_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

/****************************************************************
 * RCC: the ready bits the clock setup waits for
 ****************************************************************/

static MemoryRegion rcc_mr;

static uint64_t rcc_read(void *opaque, hwaddr off, unsigned size)
{
    uint32_t v = store_get(RCC_BASE + off);
    if (off == 0x00) { /* CR: HSIRDY, HSERDY, PLLRDY follow their ON bits */
        v |= (v & 1) << 1;
        v |= (v & (1u << 16)) << 1;
        v |= (v & (1u << 24)) << 1;
    } else if (off == 0x04) { /* CFGR: SWS follows SW */
        v = (v & ~0xcu) | ((v & 3) << 2);
    }
    return v;
}

static void rcc_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    store_set(RCC_BASE + off, val);
}

static const MemoryRegionOps rcc_ops = {
    .read = rcc_read,
    .write = rcc_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/****************************************************************
 * DWT: the cycle counter, Klipper's clock
 ****************************************************************/

static MemoryRegion dwt_mr;
static uint32_t dwt_ctrl;
static int64_t dwt_base_ns;

static uint64_t dwt_read(void *opaque, hwaddr off, unsigned size)
{
    switch (off) {
    case 0x000:
        return dwt_ctrl | (4u << 28);
    case 0x004: {
        int64_t ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) - dwt_base_ns;
        return (uint32_t)muldiv64(ns, CPU_HZ, NANOSECONDS_PER_SECOND);
    }
    }
    return 0;
}

static void dwt_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off == 0x000) {
        dwt_ctrl = val;
    } else if (off == 0x004) {
        dwt_base_ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL)
            - (int64_t)muldiv64(val, NANOSECONDS_PER_SECOND, CPU_HZ);
    }
}

static const MemoryRegionOps dwt_ops = {
    .read = dwt_read,
    .write = dwt_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/****************************************************************
 * GPIO: STM32F1 layout (CRL, CRH, IDR, ODR, BSRR, BRR, LCKR)
 ****************************************************************/

typedef struct {
    uint32_t cr[2], odr, ext;   /* ext: the outside world's levels */
    uint32_t ext_set;           /* pins whose ext level was set */
    MemoryRegion mr;
} GpioPort;
static GpioPort gpio[NPORTS];

/* A pin's configuration nibble: MODE 1:0 (0 input), CNF 3:2 */
static unsigned pin_cfg(int port, int pin)
{
    return (gpio[port].cr[pin / 8] >> ((pin % 8) * 4)) & 0xf;
}

/* As the STM32 MODER codes the page decodes: 0 input, 1 output, 2 alt, 3 analog */
static unsigned pin_mode(int port, int pin)
{
    unsigned c = pin_cfg(port, pin);
    if (!(c & 3)) {
        return (c >> 2) == 0 ? 3 : 0;
    }
    return (c & 8) ? 2 : 1;
}

static bool tmc_uart_level(int port, int pin, int *level);

static int pin_level(int port, int pin)
{
    GpioPort *g = &gpio[port];
    unsigned c = pin_cfg(port, pin);
    int level;
    if (c & 3) {
        return (g->odr >> pin) & 1;  /* an output reads what it drives */
    }
    if (tmc_uart_level(port, pin, &level)) {
        return level;                /* a stepper driver's UART line */
    }
    if (g->ext_set & (1u << pin)) {
        return (g->ext >> pin) & 1;
    }
    if ((c >> 2) == 2) {
        return (g->odr >> pin) & 1;  /* pull: ODR picks up (1) or down (0) */
    }
    return 0;
}

static void heaters_advance(void);
static void motion_gpio(int port, uint32_t old_odr);

/* Pins whose level changes don't go out as events (the step pins: the
 * motion's positions go to the host instead) */
static uint32_t quiet_pins[NPORTS];

static void gpio_changed(int port, uint32_t old_odr, uint32_t old_cr[2])
{
    GpioPort *g = &gpio[port];
    for (int pin = 0; pin < 16; pin++) {
        unsigned was = (old_cr[pin / 8] >> ((pin % 8) * 4)) & 0xf;
        if (was != pin_cfg(port, pin)) {
            kiln_event(EV_GPIO_MODE, port, pin, pin_mode(port, pin));
        }
        if (((old_odr ^ g->odr) >> pin) & 1 || was != pin_cfg(port, pin)) {
            if (pin_mode(port, pin) == 1 && !((quiet_pins[port] >> pin) & 1)) {
                int level = (g->odr >> pin) & 1;
                kiln_event(EV_GPIO_LEVEL, port, pin, level);
            }
        }
    }
}

static uint64_t gpio_read(void *opaque, hwaddr off, unsigned size)
{
    int port = (uintptr_t)opaque;
    GpioPort *g = &gpio[port];
    switch (off) {
    case 0x00: case 0x04:
        return g->cr[off / 4];
    case 0x08: {
        uint32_t v = 0;
        for (int pin = 0; pin < 16; pin++) {
            v |= (uint32_t)pin_level(port, pin) << pin;
        }
        return v;
    }
    case 0x0c:
        return g->odr;
    }
    return 0;
}

static void gpio_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    int port = (uintptr_t)opaque;
    GpioPort *g = &gpio[port];
    uint32_t old_odr = g->odr, old_cr[2] = { g->cr[0], g->cr[1] };
    heaters_advance(); /* the heaters up to now on the outputs as they were */
    switch (off) {
    case 0x00: case 0x04:
        g->cr[off / 4] = val;
        break;
    case 0x0c:
        g->odr = val & 0xffff;
        break;
    case 0x10: /* BSRR: set low half, reset high half (set wins) */
        g->odr = (g->odr & ~(val >> 16)) | (val & 0xffff);
        break;
    case 0x14: /* BRR */
        g->odr &= ~(val & 0xffff);
        break;
    default:
        return;
    }
    motion_gpio(port, old_odr);
    gpio_changed(port, old_odr, old_cr);
}

static const MemoryRegionOps gpio_ops = {
    .read = gpio_read,
    .write = gpio_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 2, .max_access_size = 4 },
};

static void gpio_set_input(int port, int pin, int level)
{
    if (port < 0 || port >= NPORTS || pin < 0 || pin >= 16) {
        return;
    }
    gpio[port].ext_set |= 1u << pin;
    gpio[port].ext = (gpio[port].ext & ~(1u << pin)) | ((uint32_t)!!level << pin);
}

static void gpio_reset(void)
{
    for (int p = 0; p < NPORTS; p++) {
        gpio[p].cr[0] = gpio[p].cr[1] = 0x44444444; /* floating inputs */
        gpio[p].odr = 0;
    }
}

/****************************************************************
 * USART3: STM32F1 layout (SR, DR, BRR, CR1, CR2, CR3)
 ****************************************************************/

#define SR_RXNE (1u << 5)
#define SR_TC   (1u << 6)
#define SR_TXE  (1u << 7)
#define CR1_RE  (1u << 2)
#define CR1_RXNEIE (1u << 5)
#define CR1_TCIE (1u << 6)
#define CR1_TXEIE (1u << 7)
#define CR1_UE  (1u << 13)

static MemoryRegion usart_mr;
static CharFrontend usart_chr;
static uint32_t u_sr = SR_TXE | SR_TC, u_dr, u_brr, u_cr1, u_cr2, u_cr3;
static qemu_irq usart_irq;

static void usart_update(void)
{
    bool on = ((u_sr & SR_RXNE) && (u_cr1 & CR1_RXNEIE))
        || ((u_sr & SR_TXE) && (u_cr1 & CR1_TXEIE))
        || ((u_sr & SR_TC) && (u_cr1 & CR1_TCIE));
    qemu_set_irq(usart_irq, on);
}

static int usart_can_receive(void *opaque)
{
    return (u_cr1 & CR1_UE) && (u_cr1 & CR1_RE) && !(u_sr & SR_RXNE);
}

static void usart_receive(void *opaque, const uint8_t *buf, int size)
{
    u_dr = buf[0];
    u_sr |= SR_RXNE;
    usart_update();
}

static int usart_bridge_can_receive(void)
{
    return usart_can_receive(NULL);
}

static void usart_bridge_receive(uint8_t ch)
{
    usart_receive(NULL, &ch, 1);
}

static uint64_t usart_read(void *opaque, hwaddr off, unsigned size)
{
    switch (off) {
    case 0x00:
        return u_sr;
    case 0x04: {
        uint32_t v = u_dr;
        u_sr &= ~SR_RXNE;
        usart_update();
        if (!KB) {
            qemu_chr_fe_accept_input(&usart_chr);
        }
        return v;
    }
    case 0x08:
        return u_brr;
    case 0x0c:
        return u_cr1;
    case 0x10:
        return u_cr2;
    case 0x14:
        return u_cr3;
    }
    return 0;
}

static void usart_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    switch (off) {
    case 0x00:
        u_sr &= val | ~(SR_TC | SR_RXNE); /* TC, RXNE clear by writing 0 */
        break;
    case 0x04: {
        uint8_t ch = val;
        if (!kiln_serial_tx(ch)) {
            qemu_chr_fe_write_all(&usart_chr, &ch, 1);
        }
        u_sr |= SR_TXE | SR_TC; /* sent at once */
        break;
    }
    case 0x08:
        u_brr = val;
        break;
    case 0x0c:
        u_cr1 = val;
        break;
    case 0x10:
        u_cr2 = val;
        break;
    case 0x14:
        u_cr3 = val;
        break;
    }
    usart_update();
    /*
     * The chardev stops watching its input while the USART can't take a
     * byte (disabled, or RXNE set) and looks again only when told: a host
     * that connects before the firmware turns the USART on would otherwise
     * never be read. Under icount nothing else wakes the main loop.
     */
    if (!KB && (off == 0x00 || off == 0x0c) && usart_can_receive(NULL)) {
        qemu_chr_fe_accept_input(&usart_chr);
    }
}

static const MemoryRegionOps usart_ops = {
    .read = usart_read,
    .write = usart_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

/****************************************************************
 * The independent watchdog (40 kHz LSI): a reset when it isn't fed
 ****************************************************************/

static MemoryRegion iwdg_mr;
static QEMUTimer *iwdg_timer;
static uint32_t iwdg_pr, iwdg_rlr = 0xfff;
static bool iwdg_running;

static void iwdg_feed(void)
{
    if (!iwdg_running) {
        return;
    }
    uint64_t ticks = (uint64_t)(iwdg_rlr + 1) * (4u << MIN(iwdg_pr, 6u));
    timer_mod(iwdg_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL)
              + muldiv64(ticks, NANOSECONDS_PER_SECOND, 40000));
}

static void iwdg_expired(void *opaque)
{
    qemu_log_mask(LOG_GUEST_ERROR, "kiln-flsun: the watchdog wasn't fed: reset\n");
    qemu_system_reset_request(SHUTDOWN_CAUSE_GUEST_RESET);
}

static uint64_t iwdg_read(void *opaque, hwaddr off, unsigned size)
{
    return off == 0x04 ? iwdg_pr : off == 0x08 ? iwdg_rlr : 0;
}

static void iwdg_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off == 0x00) {
        if (val == 0xcccc) {
            iwdg_running = true;
        }
        if (val == 0xcccc || val == 0xaaaa) {
            iwdg_feed();
        }
    } else if (off == 0x04) {
        iwdg_pr = val & 7;
    } else if (off == 0x08) {
        iwdg_rlr = val & 0xfff;
    }
}

static const MemoryRegionOps iwdg_ops = {
    .read = iwdg_read,
    .write = iwdg_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 2, .max_access_size = 4 },
};

/****************************************************************
 * The board's world: analog levels, the hotend and the bed
 ****************************************************************/

/* An analog input's level, 12 bit (default: mid-scale) */
static uint16_t analog_level[NPORTS][16];

/*
 * A heater: the heater in a block (C1) that loses heat to the air (L) and
 * warms the thermistor (C2) through G. The hotend's figures are the
 * Creator 5 hotend's (kiln_n32g455.c) with the printer's heater power;
 * the beds' are rough aluminium beds (about 150 C flat out, a time
 * constant of some 4 minutes). None is fitted to a real printer yet.
 * The thermistor: R25 100 kOhm and its beta, to 3.3 V through the pullup.
 */
#define AMBIENT_C 25.0
typedef struct {
    int heater_port, heater_pin, sensor_port, sensor_pin;
    double pullup;                       /* the thermistor's pullup, Ohm */
    double beta;                         /* the thermistor's beta */
    double power, c_block, c_sensor, g, loss;
    double block, temp;   /* the block's and the thermistor's temperatures */
    int64_t t_last;
} Heater;
enum { H_HOTEND, H_BED, HEATERS };
static Heater heaters[HEATERS];   /* the board's (Board.heaters) */
static QEMUTimer *thermal_timer;

static bool heater_on(Heater *h)
{
    return pin_mode(h->heater_port, h->heater_pin) == 1
        && ((gpio[h->heater_port].odr >> h->heater_pin) & 1);
}

/* Run a heater on to now on its output's present state */
static void heater_advance(Heater *h, int64_t now)
{
    if (now <= h->t_last) {
        return;
    }
    double dt = (now - h->t_last) * 1e-9;
    double p = heater_on(h) ? h->power : 0.0;
    /* the two nodes in steps of at most 50 ms (the fastest time constant,
     * C2/G, is 3 s on the bed, about 4.6 s on the hotend) */
    int n = MAX(1, (int)ceil(dt / 0.05));
    double h1 = dt / n;
    for (int i = 0; i < n; i++) {
        double flow = h->g * (h->block - h->temp);
        h->block += h1 * (p - flow - h->loss * (h->block - AMBIENT_C)) / h->c_block;
        h->temp += h1 * flow / h->c_sensor;
    }
    h->t_last = now;
}

static void heaters_advance(void)
{
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    for (int i = 0; i < HEATERS; i++) {
        heater_advance(&heaters[i], now);
    }
}

static uint16_t analog_now(int port, int pin)
{
    for (int i = 0; i < HEATERS; i++) {
        Heater *h = &heaters[i];
        if (h->sensor_port == port && h->sensor_pin == pin) {
            heaters_advance();
            double r = 100000.0 * exp(h->beta * (1.0 / (h->temp + 273.15) - 1.0 / 298.15));
            double v = r / (r + h->pullup);
            return (uint16_t)lround(CLAMP(v, 0.0, 1.0) * 4095.0);
        }
    }
    return analog_level[port][pin];
}

static void analog_set(int port, int pin, uint32_t level)
{
    if (port >= 0 && port < NPORTS && pin >= 0 && pin < 16) {
        analog_level[port][pin] = MIN(level >> 4, 4095u); /* 16 bit in */
    }
}

/* The chip's temperature sensor (ADC channel 16) at 35 C: V25 1.43 V,
 * 4.3 mV/C falling, of 3.3 V */
static uint16_t chip_temp_level(void)
{
    double v = 1.43 - 0.0043 * (35.0 - 25.0);
    return (uint16_t)lround(v / 3.3 * 4095.0);
}

static void motion_log(void);

#define EV_TEMP 7
static void thermal_report(void *opaque)
{
    static int ticks;
    if (++ticks % 10 == 0) {
        motion_log();
    }
    heaters_advance();
    for (int i = 0; i < HEATERS; i++) {
        kiln_event(EV_TEMP, i, 0, (uint32_t)(int32_t)lround(heaters[i].temp * 100));
    }
    timer_mod(thermal_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + 100000000);
}

/****************************************************************
 * The delta: three carriages, the effector, the endstops, the probe
 ****************************************************************/

/*
 * The printer as built (Board below): the geometry of FLSun's calibration
 * (delta_radius, arm_length, tower angles, position_endstop), the drives
 * (200 full steps a turn; the rotation_distance of each; the microsteps
 * are what the driver is set to). A carriage's height is measured as
 * Klipper's delta measures it: with all three carriages at height h, the
 * nozzle (over the bed's center) is at h - sqrt(arm^2 - radius^2). The
 * endstops sit at the top of the towers, where the carriages are with the
 * nozzle at position_endstop. The bed is flat at z 0; the probe closes
 * with the nozzle at the board's trigger height (FLSun's z_offset: the
 * T1's switch under the bed triggers 0.18 mm into it, the V400's leveling
 * switch hangs 16 mm below the nozzle).
 */
#define START_BELOW_TOP  50.0   /* the carriages at power on: 50 mm down */

typedef struct {
    char name;
    int step_port, step_pin, dir_port, dir_pin, en_port, en_pin;
    int up_level;     /* the dir pin's level that moves it up (forward) */
    double rotation_distance;   /* mm a motor turn */
    double pos;       /* carriage height, or the filament moved (mm) */
    uint64_t steps;   /* step pulses taken (for the log) */
} Axis;
enum { AX_A, AX_B, AX_C, AX_E, AXES };
static Axis axes[AXES];   /* the board's (Board.axes) */

/*
 * The drivers, one an axis. Both kinds share the register model:
 * GSTAT (the reset flag from power on, cleared by writing 1), IOIN (the
 * version), CHOPCONF (TOFF: the driver on or off; MRES: the microsteps a
 * step pulse moves; DEDGE: a step on both edges), IHOLD_IRUN
 * (DRV_STATUS's CS_ACTUAL), TSTEP and MSCNT from the steps, DRV_STATUS
 * (standstill, no errors). The rest read back what was written. The
 * drivers keep their settings over an MCU reset, as on the boards (they
 * have their own supply).
 *
 * TMC5160 (T1): each on its own software SPI (Klipper runs them in SPI
 * mode 3: the clock idles high, the driver shifts its next bit out on the
 * falling edge and takes the host's on the rising edge). A datagram is 40
 * bits, taken when CS rises: the address (bit 7: write) and 32 bits of
 * data. The reply, shifted out during the next datagram, is the status
 * byte (reset, driver error, standstill) and the register read before, or
 * the data written before (Klipper checks every write by it).
 *
 * TMC2209 (V400): each on its own single-wire UART (Klipper bit-bangs it,
 * src/tmcuart.c: 8N1 frames, LSB first). The driver times the request's
 * edges, decodes it (sync, address 0, register with bit 7 set for a
 * write, 4 data bytes, CRC8), takes a write (IFCNT counts it) and answers
 * a read 8 bit times after the request (sync 0x05, master address 0xff,
 * register, data, CRC8) by the line's level at the virtual time the MCU
 * samples it. Without GCONF's mstep_reg_select the MS pins give 8
 * microsteps.
 */
#define TMC_FCLK        12000000.0
#define TMC_GCONF       0x00
#define TMC_GSTAT       0x01
#define TMC_IFCNT       0x02
#define TMC5160_IOIN    0x04
#define TMC2209_IOIN    0x06
#define TMC_IHOLD_IRUN  0x10
#define TMC_TSTEP       0x12
#define TMC_MSCNT       0x6a
#define TMC_CHOPCONF    0x6c
#define TMC_DRV_STATUS  0x6f
#define TMC_PWMCONF     0x70
enum { TMC5160_SPI, TMC2209_UART };
#define UART_MAX_EDGES  128
typedef struct {
    int cs[2], sclk[2], mosi[2], miso[2];   /* port, pin (SPI) */
    int uart[2];                            /* port, pin (UART) */
    uint32_t reg[128];
    uint32_t gstat;
    uint32_t mscnt;
    int64_t last_step_ns, step_interval_ns;
    uint64_t datagrams;
    /* SPI */
    uint32_t reply;        /* the data the next datagram returns */
    uint64_t in, out;
    int nbits;
    bool active;           /* CS low */
    /* UART: the request's edges, then the reply */
    int64_t edge_ns[UART_MAX_EDGES];
    int nedges;
    int64_t bit_ns;        /* the request's bit time */
    int64_t reply_ns;      /* the reply's start bit (0: no reply) */
    uint8_t reply_bytes[8];
} Tmc;
static Tmc tmcs[AXES];    /* the board's pins (Board.tmc) */

/****************************************************************
 * The boards
 ****************************************************************/

typedef struct {
    const char *tag;            /* in the log: "kiln-<tag>: ..." */
    const char *desc;
    char uid;                   /* the chip ID's last character */
    double radius, arm, endstop_z, angle[3];
    double probe_trigger_z;     /* the nozzle's z when the probe closes */
    Axis axes[AXES];
    int tmc_kind;
    Tmc tmc[AXES];              /* the pins only */
    Heater heaters[HEATERS];    /* the pins and the thermal figures */
    int endstop[3][2];          /* closed: high (^PIN) */
    int probe[2];               /* closed: low (!PIN) */
    int runout[2], runout_present;   /* the level for "filament present" */
} Board;

/*
 * The FLSun T1 / T1 Pro, from FLSun's stock printer.cfg and factory
 * calibration. stepper_a: step PE5, dir !PD7, enable !PE1; stepper_b:
 * PB9, !PC7, !PD3; stepper_c: PB8, !PE15, !PD13; extruder: PD15, !PB0,
 * !PB1 (a "!" dir pin: Klipper drives it low to move forward).
 * [tmc5160 stepper_a]: cs PB4, sclk PE0, miso PB3, mosi PD5; stepper_b:
 * PC6, PD0, PA8, PD1; stepper_c: PD9, PD10, PD8, PD11; extruder: PC4,
 * PA7, PC5, PA6. [extruder] heater PA5, Generic 3950 on PA4 with a 510
 * Ohm pullup; [heater_bed] heater PA2, Generic 3950 on PA1. Endstops
 * ^PD4 ^PD14 ^PE10, probe !PA3, filament sensor !PE7.
 */
static const Board board_t1 = {
    .tag = "t1",
    .desc = "Kiln simulator: FLSun T1 / T1 Pro mainboard (STM32F103VE, Cortex-M3)",
    .uid = '1',
    .radius = 171.220345, .arm = 335.0, .endstop_z = 332.0,
    .angle = { 210.820379, 329.328325, 90.0 },
    .probe_trigger_z = -0.18,
    .axes = {
        { 'a', 4, 5, 3, 7, 4, 1, 0, 60.0 },
        { 'b', 1, 9, 2, 7, 3, 3, 0, 60.0 },
        { 'c', 1, 8, 4, 15, 3, 13, 0, 60.0 },
        { 'e', 3, 15, 1, 0, 1, 1, 0, 4.5 },
    },
    .tmc_kind = TMC5160_SPI,
    .tmc = {
        { .cs = { 1, 4 }, .sclk = { 4, 0 }, .mosi = { 3, 5 }, .miso = { 1, 3 } },
        { .cs = { 2, 6 }, .sclk = { 3, 0 }, .mosi = { 3, 1 }, .miso = { 0, 8 } },
        { .cs = { 3, 9 }, .sclk = { 3, 10 }, .mosi = { 3, 11 }, .miso = { 3, 8 } },
        { .cs = { 2, 4 }, .sclk = { 0, 7 }, .mosi = { 0, 6 }, .miso = { 2, 5 } },
    },
    .heaters = {
        { 0, 5, 0, 4, 510.0, 3950.0, 60.0, 5.33, 2.43, 0.526, 0.189 },
        { 0, 2, 0, 1, 4700.0, 3950.0, 300.0, 600.0, 60.0, 20.0, 2.4 },
    },
    .endstop = { { 3, 4 }, { 3, 14 }, { 4, 10 } },
    .probe = { 0, 3 },
    .runout = { 4, 7 }, .runout_present = 0,
};

/*
 * The FLSun V400 (MKS Robin Nano V2), from FLSun's stock printer.cfg and its nominal calibration
 * (delta_radius 161.75, arm_length 345, angles 210/330/90,
 * position_endstop 417, probe z_offset 16). stepper_a: step PE3, dir PE2,
 * enable !PE4; stepper_b: PE0, PB9, !PE1; stepper_c: PB5, PB4, !PB8;
 * extruder: PD6, !PD3, !PB3; rotation_distance 40 (towers), 4.5.
 * [tmc2209] uart_pin: PD5, PD7, PD4, PD9. [extruder] heater PC3, EPCOS
 * 100K on PC1; [heater_bed] heater PA0, EPCOS 100K on PC0 (default
 * pullups). Endstops ^PA15 ^PA12 ^PC4, probe !PA11, filament sensor PA4.
 * The EPCOS B57560G104F's beta (25/85 C) is about 4092; Klipper uses its
 * table, so the temperatures Klipper reads differ from the model's by a
 * degree or two.
 */
static const Board board_v400 = {
    .tag = "v400",
    .desc = "Kiln simulator: FLSun V400 mainboard (MKS Robin Nano V2, STM32F103VE)",
    .uid = '4',
    .radius = 161.75, .arm = 345.0, .endstop_z = 417.0,
    .angle = { 210.0, 330.0, 90.0 },
    .probe_trigger_z = 16.0,
    .axes = {
        { 'a', 4, 3, 4, 2, 4, 4, 1, 40.0 },
        { 'b', 4, 0, 1, 9, 4, 1, 1, 40.0 },
        { 'c', 1, 5, 1, 4, 1, 8, 1, 40.0 },
        { 'e', 3, 6, 3, 3, 1, 3, 0, 4.5 },
    },
    .tmc_kind = TMC2209_UART,
    .tmc = {
        { .uart = { 3, 5 } },
        { .uart = { 3, 7 } },
        { .uart = { 3, 4 } },
        { .uart = { 3, 9 } },
    },
    .heaters = {
        { 2, 3, 2, 1, 4700.0, 4092.0, 60.0, 5.33, 2.43, 0.526, 0.189 },
        { 0, 0, 2, 0, 4700.0, 4092.0, 400.0, 900.0, 80.0, 25.0, 2.6 },
    },
    .endstop = { { 0, 15 }, { 0, 12 }, { 2, 4 } },
    .probe = { 0, 11 },
    .runout = { 0, 4 }, .runout_present = 1,
};

static const Board *board;
#define TAG (board->tag)

static void tmc_power_on(Tmc *t)
{
    memset(t->reg, 0, sizeof(t->reg));
    if (board->tmc_kind == TMC2209_UART) {
        t->reg[TMC_GCONF] = 0x00000101;      /* I_scale_analog, multistep_filt */
        t->reg[TMC_CHOPCONF] = 0x10000053;   /* TOFF 3: on; MRES 0 */
        t->reg[TMC_PWMCONF] = 0xc10d0024;
    } else {
        t->reg[TMC_CHOPCONF] = 0x10410150;   /* TOFF 0: off; MRES 0: 256 */
        t->reg[TMC_PWMCONF] = 0xc40c001e;
    }
    t->gstat = 1;                        /* reset */
    t->reply = 0;
    t->mscnt = 0;
    t->last_step_ns = INT64_MIN / 2;
    t->step_interval_ns = 0;
    t->nedges = 0;
    t->reply_ns = 0;
}

static unsigned tmc_microsteps(Tmc *t)
{
    if (board->tmc_kind == TMC2209_UART && !((t->reg[TMC_GCONF] >> 7) & 1)) {
        return 8;   /* mstep_reg_select 0: the MS pins */
    }
    return 256u >> MIN((t->reg[TMC_CHOPCONF] >> 24) & 0xf, 8u);
}

static bool tmc_on(Tmc *t)
{
    return t->reg[TMC_CHOPCONF] & 0xf;   /* TOFF */
}

static bool tmc_dedge(Tmc *t)
{
    return (t->reg[TMC_CHOPCONF] >> 29) & 1;
}

static bool tmc_standstill(Tmc *t, int64_t now)
{
    /* 2^20 driver clocks without a step */
    return now - t->last_step_ns > (int64_t)(1048576 / TMC_FCLK * 1e9);
}

static const char *tmc_chip(void)
{
    return board->tmc_kind == TMC2209_UART ? "tmc2209" : "tmc5160";
}

static uint32_t tmc_read(Tmc *t, unsigned addr, int64_t now)
{
    bool stst = tmc_standstill(t, now);
    if (board->tmc_kind == TMC2209_UART) {
        if (addr == TMC2209_IOIN) {
            return 0x21u << 24;
        }
    } else if (addr == TMC5160_IOIN) {
        return 0x30u << 24;
    }
    switch (addr) {
    case TMC_GSTAT:
        return t->gstat;
    case TMC_TSTEP: {
        if (stst || t->step_interval_ns <= 0) {
            return 0xfffff;
        }
        double tstep = t->step_interval_ns * 1e-9 * TMC_FCLK
            / (256.0 / tmc_microsteps(t));
        return (uint32_t)CLAMP(tstep, 1.0, 1048575.0);
    }
    case TMC_MSCNT:
        return t->mscnt;
    case TMC_DRV_STATUS: {
        uint32_t ihold_irun = t->reg[TMC_IHOLD_IRUN];
        uint32_t cs = stst ? ihold_irun & 0x1f : (ihold_irun >> 8) & 0x1f;
        return ((uint32_t)stst << 31) | (cs << 16);
    }
    }
    return t->reg[addr];
}

static void tmc_write(Tmc *t, unsigned addr, uint32_t data)
{
    if (addr == TMC_GSTAT) {
        t->gstat &= ~data;
        return;
    }
    if (addr == TMC_CHOPCONF && data != t->reg[addr]) {
        qemu_log("kiln-%s: %s %c chopconf 0x%08x: toff %u, "
                 "mres %u microsteps, dedge %u\n", TAG, tmc_chip(),
                 axes[t - tmcs].name, data, data & 0xf,
                 256u >> MIN((data >> 24) & 0xf, 8u), (data >> 29) & 1);
    }
    if (addr == TMC_GCONF && ((data ^ t->reg[addr]) >> 7) & 1) {
        qemu_log("kiln-%s: %s %c gconf 0x%08x: mstep_reg_select %u\n", TAG,
                 tmc_chip(), axes[t - tmcs].name, data, (data >> 7) & 1);
    }
    t->reg[addr] = data;
}

static void tmc_datagram(Tmc *t, int64_t now)
{
    unsigned addr = (t->in >> 32) & 0x7f;
    uint32_t data = (uint32_t)t->in;
    t->datagrams++;
    if ((t->in >> 39) & 1) {
        tmc_write(t, addr, data);
        t->reply = data;
    } else {
        t->reply = tmc_read(t, addr, now);
    }
}

static uint8_t tmc_status(Tmc *t, int64_t now)
{
    return ((uint8_t)tmc_standstill(t, now) << 3)
        | (((t->gstat >> 1) & 1) << 1) | (t->gstat & 1);
}

/* A write changed a port's outputs: CS and the clock's edges (SPI) */
static void tmc_spi_gpio(int port, uint32_t old_odr)
{
    uint32_t now_odr = gpio[port].odr;
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    for (int i = 0; i < AXES; i++) {
        Tmc *t = &tmcs[i];
        if (t->cs[0] == port && ((old_odr ^ now_odr) >> t->cs[1]) & 1
            && pin_mode(port, t->cs[1]) == 1) {
            if (!((now_odr >> t->cs[1]) & 1)) {
                t->active = true;
                t->nbits = 0;
                t->in = 0;
                t->out = ((uint64_t)tmc_status(t, now) << 32) | t->reply;
            } else {
                if (t->active && t->nbits == 40) {
                    tmc_datagram(t, now);
                }
                t->active = false;
                gpio_set_input(t->miso[0], t->miso[1], 1);   /* released */
            }
        }
        if (t->active && t->sclk[0] == port
            && ((old_odr ^ now_odr) >> t->sclk[1]) & 1) {
            if (!((now_odr >> t->sclk[1]) & 1)) {
                /* falling: the next bit out */
                int bit = t->nbits < 40 ? (t->out >> (39 - t->nbits)) & 1 : 1;
                gpio_set_input(t->miso[0], t->miso[1], bit);
            } else {
                /* rising: the host's bit in */
                t->in = (t->in << 1) | pin_level(t->mosi[0], t->mosi[1]);
                t->nbits++;
            }
        }
    }
}

/* The TMC UART's CRC8 (polynomial 0x07, the bytes LSB first) */
static uint8_t tmc_crc8(const uint8_t *data, int len)
{
    uint8_t crc = 0;
    for (int i = 0; i < len; i++) {
        uint8_t b = data[i];
        for (int k = 0; k < 8; k++) {
            if ((crc >> 7) ^ (b & 1)) {
                crc = (crc << 1) ^ 0x07;
            } else {
                crc <<= 1;
            }
            b >>= 1;
        }
    }
    return crc;
}

/*
 * The request's frames from its edges. The line idles high; the first
 * edge is the sync byte's start bit. Klipper sends the sync byte as 0xf5
 * (start 0, then 1 0 1 0 1: one bit between each of the first five
 * edges), which gives the bit time. Bits after the last edge are high.
 * Returns the frames decoded (0: not a request).
 */
static int tmc_uart_frames(Tmc *t, uint8_t *out, int max)
{
    int n = t->nedges;
    if (n < 5) {
        return 0;
    }
    int64_t b = (t->edge_ns[4] - t->edge_ns[0]) / 4;
    if (b <= 0) {
        return 0;
    }
    t->bit_ns = b;
    uint8_t bits[10 * 8];
    int nbits = 0;
    for (int i = 0; i + 1 < n && nbits < (int)sizeof(bits); i++) {
        int64_t dt = t->edge_ns[i + 1] - t->edge_ns[i];
        int k = (int)((dt + b / 2) / b);
        for (int j = 0; j < k && nbits < (int)sizeof(bits); j++) {
            bits[nbits++] = i & 1;   /* after an even edge: low */
        }
    }
    while (nbits < (int)sizeof(bits)) {
        bits[nbits++] = 1;
    }
    int frames = 0;
    for (int f = 0; f < max && f < 8; f++) {
        const uint8_t *fb = bits + 10 * f;
        if (fb[0] != 0 || fb[9] != 1) {
            break;
        }
        uint8_t v = 0;
        for (int k = 0; k < 8; k++) {
            v |= fb[1 + k] << k;
        }
        out[frames++] = v;
    }
    return frames;
}

/* The request is complete: take it, and answer a read */
static void tmc_uart_finish(Tmc *t)
{
    uint8_t m[8];
    int frames = tmc_uart_frames(t, m, 8);
    int64_t start = t->nedges ? t->edge_ns[0] : 0;
    t->nedges = 0;
    if (frames < 4 || (m[0] & 0x0f) != 0x05 || m[1] != 0) {
        qemu_log("kiln-%s: tmc2209 %c: not a request (%d frames)\n", TAG,
                 axes[t - tmcs].name, frames);
        return;
    }
    bool write = m[2] & 0x80;
    unsigned addr = m[2] & 0x7f;
    int len = write ? 8 : 4;
    if (frames < len || tmc_crc8(m, len - 1) != m[len - 1]) {
        qemu_log("kiln-%s: tmc2209 %c: bad request (%d frames, crc)\n", TAG,
                 axes[t - tmcs].name, frames);
        return;
    }
    t->datagrams++;
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    if (write) {
        uint32_t data = ldl_be_p(m + 3);
        tmc_write(t, addr, data);
        t->reg[TMC_IFCNT] = (t->reg[TMC_IFCNT] + 1) & 0xff;
        return;
    }
    uint32_t v = tmc_read(t, addr, now);
    t->reply_bytes[0] = 0x05;
    t->reply_bytes[1] = 0xff;
    t->reply_bytes[2] = addr;
    stl_be_p(t->reply_bytes + 3, v);
    t->reply_bytes[7] = tmc_crc8(t->reply_bytes, 7);
    /* SENDDELAY 8 bit times after the request; the edges half a bit off
     * the MCU's bit clock (the request's edges), so it samples mid-bit */
    t->reply_ns = start + (len * 10 + 8) * t->bit_ns + t->bit_ns / 2;
}

/* A write changed a port's outputs: the UART lines the MCU drives */
static void tmc_uart_gpio(int port, uint32_t old_odr)
{
    uint32_t changed = old_odr ^ gpio[port].odr;
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    for (int i = 0; i < AXES; i++) {
        Tmc *t = &tmcs[i];
        if (t->uart[0] != port || !((changed >> t->uart[1]) & 1)
            || pin_mode(port, t->uart[1]) != 1) {
            continue;
        }
        if (t->nedges && t->bit_ns
            && now - t->edge_ns[t->nedges - 1] > 12 * t->bit_ns) {
            tmc_uart_finish(t);   /* a write, done long ago */
        }
        if (t->nedges == 0) {
            t->reply_ns = 0;
            if ((gpio[port].odr >> t->uart[1]) & 1) {
                continue;         /* not a start bit */
            }
        }
        if (t->nedges < UART_MAX_EDGES) {
            t->edge_ns[t->nedges++] = now;
        }
        if (t->nedges == 5) {
            t->bit_ns = (t->edge_ns[4] - t->edge_ns[0]) / 4;
        }
    }
}

/* The level the driver holds a UART line at, while the MCU listens (true:
 * the line is one of the drivers') */
static bool tmc_uart_level(int port, int pin, int *level)
{
    if (board->tmc_kind != TMC2209_UART) {
        return false;
    }
    for (int i = 0; i < AXES; i++) {
        Tmc *t = &tmcs[i];
        if (t->uart[0] != port || t->uart[1] != pin) {
            continue;
        }
        if (t->nedges) {
            tmc_uart_finish(t);   /* the MCU listens: the request is done */
        }
        *level = 1;
        if (t->reply_ns) {
            int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
            int64_t k = now >= t->reply_ns ? (now - t->reply_ns) / t->bit_ns : -1;
            if (k >= 0 && k < 80) {
                int f = k / 10, bit = k % 10;
                *level = bit == 0 ? 0 : bit == 9 ? 1
                    : (t->reply_bytes[f] >> (bit - 1)) & 1;
            } else if (k >= 80) {
                t->reply_ns = 0;
            }
        }
        return true;
    }
    return false;
}

static void tmc_gpio(int port, uint32_t old_odr)
{
    if (board->tmc_kind == TMC2209_UART) {
        tmc_uart_gpio(port, old_odr);
    } else {
        tmc_spi_gpio(port, old_odr);
    }
}

/* the endstops (closed: high) and the probe (closed: low): Board */
static bool endstop_closed[3], probe_closed;
static double tower_xy[3][2];
static double endstop_height;   /* a carriage's height at its endstop */

static double v3dot(const double *a, const double *b)
{
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/*
 * The effector's position from the carriages' heights: where three spheres
 * of the arms' length around the carriages meet, the lower point (as
 * Klipper's mathutil.trilateration). False when the arms can't reach.
 */
static bool delta_effector(double out[3])
{
    double p[3][3];
    for (int i = 0; i < 3; i++) {
        p[i][0] = tower_xy[i][0];
        p[i][1] = tower_xy[i][1];
        p[i][2] = axes[i].pos;
    }
    double s21[3], s31[3], ex[3], ey[3], ez[3];
    for (int k = 0; k < 3; k++) {
        s21[k] = p[1][k] - p[0][k];
        s31[k] = p[2][k] - p[0][k];
    }
    double d = sqrt(v3dot(s21, s21));
    for (int k = 0; k < 3; k++) {
        ex[k] = s21[k] / d;
    }
    double i = v3dot(ex, s31);
    for (int k = 0; k < 3; k++) {
        ey[k] = s31[k] - i * ex[k];
    }
    double ny = sqrt(v3dot(ey, ey));
    for (int k = 0; k < 3; k++) {
        ey[k] /= ny;
    }
    ez[0] = ex[1] * ey[2] - ex[2] * ey[1];
    ez[1] = ex[2] * ey[0] - ex[0] * ey[2];
    ez[2] = ex[0] * ey[1] - ex[1] * ey[0];
    double j = v3dot(ey, s31);
    double x = d / 2;   /* equal arms */
    double y = (i * i + j * j) / (2 * j) - i * x / j;
    double z2 = board->arm * board->arm - x * x - y * y;
    if (z2 < 0) {
        return false;
    }
    double z = sqrt(z2);
    if (ez[2] > 0) {
        z = -z;   /* the effector hangs below the carriages */
    }
    for (int k = 0; k < 3; k++) {
        out[k] = p[0][k] + x * ex[k] + y * ey[k] + z * ez[k];
    }
    return true;
}

/* The switches on the carriages' and the effector's positions now */
static void motion_inputs(void)
{
    double e[3];
    bool reach = delta_effector(e);
    for (int t = 0; t < 3; t++) {
        bool closed = axes[t].pos >= endstop_height;
        if (closed != endstop_closed[t]) {
            endstop_closed[t] = closed;
            qemu_log("kiln-%s: endstop %c %s at %.4f (effector %.3f %.3f %.3f)\n",
                     TAG, axes[t].name, closed ? "closed" : "open",
                     axes[t].pos - endstop_height, e[0], e[1], e[2]);
        }
        gpio_set_input(board->endstop[t][0], board->endstop[t][1], closed);
    }
    bool pclosed = reach && e[2] <= board->probe_trigger_z;
    if (pclosed != probe_closed) {
        probe_closed = pclosed;
        qemu_log("kiln-%s: probe %s at effector %.4f %.4f %.4f\n",
                 TAG, pclosed ? "closed" : "open", e[0], e[1], e[2]);
    }
    gpio_set_input(board->probe[0], board->probe[1], !pclosed);
    for (int a = 0; a < AXES; a++) {
        kiln_publish_angle(a, axes[a].pos);   /* mm, not rad, on this board */
    }
}

/* Once a second, when anything moved: the axes and the effector (-D) */
static void motion_log(void)
{
    static uint64_t logged[AXES];
    bool moved = false;
    for (int a = 0; a < AXES; a++) {
        moved |= axes[a].steps != logged[a];
        logged[a] = axes[a].steps;
    }
    if (!moved) {
        return;
    }
    double e[3] = { NAN, NAN, NAN };
    delta_effector(e);
    qemu_log("kiln-%s: at a %.4f b %.4f c %.4f e %.4f (effector %.4f %.4f %.4f)\n",
             TAG, axes[AX_A].pos, axes[AX_B].pos, axes[AX_C].pos, axes[AX_E].pos,
             e[0], e[1], e[2]);
}

/* The step pins, per port */
static uint32_t step_pins[NPORTS];

/*
 * A write changed a port's outputs: the drivers' SPI, then the step pins.
 * A step pin's rising edge (and its falling edge with DEDGE), with the
 * driver enabled (enable pin low, TOFF set), moves the axis one microstep
 * of the driver's resolution (MRES)
 */
static void motion_gpio(int port, uint32_t old_odr)
{
    uint32_t changed = old_odr ^ gpio[port].odr;
    bool moved = false;
    tmc_gpio(port, old_odr);
    if (!(changed & step_pins[port])) {
        return;
    }
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    for (int a = 0; a < AXES; a++) {
        Axis *x = &axes[a];
        Tmc *t = &tmcs[a];
        if (x->step_port != port || !((changed >> x->step_pin) & 1)
            || pin_mode(x->step_port, x->step_pin) != 1) {
            continue;
        }
        bool rising = (gpio[port].odr >> x->step_pin) & 1;
        if ((!rising && !tmc_dedge(t))
            || pin_level(x->en_port, x->en_pin) || !tmc_on(t)) {
            continue;
        }
        unsigned usteps = tmc_microsteps(t);
        int dir = pin_level(x->dir_port, x->dir_pin);
        double mm = x->rotation_distance / (200.0 * usteps);
        x->pos += dir == x->up_level ? mm : -mm;
        x->steps++;
        t->mscnt = (t->mscnt + (dir ? 1 : -1) * (int)(256 / usteps)) & 1023;
        t->step_interval_ns = now - t->last_step_ns;
        t->last_step_ns = now;
        moved = true;
    }
    if (moved) {
        motion_inputs();
    }
}

static void motion_init(void)
{
    memcpy(axes, board->axes, sizeof(axes));
    memcpy(tmcs, board->tmc, sizeof(tmcs));
    endstop_height = board->endstop_z
        + sqrt(board->arm * board->arm - board->radius * board->radius);
    for (int t = 0; t < 3; t++) {
        double a = board->angle[t] * M_PI / 180.0;
        tower_xy[t][0] = cos(a) * board->radius;
        tower_xy[t][1] = sin(a) * board->radius;
        axes[t].pos = endstop_height - START_BELOW_TOP;
    }
    for (int a = 0; a < AXES; a++) {
        Tmc *t = &tmcs[a];
        step_pins[axes[a].step_port] |= 1u << axes[a].step_pin;
        quiet_pins[axes[a].step_port] |= 1u << axes[a].step_pin;
        tmc_power_on(t);
        if (board->tmc_kind == TMC2209_UART) {
            quiet_pins[t->uart[0]] |= 1u << t->uart[1];
        } else {
            quiet_pins[t->cs[0]] |= 1u << t->cs[1];
            quiet_pins[t->sclk[0]] |= 1u << t->sclk[1];
            quiet_pins[t->mosi[0]] |= 1u << t->mosi[1];
            gpio_set_input(t->miso[0], t->miso[1], 1);
        }
    }
}

/* The switches as at rest (the host can change them: IN_GPIO_LEVEL); the
 * endstops and the probe follow the motion (the carriages keep their
 * places over a reset, as on the printer) */
static void board_inputs(void)
{
    /* filament_switch_sensor: filament present */
    gpio_set_input(board->runout[0], board->runout[1], board->runout_present);
    motion_inputs();
}

/****************************************************************
 * ADC1/ADC2: STM32F1 layout (SR, CR2, SQR3, DR)
 ****************************************************************/

#define A_SR    0x00
#define A_CR2   0x08
#define A_SQR3  0x34
#define A_DR    0x4c
#define SR_EOC  0x02
#define SR_STRT 0x10
#define CR2_ADON   (1u << 0)
#define CR2_CAL    (1u << 2)
#define CR2_RSTCAL (1u << 3)
#define CR2_SWSTART (1u << 22)

typedef struct {
    uint32_t reg[0x50 / 4];
    QEMUTimer *done;
    MemoryRegion mr;
} F1Adc;
static F1Adc adcs[2];

static void adc_done(void *opaque)
{
    F1Adc *a = opaque;
    unsigned ch = a->reg[A_SQR3 / 4] & 0x1f;
    uint32_t v = 0;
    if (ch < 8) {             /* PA0-PA7 */
        v = analog_now(0, ch);
    } else if (ch < 10) {     /* PB0-PB1 */
        v = analog_now(1, ch - 8);
    } else if (ch < 16) {     /* PC0-PC5 */
        v = analog_now(2, ch - 10);
    } else if (ch == 16) {    /* the temperature sensor */
        v = chip_temp_level();
    } else if (ch == 17) {    /* Vrefint, 1.2 V */
        v = 1489;
    }
    a->reg[A_DR / 4] = v;
    a->reg[A_SR / 4] |= SR_EOC;
}

static uint64_t adc_read(void *opaque, hwaddr off, unsigned size)
{
    F1Adc *a = opaque;
    if (off >= sizeof(a->reg)) {
        return 0;
    }
    uint32_t v = a->reg[off / 4];
    if (off == A_DR) {
        a->reg[A_SR / 4] &= ~SR_EOC; /* reading DR clears EOC */
    }
    return v;
}

static void adc_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    F1Adc *a = opaque;
    if (off >= sizeof(a->reg)) {
        return;
    }
    if (off == A_SR) {
        a->reg[A_SR / 4] &= val; /* the flags clear by writing 0 */
        return;
    }
    if (off == A_CR2) {
        val &= ~(CR2_CAL | CR2_RSTCAL); /* calibration: done at once */
        if ((val & CR2_SWSTART) && (a->reg[A_CR2 / 4] & CR2_ADON)) {
            a->reg[A_SR / 4] |= SR_STRT;
            a->reg[A_SR / 4] &= ~SR_EOC;
            timer_mod(a->done, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + 14000);
        }
        val &= ~CR2_SWSTART;
    }
    a->reg[off / 4] = val;
}

static const MemoryRegionOps adc_ops = {
    .read = adc_read,
    .write = adc_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/****************************************************************
 * Reset and the machine
 ****************************************************************/

static void kiln_flsun_reset(void *opaque)
{
    g_hash_table_remove_all(regs);
    store_set(RCC_BASE + 0x00, 0x83); /* HSI on */
    gpio_reset();
    u_sr = SR_TXE | SR_TC;
    u_cr1 = u_cr2 = u_cr3 = u_brr = u_dr = 0;
    usart_update();
    timer_del(iwdg_timer);
    iwdg_running = false;
    iwdg_pr = 0;
    iwdg_rlr = 0xfff;
    for (int i = 0; i < 2; i++) {
        timer_del(adcs[i].done);
        memset(adcs[i].reg, 0, sizeof(adcs[i].reg));
    }
    dwt_ctrl = 0;
    dwt_base_ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    heaters_advance();
    board_inputs();
    kiln_event(EV_RESET, 0, 0, 0);
}

static void kiln_flsun_init(MachineState *machine, const Board *b)
{
    board = b;
    MemoryRegion *sys = get_system_memory();
    Clock *cpuclk = clock_new(OBJECT(machine), "CPUCLK");
    Clock *refclk = clock_new(OBJECT(machine), "REFCLK");
    clock_set_hz(cpuclk, CPU_HZ);
    clock_set_hz(refclk, CPU_HZ / 8);

    memory_region_init_rom(&flash, NULL, "flsun.flash", FLASH_SIZE, &error_fatal);
    memory_region_add_subregion(sys, FLASH_BASE, &flash);
    memory_region_init_alias(&flash_alias, NULL, "flsun.flash.alias", &flash, 0, FLASH_SIZE);
    memory_region_add_subregion(sys, 0, &flash_alias);
    memory_region_init_ram(&sram, NULL, "flsun.sram", SRAM_SIZE, &error_fatal);
    memory_region_add_subregion(sys, SRAM_BASE, &sram);
    /* system memory: flash size (KiB) at 0x7e0, the unique ID at 0x7e8 */
    memory_region_init_rom(&sysmem, NULL, "flsun.sysmem", SYSMEM_SIZE, &error_fatal);
    memory_region_add_subregion(sys, SYSMEM_BASE, &sysmem);
    uint8_t *sm = memory_region_get_ram_ptr(&sysmem);
    memset(sm, 0xff, SYSMEM_SIZE);
    stw_le_p(sm + 0x7e0, FLASH_SIZE / KiB);
    const uint8_t uid[12] = { 'K', 'i', 'l', 'n', 'S', 'i', 'm', 0, 'F', 'T', board->uid, 0 };
    memcpy(sm + 0x7e8, uid, sizeof(uid));

    regs = g_hash_table_new(g_direct_hash, g_direct_equal);
    touched = g_hash_table_new(g_direct_hash, g_direct_equal);
    memory_region_init_io(&periph_mr, NULL, &periph_ops, NULL, "flsun.periph", PERIPH_SIZE);
    memory_region_add_subregion_overlap(sys, PERIPH_BASE, &periph_mr, -1);
    memory_region_init_io(&rcc_mr, NULL, &rcc_ops, NULL, "flsun.rcc", 0x400);
    memory_region_add_subregion_overlap(sys, RCC_BASE, &rcc_mr, 1);
    for (int p = 0; p < NPORTS; p++) {
        memory_region_init_io(&gpio[p].mr, NULL, &gpio_ops, (void *)(uintptr_t)p, "flsun.gpio", 0x400);
        memory_region_add_subregion_overlap(sys, GPIO_BASE + 0x400 * p, &gpio[p].mr, 1);
    }
    memory_region_init_io(&usart_mr, NULL, &usart_ops, NULL, "flsun.usart3", 0x400);
    memory_region_add_subregion_overlap(sys, USART3_BASE, &usart_mr, 1);
    memory_region_init_io(&iwdg_mr, NULL, &iwdg_ops, NULL, "flsun.iwdg", 0x400);
    memory_region_add_subregion_overlap(sys, IWDG_BASE, &iwdg_mr, 1);
    iwdg_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, iwdg_expired, NULL);
    for (int i = 0; i < 2; i++) {
        adcs[i].done = timer_new_ns(QEMU_CLOCK_VIRTUAL, adc_done, &adcs[i]);
        memory_region_init_io(&adcs[i].mr, NULL, &adc_ops, &adcs[i], "flsun.adc", 0x400);
        memory_region_add_subregion_overlap(sys, i ? ADC2_BASE : ADC1_BASE, &adcs[i].mr, 1);
    }

    object_initialize_child(OBJECT(machine), "armv7m", &armv7m, TYPE_ARMV7M);
    DeviceState *dev = DEVICE(&armv7m);
    qdev_prop_set_uint32(dev, "num-irq", NUM_IRQ);
    qdev_prop_set_uint8(dev, "num-prio-bits", 4);
    qdev_prop_set_string(dev, "cpu-type", ARM_CPU_TYPE_NAME("cortex-m3"));
    icount_relaxed_io = !getenv("KILN_EXACT_IO");
    qdev_prop_set_uint32(dev, "init-svtor", APP_BASE);
    qdev_prop_set_uint32(dev, "init-nsvtor", APP_BASE);
    qdev_connect_clock_in(dev, "cpuclk", cpuclk);
    qdev_connect_clock_in(dev, "refclk", refclk);
    object_property_set_link(OBJECT(&armv7m), "memory", OBJECT(sys), &error_abort);
    sysbus_realize(SYS_BUS_DEVICE(&armv7m), &error_fatal);
    memory_region_init_io(&dwt_mr, NULL, &dwt_ops, NULL, "flsun.dwt", 0x1000);
    memory_region_add_subregion_overlap(&armv7m.container, DWT_BASE, &dwt_mr, 0);

    memcpy(heaters, board->heaters, sizeof(heaters));
    for (int i = 0; i < HEATERS; i++) {
        heaters[i].temp = heaters[i].block = AMBIENT_C;
    }
    thermal_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, thermal_report, NULL);
    timer_mod(thermal_timer, 100000000);
    motion_init();

    static const KilnHostHooks hooks = { .level = gpio_set_input, .analog = analog_set };
    kiln_common_init(&hooks);
    qemu_register_reset(kiln_flsun_reset, NULL);
    usart_irq = qdev_get_gpio_in(dev, USART3_IRQ);
    if (KB) {
        kiln_serial_attach(usart_bridge_can_receive, usart_bridge_receive, USART_BAUD);
    } else {
        qemu_chr_fe_init(&usart_chr, serial_hd(0), &error_fatal);
        qemu_chr_fe_set_handlers(&usart_chr, usart_can_receive, usart_receive,
                                 NULL, NULL, NULL, NULL, true);
    }

    /* -kernel: the flash image from 0x08000000 (the application at 0x7000;
     * qemu/flsun_t1_image.sh makes one from a klipper.bin) */
    armv7m_load_kernel(armv7m.cpu, machine->kernel_filename, FLASH_BASE, FLASH_SIZE);
}

static void kiln_t1_init(MachineState *machine)
{
    kiln_flsun_init(machine, &board_t1);
}

static void kiln_v400_init(MachineState *machine)
{
    kiln_flsun_init(machine, &board_v400);
}

static void kiln_t1_machine_init(MachineClass *mc)
{
    static const char * const valid_cpu_types[] = { ARM_CPU_TYPE_NAME("cortex-m3"), NULL };
    mc->desc = board_t1.desc;
    mc->init = kiln_t1_init;
    mc->valid_cpu_types = valid_cpu_types;
    mc->default_ram_size = 0;
}
DEFINE_MACHINE_ARM("kiln-flsun-t1", kiln_t1_machine_init)

static void kiln_v400_machine_init(MachineClass *mc)
{
    static const char * const valid_cpu_types[] = { ARM_CPU_TYPE_NAME("cortex-m3"), NULL };
    mc->desc = board_v400.desc;
    mc->init = kiln_v400_init;
    mc->valid_cpu_types = valid_cpu_types;
    mc->default_ram_size = 0;
}
DEFINE_MACHINE_ARM("kiln-flsun-v400", kiln_v400_machine_init)
