/*
 * Kiln simulator: the N32G455 (Cortex-M4F, 144 MHz) of the Flashforge
 * Creator 5's heater board and toolhead board (eboard), running the exact
 * Klipper images Kiln OS builds for them (stm32f103xe target,
 * CONFIG_MACH_N32G455; the application at 0x08010000, after stock's boot
 * loader, which isn't emulated: the core starts at the application).
 *
 * Modeled: flash, 128 KiB SRAM, system memory (flash size, unique ID);
 * RCC ready bits (Klipper's clock setup waits on them); GPIO A-G in the
 * STM32F1 layout (CRL/CRH modes, ODR/BSRR/BRR outputs, IDR from outputs,
 * pulls or the host's levels); USART1 (SR/DR, the host link, over the
 * browser bridge or a chardev); the N32 ADC (software start, the channel
 * in RSEQ3, 13.5 us a conversion, DAT); the independent watchdog (a reset
 * when it isn't fed); the DWT cycle counter (Klipper's clock). Every other
 * peripheral register reads back what was written.
 *
 * The heater board's world (kiln-c5-heaterboard): its four hotends. Each
 * heater output (PC6-PC9, on while the hotends' 24 V switch PA3 is on)
 * heats a first-order thermal model the hotend's Generic 3950 thermistor
 * (4.7 kOhm pullup; PC0, PA4, PA5, PA7) reads. The filament sensors read
 * "filament present", the dock and grip switches "released". The
 * temperatures go out as events (type 7: unit hotend, value centi-C).
 *
 * The Flashforge AD5X's two boards run on the same chip (Kiln OS's
 * ad5x-mainboard and ad5x-eboard builds): kiln-ad5x-mainboard (the
 * application at 0x08000000, no boot loader) and kiln-ad5x-eboard. Their
 * world, from Kiln OS ad5x.cfg: the main board steps the CoreXY motors
 * and Z through TMC2209s on single-wire UARTs, heats the bed and reads the
 * Y and Z switches and the bed weighing board's probe line; the toolhead
 * board heats the hotend (behind its 24 V switch) and steps the extruder.
 * The X switch is on the toolhead board: the host sets it from where the
 * main board puts the head (motor angles 0-2: x, y, z in mm).
 *
 * Register layouts from Kiln OS's Klipper tree (lib/stm32f1, the N32G45x
 * ADC header n32g45x_adc.h); the hotends' pins from Kiln OS creator5.cfg.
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

#define CPU_HZ          144000000ULL
#define FLASH_BASE      0x08000000
#define FLASH_SIZE      (512 * KiB)
#define APP_BASE        0x08010000   /* after stock's boot loader */
#define SRAM_BASE       0x20000000
#define SRAM_SIZE       (128 * KiB)
#define SYSMEM_BASE     0x1ffff000
#define SYSMEM_SIZE     0x800
#define PERIPH_BASE     0x40000000
#define PERIPH_SIZE     0x20000000
#define RCC_BASE        0x40021000
#define GPIO_BASE       0x40010800   /* A; B-G every 0x400 */
#define NPORTS          7
#define USART1_BASE     0x40013800
#define USART1_IRQ      37
#define IWDG_BASE       0x40003000
#define ADC1_BASE       0x40020800
#define ADC2_BASE       0x40020c00
#define DWT_BASE        0xe0001000
#define NUM_IRQ         96

