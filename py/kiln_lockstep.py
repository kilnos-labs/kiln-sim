# SPDX-License-Identifier: GPL-3.0-or-later
# Klippy under Pyodide in lockstep with the emulated board
#
# The board (QEMU's kiln-c5-mainboard in wasm) runs on its own threads
# and parks whenever it reaches the limit the host gave it (or soon after
# it sends bytes); while it is parked, the emulated clock stands still and
# klippy works. Klippy's monotonic clock IS the emulated clock: when the
# reactor would sleep, it lets the board run to its next timer instead
# and waits (JSPI) until the board parks. So the whole printer runs at
# whatever speed the host manages, deterministic, never late.
#
# The page provides (src/emu/klippyhost.js): js `kilnHost` (advance(t):
# run the board to t, a promise of the time it parked at; parkTime()),
# /dev/kiln (the board's UART) and /dev/kiln-gcode (G-code in, responses
# out).
#
# Copyright (C) 2026  Hunter Laux
# This file may be distributed under the terms of the GNU GPLv3 license.
import logging, os, sys, time, types

import js
from pyodide.ffi import run_sync

KLIPPY = '/klippy'
sys.path[:0] = [KLIPPY]
DEVICE = '/dev/kiln'

import chelper
chelper.check_build_c_library = lambda: os.path.join(KLIPPY, 'chelper',
                                                     chelper.DEST_LIB)
ffi_main, ffi_lib = chelper.get_ffi()
ffi_main.cdef("""
    void kiln_free(void *p);
    void kiln_set_monotonic(double t);
    double serialqueue_step(struct serialqueue *sq);
    int serialqueue_pull_nowait(struct serialqueue *sq
        , struct pull_queue_message *pqm);
""")

class _Lib:
    # klippy's lib, with libc's free() (the side module doesn't export it)
    def __init__(self, lib):
        self._lib = lib
    def __getattr__(self, name):
        return getattr(self._lib, 'kiln_free' if name == 'free' else name)
ffi_lib = chelper.FFI_lib = _Lib(ffi_lib)


######################################################################
# pyserial, the little serialhdl uses of it, on the board's UART device
######################################################################

class SerialException(OSError):
    pass

class Serial:
    def __init__(self, port=None, baudrate=9600, timeout=None, **kw):
        self.port = port
        self.baudrate = baudrate
        self.rts = True
        self.fd = None
    def open(self):
        self.fd = os.open(self.port, os.O_RDWR | os.O_NONBLOCK)
    def fileno(self):
        return self.fd
    def read(self, n=1):
        try:
            return os.read(self.fd, n)
        except BlockingIOError:
            return b''
    def write(self, data):
        return os.write(self.fd, data)
    def close(self):
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None

sys.modules['serial'] = types.SimpleNamespace(
    Serial=Serial, SerialException=SerialException)

import util, reactor, serialhdl, klippy
util.clear_hupcl = lambda fd: None

# klippy's executor (virtual_sdcard's file reads) without its thread: its
# submit() runs the call inline when it isn't waiting for work
import extras.aio_executor as aio_executor
class InlineExecutor(aio_executor.Executor):
    def __init__(self, reactor, thread_name=""):
        self.reactor = reactor
        self._wait_for_work = False
    def join(self):
        pass
aio_executor.Executor = InlineExecutor

# No programs run in the browser (git for INSTALL_PLUGIN, flashing tools):
# Kiln reports the OSError it gets, here one that says why
import subprocess
def _no_processes(*args, **kwargs):
    raise OSError(38, "the simulator runs no programs and has no network"
                      " (on a printer this works)")
subprocess.Popen = _no_processes
subprocess.run = _no_processes
subprocess.check_output = _no_processes
subprocess.call = _no_processes


######################################################################
# A printer host's speed: klippy's work charged to the printer's clock
######################################################################

# klippy's own work takes no printer time in lockstep (the board waits
# while it runs). On the printer it does: a slower host leaves the board
# running on while klippy thinks, and too slow a host is late with its
# commands ("Timer too close"). With a host chosen (the page's Printer
# host: kilnHost.chargeHost), the wall time klippy works between pauses,
# times how much slower that host runs Python than this tab, passes on
# the printer's clock before klippy's commands go out.

