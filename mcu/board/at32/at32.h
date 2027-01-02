#ifndef __AT32_H
#define __AT32_H
// The Snapmaker U1's chips (AT32F403A, AT32F415) as far as Snapmaker's MCU
// code works them by Artery's library and not by Klipper's own interface:
// src/stm32/inductance_coil.c (the toolheads' coils) and
// power_loss_check.c. mcu/build.sh gives both this file under the names of
// the library's headers, so Snapmaker's code itself runs.
//
// The timers: TMR2 counts the coil's pulses and TMR5 times them
// (sim_u1.c). TMR4, which watches the supply for a power cut, never fires:
// the page's power switch stops the boards at once.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

#include <stdint.h>
#include "autoconf.h" // CONFIG_MACH_AT32F415

enum { FALSE, TRUE };
typedef enum { ERROR, SUCCESS } error_status;

// Timers
#define AT32_TIMERS 6
struct at32_tmr {
    volatile uint32_t ists, cval, pr, c1dt;
    uint32_t irqs;
    uint8_t on;
    void (*handler)(void);
};
extern struct at32_tmr at32_tmr[AT32_TIMERS];
#define TMR2 (&at32_tmr[2])
#define TMR4 (&at32_tmr[4])
#define TMR5 (&at32_tmr[5])
#define TMR_OVF_FLAG 1
#define TMR_C1_FLAG 2
#define TMR_C2_FLAG 4
#define TMR_OVF_INT 1
#define TMR_C1_INT 2
#define TMR_C2_INT 4
void tmr_counter_enable(struct at32_tmr *t, int on);
static inline void
tmr_interrupt_enable(struct at32_tmr *t, uint32_t irqs, int on)
{
    t->irqs = on ? t->irqs | irqs : t->irqs & ~irqs;
}
static inline void
tmr_base_init(struct at32_tmr *t, uint32_t pr, uint32_t div)
{
    (void)div;
    t->pr = pr;
}
// (an interrupt's number is its timer's)
#undef armcm_enable_irq
#define TMR4_GLOBAL_IRQn 4
#define TMR5_GLOBAL_IRQn 5
#define armcm_enable_irq(func, num, priority) (at32_tmr[num].handler = (func))

// How they are wired up inside the chip: as sim_u1.c has it, whatever is set
typedef struct {
    int input_channel_select, input_mapped_select, input_polarity_select;
} tmr_input_config_type;
enum { TMR_SELECT_CHANNEL_1, TMR_SELECT_CHANNEL_2, TMR_CC_CHANNEL_MAPPED_STI
       , TMR_CC_CHANNEL_MAPPED_DIRECT, TMR_INPUT_RISING_EDGE
       , TMR_INPUT_BOTH_EDGE };
#define tmr_counter_value_set(t, v) ((t)->cval = (v))
#define tmr_cnt_dir_set(...) ((void)0)
#define tmr_external_clock_mode1_config(...) ((void)0)
#define tmr_input_channel_init(t, config, div) ((void)(config))
#define tmr_32_bit_function_enable(...) ((void)0)
#define tmr_primary_mode_select(...) ((void)0)
#define tmr_sub_sync_mode_set(...) ((void)0)
#define tmr_trigger_input_select(...) ((void)0)
#define tmr_sub_mode_select(...) ((void)0)
#define tmr_overflow_request_source_set(...) ((void)0)
#define crm_periph_clock_enable(...) ((void)0)

// Pins: only what the power-loss code drives after a power cut, which
// never comes here
struct at32_gpio { volatile uint32_t scr, clr; };
extern struct at32_gpio at32_gpio[5];
#define GPIOA (&at32_gpio[0])
#define GPIOB (&at32_gpio[1])
#define GPIOC (&at32_gpio[2])
#define GPIOD (&at32_gpio[3])
#define GPIOE (&at32_gpio[4])
enum { GPIO_PINS_0 = 1 << 0, GPIO_PINS_3 = 1 << 3, GPIO_PINS_4 = 1 << 4
       , GPIO_PINS_5 = 1 << 5, GPIO_PINS_6 = 1 << 6, GPIO_PINS_7 = 1 << 7
       , GPIO_PINS_8 = 1 << 8, GPIO_PINS_9 = 1 << 9, GPIO_PINS_15 = 1 << 15 };
enum { GPIO_MODE_INPUT, GPIO_MODE_OUTPUT, GPIO_OUTPUT_PUSH_PULL
       , GPIO_PULL_NONE, GPIO_PULL_DOWN, GPIO_DRIVE_STRENGTH_STRONGER };
typedef struct {
    uint32_t gpio_pins;
    int gpio_mode, gpio_out_type, gpio_pull, gpio_drive_strength;
} gpio_init_type;
#define gpio_init(port, config) ((void)(port), (void)(config))
#define gpio_input_data_bit_read(port, pins) ((void)(port), (void)(pins), 0)

// Flash: the two sectors of the power-loss record (at the addresses
// power_loss_check.c has)
typedef enum { FLASH_OPERATE_DONE, FLASH_PROGRAM_ERROR, FLASH_EPP_ERROR
               , FLASH_OPERATE_TIMEOUT } flash_status_type;
#define FLASH_BASE 0x08000000
#define ERASE_TIMEOUT 0
#define FLASH_PRGMERR_FLAG 0
#define FLASH_EPPERR_FLAG 0
#if CONFIG_SIM_U1_HEAD
#define AT32_RECORD_FLASH 0x0801F800
#define AT32_SECTOR 1024
#else
#define AT32_RECORD_FLASH 0x080FF000
#define AT32_SECTOR 2048
#endif
uint8_t at32_flash_byte(uint32_t addr);
flash_status_type flash_halfword_program(uint32_t addr, uint16_t v);
flash_status_type flash_sector_erase(uint32_t addr);
#define flash_unlock() ((void)0)
#define flash_lock() ((void)0)
#define flash_operation_wait_for(timeout) ((void)(timeout), FLASH_OPERATE_DONE)
#define flash_flag_clear(flags) ((void)(flags))

#endif