enum { BOARD_HEATER, BOARD_EBOARD, BOARD_AD5X_MAIN, BOARD_AD5X_EBOARD };
static int board;
#define AD5X (board >= BOARD_AD5X_MAIN)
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
        qemu_log_mask(LOG_UNIMP, "kiln-n32: first %s in peripheral block 0x%08"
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

static void hotends_advance(void);
static void motion_gpio(int port, uint32_t old_odr);

/* Pins whose level changes don't go out as events (the AD5X's step and
 * driver UART pins: the motion's positions go to the host instead) */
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
    hotends_advance(); /* the hotends up to now on the outputs as they were */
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
    gpio_changed(port, old_odr, old_cr);
    if (AD5X && g->odr != old_odr) {
        motion_gpio(port, old_odr);
    }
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
 * USART1: STM32F1 layout (SR, DR, BRR, CR1, CR2, CR3)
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
    qemu_log_mask(LOG_GUEST_ERROR, "kiln-n32: the watchdog wasn't fed: reset\n");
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
 * The board's world: analog levels, the hotends
 ****************************************************************/

/* An analog input's level, 12 bit (default: mid-scale) */
static uint16_t analog_level[NPORTS][16];
static double board_temp(int port, int pin, bool *is_thermistor);

static uint16_t analog_now(int port, int pin)
{
    bool therm;
    double t = board_temp(port, pin, &therm);
    if (therm) {
        /* Generic 3950: R25 100 kOhm, beta 3950; 4.7 kOhm pullup to 3.3 V */
        double r = 100000.0 * exp(3950.0 * (1.0 / (t + 273.15) - 1.0 / 298.15));
        double v = r / (r + 4700.0);
        return (uint16_t)lround(CLAMP(v, 0.0, 1.0) * 4095.0);
    }
    return analog_level[port][pin];
}

static void analog_set(int port, int pin, uint32_t level)
{
    if (port >= 0 && port < NPORTS && pin >= 0 && pin < 16) {
        analog_level[port][pin] = MIN(level >> 4, 4095u); /* 16 bit in */
    }
}

/*
 * A hotend: the heater in a block (C1) that loses heat to the air (L) and
 * warms the thermistor (C2) through G. Fitted to Kiln OS's PID values for
 * the real hotend (pid_Kp 24.142, Ki 4.299, Kd 33.895, from Klipper's
 * PID_CALIBRATE relay test: oscillation period 2 Kp/Ki = 11.2 s, ultimate
 * gain Kp/0.6) and to how a tuned hotend behaves under them: this model
 * gives a 10.6 s relay period; Kiln's PID reaches 199 C from 25 C in about
 * 27 s, peaks 4.5 C over and stays within 1 C from about 40 s.
 */
#define HOTENDS 4
#define HOTEND_POWER_W 76.8
#define HOTEND_BLOCK_J_PER_K 5.33
#define HOTEND_SENSOR_J_PER_K 2.43
#define HOTEND_COUPLING_W_PER_K 0.526
#define HOTEND_LOSS_W_PER_K 0.189
#define AMBIENT_C 25.0
typedef struct {
    int heater_port, heater_pin, sensor_port, sensor_pin;
    double block, temp;   /* the block's and the thermistor's temperatures */
    int64_t t_last;
} Hotend;
/* PC6-PC9 heaters; PC0, PA4, PA5, PA7 thermistors (Kiln OS creator5.cfg) */
static Hotend hotends[HOTENDS] = {
    { 2, 6, 2, 0 }, { 2, 7, 0, 4 }, { 2, 8, 0, 5 }, { 2, 9, 0, 7 },
};
static QEMUTimer *thermal_timer;

static bool hotend_heating(Hotend *h)
{
    /* the heaters' 24 V switch is PA3 (hotend_power) */
    return pin_mode(0, 3) == 1 && ((gpio[0].odr >> 3) & 1)
        && pin_mode(h->heater_port, h->heater_pin) == 1
        && ((gpio[h->heater_port].odr >> h->heater_pin) & 1);
}

/* Run a hotend on to now on its heater's present state */
static void hotend_advance(Hotend *h, int64_t now)
{
    if (now <= h->t_last) {
        return;
    }
    double dt = (now - h->t_last) * 1e-9;
    double p = hotend_heating(h) ? HOTEND_POWER_W : 0.0;
    /* the two nodes in steps of at most 50 ms (the fastest time constant,
     * C2/G, is about 4.6 s) */
    int n = MAX(1, (int)ceil(dt / 0.05));
    double h1 = dt / n;
    for (int i = 0; i < n; i++) {
        double flow = HOTEND_COUPLING_W_PER_K * (h->block - h->temp);
        h->block += h1 * (p - flow - HOTEND_LOSS_W_PER_K * (h->block - AMBIENT_C))
                    / HOTEND_BLOCK_J_PER_K;
        h->temp += h1 * flow / HOTEND_SENSOR_J_PER_K;
    }
    h->t_last = now;
}

/*
 * The AD5X's heaters, the same two-node model with each one's figures. The
 * hotend (toolhead board: heater PA8 behind the 24 V switch PB7, Generic
 * 3950 on PA0) as the Creator 5's. The bed (main board: heater PB9,
 * Generic 3950 on PA0): a 220 x 220 mm plate, its heater assumed 500 W
 * (Kiln's max_power 0.4: 200 W at most), so it holds about 100 C over the
 * room at full power, as a bed rated to 110 C must.
 */
typedef struct {
    int heater_port, heater_pin, sensor_port, sensor_pin;
    int switch_port, switch_pin;   /* -1: no 24 V switch */
    double power_w, block_j_per_k, sensor_j_per_k, coupling_w_per_k, loss_w_per_k;
    double block, temp;
    int64_t t_last;
} Ad5xHeater;
static Ad5xHeater ad5x_heater;   /* the board's one heater */

static bool ad5x_heating(Ad5xHeater *h)
{
    if (h->switch_port >= 0 && !(pin_mode(h->switch_port, h->switch_pin) == 1
                                 && ((gpio[h->switch_port].odr >> h->switch_pin) & 1))) {
        return false;
    }
    return pin_mode(h->heater_port, h->heater_pin) == 1
        && ((gpio[h->heater_port].odr >> h->heater_pin) & 1);
}

static void ad5x_heater_advance(Ad5xHeater *h, int64_t now)
{
    if (now <= h->t_last) {
        return;
    }
    double dt = (now - h->t_last) * 1e-9;
    double p = ad5x_heating(h) ? h->power_w : 0.0;
    int n = MAX(1, (int)ceil(dt / 0.05));
    double h1 = dt / n;
    for (int i = 0; i < n; i++) {
        double flow = h->coupling_w_per_k * (h->block - h->temp);
        h->block += h1 * (p - flow - h->loss_w_per_k * (h->block - AMBIENT_C))
                    / h->block_j_per_k;
        h->temp += h1 * flow / h->sensor_j_per_k;
    }
    h->t_last = now;
}

static void hotends_advance(void)
{
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    if (AD5X) {
        ad5x_heater_advance(&ad5x_heater, now);
        return;
    }
    if (board != BOARD_HEATER) {
        return;
    }
    for (int i = 0; i < HOTENDS; i++) {
        hotend_advance(&hotends[i], now);
    }
}

static double board_temp(int port, int pin, bool *is_thermistor)
{
    *is_thermistor = false;
    if (AD5X) {
        if (ad5x_heater.sensor_port == port && ad5x_heater.sensor_pin == pin) {
            hotends_advance();
            *is_thermistor = true;
            return ad5x_heater.temp;
        }
        return 0;
    }
    if (board != BOARD_HEATER) {
        return 0;
    }
    for (int i = 0; i < HOTENDS; i++) {
        Hotend *h = &hotends[i];
        if (h->sensor_port == port && h->sensor_pin == pin) {
            hotends_advance();
            *is_thermistor = true;
            return h->temp;
        }
    }
    return 0;
}

#define EV_TEMP 7
static void thermal_report(void *opaque)
{
    hotends_advance();
    if (AD5X) {
        kiln_event(EV_TEMP, 0, 0, (uint32_t)(int32_t)lround(ad5x_heater.temp * 100));
        timer_mod(thermal_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + 100000000);
        return;
    }
    for (int i = 0; i < HOTENDS; i++) {
        kiln_event(EV_TEMP, i, 0, (uint32_t)(int32_t)lround(hotends[i].temp * 100));
    }
    timer_mod(thermal_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + 100000000);
}

/* The switches as at rest: filament in every sensor, docks and grips
 * released (pins with pull-ups, active low: "!" in the config) */
static void ad5x_inputs(void);

static void board_inputs(void)
{
    if (AD5X) {
        ad5x_inputs();
        return;
    }
    if (board != BOARD_HEATER) {
        return;
    }
    static const struct { int port, pin, level; } in[] = {
        /* filament_switch_sensor t0-t3: !PC13 !PC14 !PC3 !PA2 (present) */
        { 2, 13, 0 }, { 2, 14, 0 }, { 2, 3, 0 }, { 0, 2, 0 },
        /* docks ^!PC12 ^!PC4 ^!PB14 ^!PC5, grips ^!PC10 ^!PB6 ^!PD2 ^!PA12 */
        { 2, 12, 1 }, { 2, 4, 1 }, { 1, 14, 1 }, { 2, 5, 1 },
        { 2, 10, 1 }, { 1, 6, 1 }, { 3, 2, 1 }, { 0, 12, 1 },
    };
    for (unsigned i = 0; i < ARRAY_SIZE(in); i++) {
        gpio_set_input(in[i].port, in[i].pin, in[i].level);
    }
}

/****************************************************************
 * The AD5X: its motors, their TMC2209 drivers, its switches
 ****************************************************************/

/*
 * The drivers (Kiln OS ad5x.cfg [tmc2209 ...] uart_pin), each on its own
 * single-wire UART that Klipper bit-bangs (src/tmcuart.c: 8N1 frames, LSB
 * first), as the FLSun V400's in kiln_flsun.c. The driver times the
 * request's edges, decodes it (sync, address 0, register with bit 7 set for
 * a write, 4 data bytes, CRC8), takes a write (IFCNT counts it) and answers
 * a read 8 bit times after the request (sync 0x05, master address 0xff,
 * register, data, CRC8) by the line's level at the virtual time the MCU
 * samples it. GSTAT has the reset flag from power on; IOIN the version;
 * CHOPCONF's TOFF switches the driver and MRES gives the microsteps
 * (without GCONF's mstep_reg_select the MS pins give 8); DRV_STATUS
 * standstill and CS_ACTUAL. The drivers keep their settings over an MCU
 * reset (their own supply).
 */
#define TMC_FCLK        12000000.0
#define TMC_GCONF       0x00
#define TMC_GSTAT       0x01
#define TMC_IFCNT       0x02
#define TMC2209_IOIN    0x06
#define TMC_IHOLD_IRUN  0x10
#define TMC_TSTEP       0x12
#define TMC_MSCNT       0x6a
#define TMC_CHOPCONF    0x6c
#define TMC_DRV_STATUS  0x6f
#define TMC_PWMCONF     0x70
#define UART_MAX_EDGES  128
typedef struct {
    int uart[2];                 /* port, pin */
    uint32_t reg[128];
    uint32_t gstat, mscnt;
    int64_t last_step_ns, step_interval_ns;
    uint64_t datagrams;
    int64_t edge_ns[UART_MAX_EDGES];
    int nedges;
    int64_t bit_ns;
    int64_t reply_ns;            /* the reply's start bit (0: no reply) */
    uint8_t reply_bytes[8];
} Tmc;

/*
 * The motors. Main board (Kiln OS ad5x.cfg): stepper_x (the CoreXY's A
 * motor, x + y) step PB13, dir PB12, enable !PB1; stepper_y (B, x - y)
 * PC4, PA7, !PA2; stepper_z PC7, PC8, !PB14; rotation_distance 40, 40, 8.
 * Toolhead board: the extruder step PB14, dir !PB15, enable !PB12,
 * rotation_distance 4.39185. A dir pin's "forward" level is high, low
 * with "!".
 */
typedef struct {
    char name;
    int step_port, step_pin, dir_port, dir_pin, en_port, en_pin;
    int fwd_level;
    double rotation_distance;
    int tmc_port, tmc_pin;
    double pos;       /* mm the motor moved Klipper's way */
    uint64_t steps;
} Ad5xAxis;
#define AD5X_AXES_MAX 3
static Ad5xAxis ad5x_axes[AD5X_AXES_MAX];
static Tmc tmcs[AD5X_AXES_MAX];
static int n_axes;
static uint32_t step_pins[NPORTS];

static const Ad5xAxis ad5x_main_axes[] = {
    { 'x', 1, 13, 1, 12, 1, 1, 1, 40.0, 1, 11 },
    { 'y', 2, 4, 0, 7, 0, 2, 1, 40.0, 1, 0 },
    { 'z', 2, 7, 2, 8, 1, 14, 1, 8.0, 1, 15 },
};
static const Ad5xAxis ad5x_eboard_axes[] = {
    { 'e', 1, 14, 1, 15, 1, 12, 0, 4.39185, 1, 10 },
};

/*
 * Where the printer is when it powers on: the head mid-bed, the bed 20 mm
 * above the bottom (Z homes to its switch at the bottom, z 220).
 * Klipper's positions: stepper_x = x + y, stepper_y = x - y.
 */
#define AD5X_START_X 110.0
#define AD5X_START_Y 110.0
#define AD5X_START_Z 200.0
/* The switches (Kiln OS ad5x.cfg): Y at y 220 (!PC12: pressed reads low),
 * Z at z 220 (PD2: pressed reads high); X at x 220 on the toolhead board
 * (!eboard:PA15), set by the host. The probe (!PB3): the bed weighing
 * board pulls it low when the nozzle presses the bed, here once the
 * nozzle is AD5X_PROBE_TRIGGER mm into the plate (z 0 is the plate). */
#define AD5X_Y_SWITCH  220.0
#define AD5X_Z_SWITCH  220.0
#define AD5X_PROBE_TRIGGER 0.05
static bool y_pressed, z_pressed, probe_pressed;

static const char *ad5x_tag(void)
{
    return board == BOARD_AD5X_MAIN ? "ad5x-main" : "ad5x-eboard";
}

static void tmc_power_on(Tmc *t)
{
    memset(t->reg, 0, sizeof(t->reg));
    t->reg[TMC_GCONF] = 0x00000101;      /* I_scale_analog, multistep_filt */
    t->reg[TMC_CHOPCONF] = 0x10000053;   /* TOFF 3: on; MRES 0 */
    t->reg[TMC_PWMCONF] = 0xc10d0024;
    t->gstat = 1;                        /* reset */
    t->mscnt = 0;
    t->last_step_ns = INT64_MIN / 2;
    t->step_interval_ns = 0;
    t->nedges = 0;
    t->reply_ns = 0;
}

static unsigned tmc_microsteps(Tmc *t)
{
    if (!((t->reg[TMC_GCONF] >> 7) & 1)) {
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
    return now - t->last_step_ns > (int64_t)(1048576 / TMC_FCLK * 1e9);
}

static uint32_t tmc_read(Tmc *t, unsigned addr, int64_t now)
{
    bool stst = tmc_standstill(t, now);
    switch (addr) {
    case TMC2209_IOIN:
        return 0x21u << 24;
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
        qemu_log("kiln-%s: tmc2209 %c chopconf 0x%08x: toff %u, mres %u "
                 "microsteps\n", ad5x_tag(), ad5x_axes[t - tmcs].name, data,
                 data & 0xf, 256u >> MIN((data >> 24) & 0xf, 8u));
    }
    t->reg[addr] = data;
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
        qemu_log("kiln-%s: tmc2209 %c: not a request (%d frames)\n",
                 ad5x_tag(), ad5x_axes[t - tmcs].name, frames);
        return;
    }
    bool write = m[2] & 0x80;
    unsigned addr = m[2] & 0x7f;
    int len = write ? 8 : 4;
    if (frames < len || tmc_crc8(m, len - 1) != m[len - 1]) {
        qemu_log("kiln-%s: tmc2209 %c: bad request (%d frames, crc)\n",
                 ad5x_tag(), ad5x_axes[t - tmcs].name, frames);
        return;
    }
    t->datagrams++;
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    if (write) {
        tmc_write(t, addr, ldl_be_p(m + 3));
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
    for (int i = 0; i < n_axes; i++) {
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

/* The level a driver holds its UART line at while the MCU listens (true:
 * the pin is a driver's line) */
static bool tmc_uart_level(int port, int pin, int *level)
{
    if (!AD5X) {
        return false;
    }
    for (int i = 0; i < n_axes; i++) {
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

/* The head (x, y) and the bed (z) from the main board's motors */
static void ad5x_position(double p[3])
{
    p[0] = (ad5x_axes[0].pos + ad5x_axes[1].pos) / 2;
    p[1] = (ad5x_axes[0].pos - ad5x_axes[1].pos) / 2;
    p[2] = ad5x_axes[2].pos;
}

/* The switches on where the motors are now; the positions to the host */
static void ad5x_inputs(void)
{
    if (board == BOARD_AD5X_EBOARD) {
        /* the head's filament sensor: filament present (Kiln OS ad5x.cfg:
         * present at <= 0.30 of full scale); the cutter lever at rest */
        if (!(gpio[0].ext_set & (1u << 15))) {
            gpio_set_input(0, 15, 1);   /* the X switch: released */
        }
        if (!analog_level[0][3]) {
            analog_level[0][3] = 800;
        }
        kiln_publish_angle(0, ad5x_axes[0].pos);
        return;
    }
    double p[3];
    ad5x_position(p);
    bool y = p[1] >= AD5X_Y_SWITCH, z = p[2] >= AD5X_Z_SWITCH;
    bool probe = p[2] <= -AD5X_PROBE_TRIGGER;
    if (y != y_pressed || z != z_pressed || probe != probe_pressed) {
        qemu_log("kiln-ad5x-main: at %.3f %.3f %.3f: Y switch %s, Z switch %s, "
                 "probe %s\n", p[0], p[1], p[2], y ? "pressed" : "released",
                 z ? "pressed" : "released", probe ? "pressed" : "open");
        y_pressed = y;
        z_pressed = z;
        probe_pressed = probe;
    }
    gpio_set_input(2, 12, !y);
    gpio_set_input(3, 2, z);
    gpio_set_input(1, 3, !probe);
    for (int i = 0; i < 3; i++) {
        kiln_publish_angle(i, p[i]);   /* mm, not rad, on this board */
    }
}

/*
 * A write changed a port's outputs: the drivers' UART lines, then the step
 * pins. A step pin's rising edge (and its falling edge with DEDGE), with
 * the driver enabled (enable pin low, TOFF set), moves the motor one
 * microstep of the driver's resolution (MRES).
 */
static void motion_gpio(int port, uint32_t old_odr)
{
    uint32_t changed = old_odr ^ gpio[port].odr;
    bool moved = false;
    tmc_uart_gpio(port, old_odr);
    if (!(changed & step_pins[port])) {
        return;
    }
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    for (int a = 0; a < n_axes; a++) {
        Ad5xAxis *x = &ad5x_axes[a];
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
        x->pos += dir == x->fwd_level ? mm : -mm;
        x->steps++;
        t->mscnt = (t->mscnt + (dir ? 1 : -1) * (int)(256 / usteps)) & 1023;
        t->step_interval_ns = now - t->last_step_ns;
        t->last_step_ns = now;
        moved = true;
    }
    if (moved) {
        ad5x_inputs();
    }
}

/* Once a second, when anything moved: where the motors are (-D) */
static QEMUTimer *motion_log_timer;
static void motion_log(void *opaque)
{
    static uint64_t logged[AD5X_AXES_MAX];
    bool moved = false;
    for (int a = 0; a < n_axes; a++) {
        moved |= ad5x_axes[a].steps != logged[a];
        logged[a] = ad5x_axes[a].steps;
    }
    if (moved) {
        if (board == BOARD_AD5X_MAIN) {
            double p[3];
            ad5x_position(p);
            qemu_log("kiln-ad5x-main: at x %.4f y %.4f z %.4f\n", p[0], p[1], p[2]);
        } else {
            qemu_log("kiln-ad5x-eboard: extruder at %.4f\n", ad5x_axes[0].pos);
        }
    }
    timer_mod(motion_log_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + 1000000000);
}

static void ad5x_init(void)
{
    if (board == BOARD_AD5X_MAIN) {
        n_axes = ARRAY_SIZE(ad5x_main_axes);
        memcpy(ad5x_axes, ad5x_main_axes, sizeof(ad5x_main_axes));
        ad5x_axes[0].pos = AD5X_START_X + AD5X_START_Y;
        ad5x_axes[1].pos = AD5X_START_X - AD5X_START_Y;
        ad5x_axes[2].pos = AD5X_START_Z;
        ad5x_heater = (Ad5xHeater){ 1, 9, 0, 0, -1, -1,
                                    500.0, 600.0, 60.0, 20.0, 2.0 };
    } else {
        n_axes = ARRAY_SIZE(ad5x_eboard_axes);
        memcpy(ad5x_axes, ad5x_eboard_axes, sizeof(ad5x_eboard_axes));
        ad5x_heater = (Ad5xHeater){ 0, 8, 0, 0, 1, 7,
                                    HOTEND_POWER_W, HOTEND_BLOCK_J_PER_K,
                                    HOTEND_SENSOR_J_PER_K, HOTEND_COUPLING_W_PER_K,
                                    HOTEND_LOSS_W_PER_K };
    }
    ad5x_heater.block = ad5x_heater.temp = AMBIENT_C;
    for (int a = 0; a < n_axes; a++) {
        Ad5xAxis *x = &ad5x_axes[a];
        Tmc *t = &tmcs[a];
        t->uart[0] = x->tmc_port;
        t->uart[1] = x->tmc_pin;
        tmc_power_on(t);
        step_pins[x->step_port] |= 1u << x->step_pin;
        quiet_pins[x->step_port] |= 1u << x->step_pin;
        quiet_pins[t->uart[0]] |= 1u << t->uart[1];
    }
    thermal_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, thermal_report, NULL);
    timer_mod(thermal_timer, 100000000);
    motion_log_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, motion_log, NULL);
    timer_mod(motion_log_timer, 1000000000);
}

/****************************************************************
 * The N32 ADC: software start, one channel (RSEQ3), 13.5 us, DAT
 ****************************************************************/

#define A_STS   0x00
#define A_CTRL2 0x08
#define A_RSEQ3 0x34
#define A_DAT   0x4c
#define A_CTRL3 0x58
#define STS_ENDC 0x02
#define STS_STR  0x10
#define CTRL3_RDY 0x20
#define CTRL2_ADON 0x01
#define CTRL2_CAL  0x04
#define CTRL2_SWSTART (1u << 22)

typedef struct {
    int n;
    uint32_t reg[0x60 / 4];
    QEMUTimer *done;
    MemoryRegion mr;
} N32Adc;
static N32Adc adcs[2];

/* channel -> port, pin (n32g45x_adc.c's table); -1: none */
static const int8_t adc_pins[2][16][2] = {
    { {-1}, {0, 0}, {0, 1}, {0, 6}, {0, 3}, {5, 4}, {-1}, {-1}, {-1}, {-1},
      {-1}, {-1}, {-1}, {-1}, {-1}, {-1} },
    { {-1}, {0, 4}, {0, 5}, {1, 1}, {0, 7}, {2, 4}, {2, 0}, {2, 1}, {2, 2},
      {2, 3}, {5, 2}, {0, 2}, {2, 5}, {1, 2}, {-1}, {-1} },
};

static void adc_done(void *opaque)
{
    N32Adc *a = opaque;
    unsigned ch = a->reg[A_RSEQ3 / 4] & 0x1f;
    uint32_t v = 0;
    if (ch < 16 && adc_pins[a->n][ch][0] >= 0) {
        v = analog_now(adc_pins[a->n][ch][0], adc_pins[a->n][ch][1]);
    }
    a->reg[A_DAT / 4] = v;
    a->reg[A_STS / 4] |= STS_ENDC;
}

static uint64_t adc_read(void *opaque, hwaddr off, unsigned size)
{
    N32Adc *a = opaque;
    if (off >= sizeof(a->reg)) {
        return 0;
    }
    uint32_t v = a->reg[off / 4];
    if (off == A_CTRL3 && (a->reg[A_CTRL2 / 4] & CTRL2_ADON)) {
        v |= CTRL3_RDY;
    }
    return v;
}

static void adc_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    N32Adc *a = opaque;
    if (off >= sizeof(a->reg)) {
        return;
    }
    if (off == A_CTRL2) {
        val &= ~CTRL2_CAL; /* calibration: done at once */
        if ((val & CTRL2_SWSTART) && (val & CTRL2_ADON)) {
            a->reg[A_STS / 4] |= STS_STR;
            a->reg[A_STS / 4] &= ~STS_ENDC;
            timer_mod(a->done, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + 13500);
        }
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

static void kiln_n32_reset(void *opaque)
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
    hotends_advance();
    board_inputs();
    kiln_event(EV_RESET, 0, 0, 0);
}

static void kiln_n32_init(MachineState *machine, int which)
{
    MemoryRegion *sys = get_system_memory();
    board = which;
    Clock *cpuclk = clock_new(OBJECT(machine), "CPUCLK");
    Clock *refclk = clock_new(OBJECT(machine), "REFCLK");
    clock_set_hz(cpuclk, CPU_HZ);
    clock_set_hz(refclk, CPU_HZ / 8);

    memory_region_init_rom(&flash, NULL, "n32.flash", FLASH_SIZE, &error_fatal);
    memory_region_add_subregion(sys, FLASH_BASE, &flash);
    memory_region_init_alias(&flash_alias, NULL, "n32.flash.alias", &flash, 0, FLASH_SIZE);
    memory_region_add_subregion(sys, 0, &flash_alias);
    memory_region_init_ram(&sram, NULL, "n32.sram", SRAM_SIZE, &error_fatal);
    memory_region_add_subregion(sys, SRAM_BASE, &sram);
    /* system memory: flash size (KiB) at 0x7e0, the unique ID at 0x7e8 */
    memory_region_init_rom(&sysmem, NULL, "n32.sysmem", SYSMEM_SIZE, &error_fatal);
    memory_region_add_subregion(sys, SYSMEM_BASE, &sysmem);
    uint8_t *sm = memory_region_get_ram_ptr(&sysmem);
    memset(sm, 0xff, SYSMEM_SIZE);
    stw_le_p(sm + 0x7e0, FLASH_SIZE / KiB);
    static const uint8_t uid[12] = { 'K', 'i', 'l', 'n', 'S', 'i', 'm', 0, 0x45, 0x55, 0x32, 0 };
    memcpy(sm + 0x7e8, uid, sizeof(uid));
    sm[0x7e8 + 11] = (uint8_t)which;

    regs = g_hash_table_new(g_direct_hash, g_direct_equal);
    touched = g_hash_table_new(g_direct_hash, g_direct_equal);
    memory_region_init_io(&periph_mr, NULL, &periph_ops, NULL, "n32.periph", PERIPH_SIZE);
    memory_region_add_subregion_overlap(sys, PERIPH_BASE, &periph_mr, -1);
    memory_region_init_io(&rcc_mr, NULL, &rcc_ops, NULL, "n32.rcc", 0x400);
    memory_region_add_subregion_overlap(sys, RCC_BASE, &rcc_mr, 1);
    for (int p = 0; p < NPORTS; p++) {
        memory_region_init_io(&gpio[p].mr, NULL, &gpio_ops, (void *)(uintptr_t)p, "n32.gpio", 0x400);
        memory_region_add_subregion_overlap(sys, GPIO_BASE + 0x400 * p, &gpio[p].mr, 1);
    }
    memory_region_init_io(&usart_mr, NULL, &usart_ops, NULL, "n32.usart1", 0x400);
    memory_region_add_subregion_overlap(sys, USART1_BASE, &usart_mr, 1);
    memory_region_init_io(&iwdg_mr, NULL, &iwdg_ops, NULL, "n32.iwdg", 0x400);
    memory_region_add_subregion_overlap(sys, IWDG_BASE, &iwdg_mr, 1);
    iwdg_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, iwdg_expired, NULL);
    for (int i = 0; i < 2; i++) {
        adcs[i].n = i;
        adcs[i].done = timer_new_ns(QEMU_CLOCK_VIRTUAL, adc_done, &adcs[i]);
        memory_region_init_io(&adcs[i].mr, NULL, &adc_ops, &adcs[i], "n32.adc", 0x400);
        memory_region_add_subregion_overlap(sys, i ? ADC2_BASE : ADC1_BASE, &adcs[i].mr, 1);
    }

    object_initialize_child(OBJECT(machine), "armv7m", &armv7m, TYPE_ARMV7M);
    DeviceState *dev = DEVICE(&armv7m);
    qdev_prop_set_uint32(dev, "num-irq", NUM_IRQ);
    qdev_prop_set_uint8(dev, "num-prio-bits", 4);
    qdev_prop_set_string(dev, "cpu-type", ARM_CPU_TYPE_NAME("cortex-m4"));
    icount_relaxed_io = !getenv("KILN_EXACT_IO");
    /* the AD5X's main board has no boot loader: its application is at the
     * start of the flash */
    uint32_t app = which == BOARD_AD5X_MAIN ? FLASH_BASE : APP_BASE;
    qdev_prop_set_uint32(dev, "init-svtor", app);
    qdev_prop_set_uint32(dev, "init-nsvtor", app);
    qdev_connect_clock_in(dev, "cpuclk", cpuclk);
    qdev_connect_clock_in(dev, "refclk", refclk);
    object_property_set_link(OBJECT(&armv7m), "memory", OBJECT(sys), &error_abort);
    sysbus_realize(SYS_BUS_DEVICE(&armv7m), &error_fatal);
    memory_region_init_io(&dwt_mr, NULL, &dwt_ops, NULL, "n32.dwt", 0x1000);
    memory_region_add_subregion_overlap(&armv7m.container, DWT_BASE, &dwt_mr, 0);

    for (int i = 0; i < HOTENDS; i++) {
        hotends[i].temp = hotends[i].block = AMBIENT_C;
    }
    if (board == BOARD_HEATER) {
        thermal_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, thermal_report, NULL);
        timer_mod(thermal_timer, 100000000);
    }
    if (AD5X) {
        ad5x_init();
    }

    static const KilnHostHooks hooks = { .level = gpio_set_input, .analog = analog_set };
    kiln_common_init(&hooks);
    qemu_register_reset(kiln_n32_reset, NULL);
    usart_irq = qdev_get_gpio_in(dev, USART1_IRQ);
    if (KB) {
        /* Kiln OS creator5.cfg: the toolhead board at 460800, the heater
         * board at 230400; ad5x.cfg: both AD5X boards at 230400 */
        kiln_serial_attach(usart_bridge_can_receive, usart_bridge_receive,
                           which == BOARD_EBOARD ? 460800 : 230400);
    } else {
        qemu_chr_fe_init(&usart_chr, serial_hd(0), &error_fatal);
        qemu_chr_fe_set_handlers(&usart_chr, usart_can_receive, usart_receive,
                                 NULL, NULL, NULL, NULL, true);
    }

    /* -kernel: the flash image from 0x08000000 (the application at 0x10000) */
    armv7m_load_kernel(armv7m.cpu, machine->kernel_filename, FLASH_BASE, FLASH_SIZE);
}

static void kiln_heaterboard_init(MachineState *m)
{
    kiln_n32_init(m, BOARD_HEATER);
}

static void kiln_eboard_init(MachineState *m)
{
    kiln_n32_init(m, BOARD_EBOARD);
}

static void kiln_heaterboard_machine_init(MachineClass *mc)
{
    static const char * const valid_cpu_types[] = { ARM_CPU_TYPE_NAME("cortex-m4"), NULL };
    mc->desc = "Kiln simulator: Flashforge Creator 5 heater board (N32G455, Cortex-M4F)";
    mc->init = kiln_heaterboard_init;
    mc->valid_cpu_types = valid_cpu_types;
    mc->default_ram_size = 0;
}
DEFINE_MACHINE_ARM("kiln-c5-heaterboard", kiln_heaterboard_machine_init)

static void kiln_eboard_machine_init(MachineClass *mc)
{
    static const char * const valid_cpu_types[] = { ARM_CPU_TYPE_NAME("cortex-m4"), NULL };
    mc->desc = "Kiln simulator: Flashforge Creator 5 toolhead board (N32G455, Cortex-M4F)";
    mc->init = kiln_eboard_init;
    mc->valid_cpu_types = valid_cpu_types;
    mc->default_ram_size = 0;
}
DEFINE_MACHINE_ARM("kiln-c5-eboard", kiln_eboard_machine_init)

static void kiln_ad5x_main_init(MachineState *m)
{
    kiln_n32_init(m, BOARD_AD5X_MAIN);
}

static void kiln_ad5x_eboard_init(MachineState *m)
{
    kiln_n32_init(m, BOARD_AD5X_EBOARD);
}

static void kiln_ad5x_main_machine_init(MachineClass *mc)
{
    static const char * const valid_cpu_types[] = { ARM_CPU_TYPE_NAME("cortex-m4"), NULL };
    mc->desc = "Kiln simulator: Flashforge AD5X main board (N32G455, Cortex-M4F)";
    mc->init = kiln_ad5x_main_init;
    mc->valid_cpu_types = valid_cpu_types;
    mc->default_ram_size = 0;
}
DEFINE_MACHINE_ARM("kiln-ad5x-mainboard", kiln_ad5x_main_machine_init)

static void kiln_ad5x_eboard_machine_init(MachineClass *mc)
{
    static const char * const valid_cpu_types[] = { ARM_CPU_TYPE_NAME("cortex-m4"), NULL };
    mc->desc = "Kiln simulator: Flashforge AD5X toolhead board (N32G455, Cortex-M4F)";
    mc->init = kiln_ad5x_eboard_init;
    mc->valid_cpu_types = valid_cpu_types;
    mc->default_ram_size = 0;
}
DEFINE_MACHINE_ARM("kiln-ad5x-eboard", kiln_ad5x_eboard_machine_init)
