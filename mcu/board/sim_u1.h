#ifndef __SIM_U1_H
#define __SIM_U1_H
// The Snapmaker U1's motors, drivers and coil (sim_u1.c)
#include <stdint.h>

int u1_out(uint8_t pin, uint8_t val);
int u1_in(uint8_t pin);
void u1_spi(uint8_t bus, uint8_t receive_data, uint8_t len, uint8_t *data);

#endif
