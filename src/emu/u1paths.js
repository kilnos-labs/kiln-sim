// klippy's devices for the Snapmaker U1's four toolheads, T0 first
// (lava/printer.cfg [mcu e0]-[mcu e3]: USB ports of the printer's hub). By
// itself: the page needs it before it needs the U1's world
//
// This file may be distributed under the terms of the GNU GPLv3 license.

const USB = (port) => `/dev/serial/by-path/platform-xhci-hcd.0.auto-usb-0:1.${port}:1.0`;
export const U1_HEAD_PATHS = [USB(3), USB(4), USB(2), USB(1)];