# The hosts' Python, measured on the printers running Kiln OS (2026-12-21):
# ms for a 2,000,000-step loop and for 10 JSON round trips of 20,000
# small objects (server/README.md)
HOST_BENCH = {'t1': (5724., 5856.), 'v400': (4336., 3986.)}
_here = [None]  # this tab's Python on the same work (measured once)


def _bench_here():
    import json as _json
    t = time.perf_counter()
    x = 0
    for i in range(500000):
        x += i * i % 7
    loop = (time.perf_counter() - t) * 1000 * 4
    t = time.perf_counter()
    d = [{"a": i, "b": str(i), "c": [i, i]} for i in range(20000)]
    for _ in range(3):
        _json.loads(_json.dumps(d))
    js_ms = (time.perf_counter() - t) * 1000 * 10 / 3
    logging.info("lockstep: this tab's Python: loop %.0f ms, JSON %.0f ms"
                 " (the hosts' scale)", loop, js_ms)
    return loop, js_ms


class _Charge:
    def __init__(self):
        self.mark = time.perf_counter()
        self.owed = 0.
        self.host = None
        self.factor = 0.
        # klippy's load, reported to the page every 0.5 s of printer time:
        # its work here and as charged, over the printer time it covered
        self.span_from = None
        self.work = self.charged = 0.
    def _factor(self, host):
        if host not in HOST_BENCH:
            return 0.
        if _here[0] is None:
            _here[0] = _bench_here()
            self.mark = time.perf_counter()  # (the bench isn't klippy's)
        h, me = HOST_BENCH[host], _here[0]
        return (h[0] + h[1]) / (me[0] + me[1])
    def take(self):
        # klippy's work since the board last ran, as printer time to pass
        now = time.perf_counter()
        w = now - self.mark
        self.mark = now
        host = getattr(js.kilnHost, 'chargeHost', None) or None
        if host != self.host:
            self.host, self.factor = host, self._factor(host)
            self.owed = 0.
        self.work += w
        c = w * self.factor
        self.charged += c
        self.owed += c
        # (a little at a time would cost a board run for each)
        if self.owed < 0.0002:
            return 0.
        c, self.owed = self.owed, 0.
        return c
    def ran(self, t):
        # the board ran (to printer time t): klippy's clock starts again
        self.mark = time.perf_counter()
        if self.span_from is None:
            self.span_from = t
        elif t - self.span_from >= 0.5:
            span = t - self.span_from
            report = getattr(js.kilnHost, 'klippyLoad', None)
            if report is not None:
                report(self.work / span, self.charged / span if self.host else -1.)
            self.span_from, self.work, self.charged = t, 0., 0.


######################################################################
# The reactor: sleeping is letting the board run
######################################################################

