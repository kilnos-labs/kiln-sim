#!/usr/bin/env python3
# klippy's API socket for Moonraker, served by the klippy in a browser tab
#
# Moonraker connects to klippy_uds as to any klippy. The klippy it reaches
# runs in a tab (kiln-sim's emulated printer, under Pyodide); the tab holds
# a websocket here (/kiln-bridge/, through the page's own server) and this
# passes the bytes both ways. Binary frames are the bytes; text frames from
# here tell the tab a Moonraker connection began ("open") or ended
# ("close"), and "reset" from the tab says its klippy restarted, so
# Moonraker's connection is dropped and Moonraker connects again. One tab
# at a time: a new one takes over.
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import asyncio, logging, os

import tornado.web
import tornado.websocket

UDS = os.environ.get('KLIPPY_UDS', '/tmp/klippy_uds')
PORT = int(os.environ.get('BRIDGE_PORT', '7127'))


class Bridge:
    page = None     # the tab's websocket
    writer = None   # Moonraker's connection


bridge = Bridge()


def drop_moonraker():
    w, bridge.writer = bridge.writer, None
    if w is not None:
        w.close()


class PageSocket(tornado.websocket.WebSocketHandler):
    def check_origin(self, origin):
        return True

    def open(self):
        old, bridge.page = bridge.page, self
        if old is not None:
            old.close(1000, 'another tab took over')
        drop_moonraker()   # Moonraker connects again, to this tab's klippy
        logging.info('tab connected')

    def on_message(self, msg):
        if self is not bridge.page:
            return
        if isinstance(msg, bytes):
            if bridge.writer is not None:
                bridge.writer.write(msg)
        elif msg == 'reset':
            drop_moonraker()

    def on_close(self):
        if bridge.page is self:
            bridge.page = None
            drop_moonraker()
            logging.info('tab gone')


async def on_moonraker(reader, writer):
    page = bridge.page
    if page is None:
        # no klippy yet: Moonraker tries again
        writer.close()
        return
    drop_moonraker()
    bridge.writer = writer
    logging.info('Moonraker connected')
    try:
        page.write_message('open')
        while True:
            data = await reader.read(65536)
            if not data or bridge.writer is not writer or bridge.page is not page:
                break
            await page.write_message(data, binary=True)
    except (tornado.websocket.WebSocketClosedError, ConnectionError):
        pass
    finally:
        if bridge.writer is writer:
            bridge.writer = None
            if bridge.page is page:
                try:
                    page.write_message('close')
                except tornado.websocket.WebSocketClosedError:
                    pass
        writer.close()
        logging.info('Moonraker disconnected')


async def main():
    logging.basicConfig(level=logging.INFO, format='bridge: %(message)s')
    try:
        os.remove(UDS)
    except FileNotFoundError:
        pass
    await asyncio.start_unix_server(on_moonraker, UDS)
    tornado.web.Application([(r'/kiln-bridge/?', PageSocket)]).listen(PORT)
    logging.info('klippy_uds %s, tabs on :%d/kiln-bridge/', UDS, PORT)
    await asyncio.Event().wait()


if __name__ == '__main__':
    asyncio.run(main())
