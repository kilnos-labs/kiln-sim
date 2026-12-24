#!/usr/bin/env python3
# The printer's USB camera, as Kiln OS serves one: ustreamer's URLs behind
# nginx at /webcam/ (kiln-os buildroot/package/kiln-system/init.d/
# S64ad5x-camera), here on port 80 in Moonraker's container (it shares
# Moonraker's network, docker-compose.yml), so a webcam registered with
# Moonraker as Kiln registers it (stream_url /webcam/stream, relative)
# opens from HelixScreen as on the printer: http://moonraker/webcam/....
#
# The picture is the page's: the Peripherals card's camera renders the
# printer's chamber from the 3D view and POSTs each frame here (/frame,
# a JPEG; the answer, {"watched": bool}, says whether anyone is looking:
# a stream open or a snapshot in the last WATCH_S seconds, so the page
# renders often only then). POST /plug {"on": true|false}: the camera plugged in or out;
# Kiln's webcam "Chamber/Bed" enabled or disabled in Moonraker's list.
#
#   GET /webcam/stream, /webcam/?action=stream     MJPEG (multipart)
#   GET /webcam/snapshot, /webcam/snapshot.jpg,
#       /webcam/?action=snapshot                    the last frame
#   GET /state                      {"on", "frames", "age", "watched"}
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import json, os, threading, time, urllib.parse, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get('CAMERA_PORT', '80'))
MOONRAKER = os.environ.get('MOONRAKER', 'http://127.0.0.1:7125')
NAME = 'Chamber/Bed'   # Kiln's name for camera 1
BOUNDARY = 'kilnsimframe'
WATCH_S = 10.  # a snapshot keeps the camera "watched" this long


class Camera:
    def __init__(self):
        self.cond = threading.Condition()
        self.frame = None   # the last JPEG
        self.at = 0.        # when it came
        self.count = 0
        self.on = False     # plugged in
        self.streams = 0    # streams open
        self.asked = 0.     # the last snapshot asked for

    def watched(self):
        return self.streams > 0 or time.time() - self.asked < WATCH_S


cam = Camera()


def register(enabled):
    """Kiln's webcam for camera 1 in Moonraker's list, enabled or not
    (S64ad5x-camera: registered once its snapshot answers; disabled when
    the camera isn't running). One entry: an old one is updated."""
    body = {'name': NAME, 'enabled': enabled, 'service': 'mjpegstreamer-adaptive',
            'stream_url': '/webcam/stream', 'snapshot_url': '/webcam/snapshot',
            'location': 'printer', 'icon': 'mdiWebcam', 'aspect_ratio': '4:3',
            'target_fps': 15, 'target_fps_idle': 5}
    try:
        with urllib.request.urlopen(MOONRAKER + '/server/webcams/list', timeout=5) as r:
            for w in json.load(r)['result']['webcams']:
                if w.get('name') == NAME and w.get('uid'):
                    body['uid'] = w['uid']
        req = urllib.request.Request(MOONRAKER + '/server/webcams/item', method='POST',
                                     data=json.dumps(body).encode(),
                                     headers={'Content-Type': 'application/json'})
        urllib.request.urlopen(req, timeout=5).read()
        print('camera: webcam %r enabled=%s' % (NAME, enabled), flush=True)
    except Exception as exc:
        print('camera: could not register with Moonraker: %s' % (exc,), flush=True)


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        pass

    def _send(self, code, body=b'', ctype='text/plain'):
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.end_headers()
        self.wfile.write(body)

    def _what(self):
        u = urllib.parse.urlsplit(self.path)
        path = u.path.rstrip('/')
        action = urllib.parse.parse_qs(u.query).get('action', [''])[0]
        if path in ('/webcam/stream', '/stream') or action == 'stream':
            return 'stream'
        if path in ('/webcam/snapshot', '/snapshot') or action == 'snapshot':
            return 'snapshot'
        return path

    def do_GET(self):
        what = self._what()
        if what == '/state':
            return self._send(200, json.dumps({
                'on': cam.on, 'frames': cam.count,
                'age': round(time.time() - cam.at, 2) if cam.at else None,
                'watched': cam.watched(), 'streams': cam.streams}).encode(),
                'application/json')
        if what not in ('stream', 'snapshot'):
            return self._send(404, b'not found')
        if not cam.on or cam.frame is None:
            # ustreamer isn't running without a camera: nginx answers 502
            return self._send(502, b'no camera')
        if what == 'snapshot':
            cam.asked = time.time()
            return self._send(200, cam.frame, 'image/jpeg')
        self.send_response(200)
        self.send_header('Content-Type', 'multipart/x-mixed-replace;boundary=' + BOUNDARY)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Connection', 'close')
        self.end_headers()
        seen = -1
        with cam.cond:
            cam.streams += 1
        try:
            while cam.on:
                with cam.cond:
                    cam.cond.wait_for(lambda: cam.count != seen or not cam.on, timeout=5)
                    frame, seen = cam.frame, cam.count
                if not cam.on or frame is None:
                    break
                self.wfile.write(('--%s\r\nContent-Type: image/jpeg\r\nContent-Length: %d\r\n\r\n'
                                  % (BOUNDARY, len(frame))).encode() + frame + b'\r\n')
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            with cam.cond:
                cam.streams -= 1
        self.close_connection = True

    def do_POST(self):
        what = self._what()
        size = int(self.headers.get('Content-Length') or 0)
        data = self.rfile.read(size) if size else b''
        if what == '/frame':
            if not data.startswith(b'\xff\xd8'):
                return self._send(400, b'not a JPEG')
            with cam.cond:
                cam.frame, cam.at = data, time.time()
                cam.count += 1
                cam.cond.notify_all()
            return self._send(200, json.dumps({'watched': cam.watched()}).encode(),
                              'application/json')
        if what == '/plug':
            try:
                on = bool(json.loads(data or b'{}').get('on'))
            except ValueError:
                return self._send(400, b'JSON {"on": bool}')
            changed = on != cam.on
            with cam.cond:
                cam.on = on
                if not on:
                    cam.frame = None
                cam.cond.notify_all()
            if changed:
                threading.Thread(target=register, args=(on,), daemon=True).start()
            return self._send(200, json.dumps({'on': on}).encode(), 'application/json')
        return self._send(404, b'not found')


if __name__ == '__main__':
    print('camera: /webcam/ on :%d' % PORT, flush=True)
    ThreadingHTTPServer(('0.0.0.0', PORT), Handler).serve_forever()