class LockstepReactor(reactor.PollReactor):
    def __init__(self):
        reactor.PollReactor.__init__(self)
        self.serial_readers = []
        self._charge = _Charge()
        self._set_time(run_sync(js.kilnHost.parkTime()))
    def _set_time(self, t):
        ffi_lib.kiln_set_monotonic(t)
    def _pump(self):
        # the serialqueues at the current time, then their messages
        next_t = self.NEVER
        for sr in self.serial_readers:
            next_t = min(next_t, sr.kiln_pump())
        return next_t
    def _advance(self, waketime):
        t = run_sync(js.kilnHost.advance(waketime))
        self._set_time(t)
        self._charge.ran(t)
    def _pay(self):
        # klippy's work on a slower host: the board runs on by it before
        # what klippy queued meanwhile goes out (so it goes out late)
        c = self._charge.take()
        if not c:
            return
        target = self.monotonic() + c
        while self.monotonic() < target:
            self._advance(target)
    def _spin_check(self, res):
        # Klippy's clock only moves when it pauses here; a loop that never
        # pauses (a timer always due, an fd always ready) stops the printer.
        # Say what keeps it busy, once per stall.
        now = self.monotonic()
        if now != getattr(self, '_spin_t', None):
            self._spin_t, self._spin_n = now, 0
            return
        self._spin_n += 1
        if self._spin_n != 20000:
            return
        due = ["%s @%.6f" % (getattr(t.underlying_callback, '__qualname__',
                                     t.underlying_callback), t.waketime)
               for t in self._timers if t.waketime <= now]
        msg = ("lockstep: klippy busy at %.6f without pausing: fds %s,"
               " due timers %s, next_timer %.6f"
               % (now, res, due, self._next_timer))
        logging.warning(msg)
        print(msg)
    def pause(self, waketime):
        # A pause to exactly now waits 1 us, standing in for the time a pass
        # through klippy's loop takes on a real host. Klipper's probing
        # moves (motion_queuing.drip_update_time) pause to now + wait_time
        # while wait_time > 0; a wait_time under the clock's resolution
        # (2e-13 s near 1400 s) gives exactly now, and with a clock that
        # only moves when klippy pauses that loop never ended (a bed mesh
        # stopped at 1376.348996 s every run).
        if waketime == self.monotonic():
            waketime += 0.000001
        return reactor.PollReactor.pause(self, waketime)
    def _check_fd_activity(self, timeout):
        self._pay()
        sq_next = self._pump()
        res = reactor.PollReactor._check_fd_activity(self, 0.)
        if timeout <= 0.:
            self._spin_check(res)
        if res or timeout <= 0.:
            return res
        now = self.monotonic()
        waketime = min(now + timeout, sq_next)
        if waketime > now:
            self._advance(waketime)
            self._pump()
        return reactor.PollReactor._check_fd_activity(self, 0.)
    def _sys_pause(self, waketime):
        self._pay()
        while self.monotonic() < waketime:
            self._advance(waketime)
            self._pump()
        return self.monotonic()
    def finalize(self):
        # The reactor is dropped (a firmware restart makes a new one): its
        # greenlets are left suspended rather than each sent GreenletExit.
        # On JSPI a finished greenlet wakes its parent, often another of
        # these, not the one in finalize(), which would then wait forever.
        self._g_dispatch = None
        self._cached_dispatch_greenlets = []
        self._all_greenlets = []
        if self._pipe_fds is not None:
            os.close(self._pipe_fds[0])
            os.close(self._pipe_fds[1])
            self._pipe_fds = None


######################################################################
# serialhdl: the session without its background thread
######################################################################

def _start_session(self, serial_dev, serial_fd_type=b'u', client_id=0):
    self.serial_dev = serial_dev
    self.serialqueue = self.ffi_main.gc(
        self.ffi_lib.serialqueue_alloc(serial_dev.fileno(), serial_fd_type,
                                       client_id, self.sq_name),
        self.ffi_lib.serialqueue_free)
    self.kiln_response = self.ffi_main.new('struct pull_queue_message *')
    self.reactor.serial_readers.append(self)
    return _orig_start_session_rest(self, serial_fd_type)

def kiln_pump(self):
    # The background thread's loop, for the messages waiting now
    sq = self.serialqueue
    if sq is None:
        return self.reactor.NEVER
    next_t = ffi_lib.serialqueue_step(sq)
    response = self.kiln_response
    while ffi_lib.serialqueue_pull_nowait(sq, response):
        count = response.len
        if count < 0:
            break
        if response.notify_id:
            params = {'#sent_time': response.sent_time,
                      '#receive_time': response.receive_time}
            completion = self.pending_notifications.pop(response.notify_id)
            self.reactor.async_complete(completion, params)
            continue
        params = self.msgparser.parse(response.msg[0:count])
        params['#sent_time'] = response.sent_time
        params['#receive_time'] = response.receive_time
        hdl = (params['#name'], params.get('oid'))
        try:
            with self.lock:
                hdl = self.handlers.get(hdl, self.handle_default)
                hdl(params)
        except:
            logging.exception("%sException in serial callback",
                              self.warn_prefix)
    return next_t

def _orig_start_session_rest(self, serial_fd_type):
    # serialhdl.SerialReader._start_session after its thread start
    import msgproto
    completion = self.reactor.register_callback(self._get_identify_data)
    identify_data = completion.wait(self.reactor.monotonic() + 5.)
    if identify_data is None:
        logging.info("%sTimeout on connect", self.warn_prefix)
        self.disconnect()
        return False
    msgparser = msgproto.MessageParser(warn_prefix=self.warn_prefix)
    msgparser.process_identify(identify_data)
    self.msgparser = msgparser
    self.register_response(self.handle_unknown, '#unknown')
    if serial_fd_type == b'c':
        wire_freq = msgparser.get_constant_float('CANBUS_FREQUENCY', None)
    else:
        wire_freq = msgparser.get_constant_float('SERIAL_BAUD', None)
    if wire_freq is not None:
        self.ffi_lib.serialqueue_set_wire_frequency(self.serialqueue,
                                                    wire_freq)
    receive_window = msgparser.get_constant_int('RECEIVE_WINDOW', None)
    if receive_window is not None:
        self.ffi_lib.serialqueue_set_receive_window(self.serialqueue,
                                                    receive_window)
    return True

def _disconnect(self):
    if self.serialqueue is not None:
        if self in self.reactor.serial_readers:
            self.reactor.serial_readers.remove(self)
        self.ffi_lib.serialqueue_exit(self.serialqueue)
        self.serialqueue = None
    if self.serial_dev is not None:
        self.serial_dev.close()
        self.serial_dev = None
    # Abort any waiting commands and then restore ability to wait
    self.abort_wait_acks()
    self.pending_notifications.clear()
    self.can_wait_acks = True

serialhdl.SerialReader._start_session = _start_session
serialhdl.SerialReader.kiln_pump = kiln_pump
serialhdl.SerialReader.disconnect = _disconnect


######################################################################
# Start
######################################################################

# The objects the page shows (the panel's Moonraker-shaped status)
STATUS_OBJECTS = ('webhooks', 'toolhead', 'gcode_move', 'print_stats',
                  'virtual_sdcard', 'extruder', 'heater_bed', 'fan',
                  'motion_report', 'idle_timeout', 'temperature_sensor ',
                  'output_pin ', 'creator5_motor ', 'led ')
STATUS_PERIOD = 0.25

def _publish_status(printer):
    import json
    def publish(eventtime):
        status = {}
        for name, obj in printer.lookup_objects():
            if (name.startswith(STATUS_OBJECTS)
                    and hasattr(obj, 'get_status')):
                try:
                    status[name] = obj.get_status(eventtime)
                except Exception:
                    logging.exception("status of %s", name)
        status['kiln'] = {'eventtime': eventtime}
        js.kilnHost.status(json.dumps(status, default=str))
        return eventtime + STATUS_PERIOD
    printer.get_reactor().register_timer(publish, printer.get_reactor().NOW)

# Klipper's API server (webhooks), as Moonraker reaches it: one client on
# /dev/kiln-api (the page's Moonraker stand-in), JSON messages ending in
# 0x03 as on klippy's Unix socket, through webhooks' own ClientConnection
class _ApiSock:
    def __init__(self, fd):
        self.fd = fd
    def fileno(self):
        return self.fd
    def recv(self, n):
        return os.read(self.fd, n)
    def send(self, data):
        return os.write(self.fd, data)
    def setblocking(self, flag):
        pass
    def close(self):
        pass

def _connect_api(printer, api_fd):
    # A client when bytes come; one that reads the end of the stream (the
    # page's apiReset: a new Moonraker connection, server/ in the repo)
    # closes, and the next bytes get a new one, as a new socket would
    import webhooks
    reactor = printer.get_reactor()
    wh = printer.lookup_object('webhooks')
    sconn = wh.sconn
    # klippy's source is /klippy here, so it names / as its path, and a real
    # Moonraker reserves that (no uploads anywhere): a path of its own
    info = wh.get_callback('info')
    def handle_info(web_request):
        info(web_request)
        if isinstance(web_request.response, dict):
            web_request.response['klipper_path'] = '/opt/kiln-sim/klippy'
    wh._endpoints['info'] = handle_info
    sock = _ApiSock(api_fd)
    listening = [None]
    class Client(webhooks.ClientConnection):
        def close(self):
            was_open = not self.is_closed()
            webhooks.ClientConnection.close(self)
            if was_open:
                listen()
    def accept(eventtime):
        reactor.unregister_fd(listening[0])
        listening[0] = None
        client = Client(sconn, sock)
        sconn.clients[client.uid] = client
    def listen():
        listening[0] = reactor.register_fd(api_fd, accept)
    listen()

# A real Moonraker's G-code files (server/): when a print starts, the file
# comes from Moonraker's gcodes folder (fetched by the page) into
# virtual_sdcard's, so the files HelixScreen and slicers see print. A file
# Moonraker doesn't have is left to virtual_sdcard, which says so.
def _files_from_moonraker(printer):
    # after the config loads: virtual_sdcard isn't there before
    printer.register_event_handler(
        'klippy:connect', lambda: _wrap_load_file(printer))

def _wrap_load_file(printer):
    vsd = printer.lookup_object('virtual_sdcard', None)
    if vsd is None or not hasattr(js.kilnHost, 'fetchGcode'):
        return
    load = vsd._load_file
    def _load_file(gcmd, filename, check_subdirs=False):
        name = filename.lstrip('/')
        path = os.path.join(vsd.sdcard_dirname, name)
        try:
            if run_sync(js.kilnHost.fetchGcode(name, path)):
                logging.info("kiln: %s from Moonraker", name)
        except Exception:
            logging.exception("kiln: fetching %s from Moonraker", name)
        return load(gcmd, filename, check_subdirs)
    vsd._load_file = _load_file

def _no_resource():
    # Pyodide has no resource module; Kiln's ad5x_mlock imports it and
    # takes an OSError from getrlimit as 'no limit known'
    if 'resource' in sys.modules:
        return
    try:
        import resource  # noqa: F401
    except ImportError:
        m = types.ModuleType('resource')
        m.RLIMIT_MEMLOCK, m.RLIM_INFINITY = 8, -1
        def getrlimit(which):
            raise OSError('no rlimits in the browser')
        m.getrlimit = getrlimit
        sys.modules['resource'] = m

def _config_extras(config_file):
    # what a config brings of its own, in its first lines ("# kiln-sim:
    # ...", py/kiln_flsun_config.py), before klippy loads anything (this
    # tab's FS only):
    #   extras <dir>   Kiln extras, over klippy's
    #   device <file>  the printer's /etc/kiln/device.json
    import shutil
    here = os.path.dirname(config_file)
    with open(config_file) as f:
        lines = []
        for line in f:
            words = line.split()
            if words[:2] != ['#', 'kiln-sim:'] or len(words) < 4:
                break
            lines.append(words[2:4])
    for what, arg in lines:
        src = os.path.join(here, arg)
        if what == 'extras':
            dst = os.path.join(os.path.dirname(klippy.__file__), 'extras')
            for name in sorted(os.listdir(src)):
                if name.endswith('.py'):
                    shutil.copy(os.path.join(src, name), os.path.join(dst, name))
            logging.info("kiln: extras from %s", src)
        elif what == 'device':
            os.makedirs('/etc/kiln', exist_ok=True)
            shutil.copy(src, '/etc/kiln/device.json')
            logging.info("kiln: /etc/kiln/device.json from %s", src)

def run(config_file, hostname=None):
    logging.basicConfig(level=logging.INFO, stream=sys.stdout,
                        format='%(message)s')
    _no_resource()
    _config_extras(config_file)
    # add-ons laid on top (py/stage.sh: KILN_SIM_ADDONS): the simulator's
    # threads, clock and ports as they load (py/kiln_shims.py)
    import kiln_shims
    kiln_shims.install()
    if hostname:
        # the printer's own host name (klippy's info, as Moonraker and
        # HelixScreen see it: HelixScreen knows printers by it)
        import socket
        socket.gethostname = lambda: hostname
    # klippy's G-code terminal: the page's lines in, responses out
    gcode_fd = os.open('/dev/kiln-gcode', os.O_RDWR | os.O_NONBLOCK)
    api_fd = (os.open('/dev/kiln-api', os.O_RDWR | os.O_NONBLOCK)
              if os.path.exists('/dev/kiln-api') else None)
    start_args = {'config_file': config_file, 'start_reason': 'startup',
                  'gcode_fd': gcode_fd, 'software_version': 'kiln-sim',
                  'cpu_info': 'Pyodide', 'device': 'browser',
                  'linux_version': '?'}
    while True:
        r = LockstepReactor()
        kiln_shims.attach(r)
        printer = klippy.Printer(r, None, start_args)
        _publish_status(printer)
        if api_fd is not None:
            # a new klippy: a real Moonraker's connection ends, it connects
            # again (the page's bridge, when there is one)
            if hasattr(js.kilnHost, 'klippyStarted'):
                js.kilnHost.klippyStarted()
            _connect_api(printer, api_fd)
            _files_from_moonraker(printer)
        res = printer.run()
        if res in ['exit', 'error_exit']:
            return res
        r.finalize()
        start_args['start_reason'] = res
