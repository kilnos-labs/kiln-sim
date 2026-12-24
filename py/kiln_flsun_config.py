# SPDX-License-Identifier: GPL-3.0-or-later
# The FLSun T1's and V400's Kiln OS printer configs for the simulator,
# from a Kiln OS tree with klipper/flsun, klipper/flsunt1 and
# klipper/flsunv400: their files as they are, in config/kiln-flsun/, with
# only what the emulated printer needs changed, and config/t1-kiln.cfg and
# config/v400-kiln.cfg as each printer's printer.cfg (its SAVE_CONFIG
# block included).
#
# Changed:
#  - the includes: the image installs these files at /usr/share/kiln/
#    klipper/ and the editable macros at printer_data/config/macros/;
#    here they are next to each other (kiln-flsun/, kiln-flsun/macros/);
#  - [mcu] serial: the emulated board's (/dev/kiln);
#  - what talks to the host's hardware is left out: [kiln_t1_mcu] or
#    [kiln_flsun_mcu] (the
#    board firmware's flash) and the T1's /run/kiln/t1-mcu.cfg,
#    [t1_box_light] (a Linux GPIO; F106 is a macro here) and the host's
#    temperature sensor;
#  - t1_power_loss.py (older trees) and ad5x_resume.py write their
#    state in place, not in a thread.
#
# Kiln's extras for these printers (klipper/common/extras on that tree,
# and each printer's extras/) go to config/kiln-flsun/extras/:
# kiln_lockstep.py copies them into klippy's extras when a config that
# names them loads ("# kiln-sim: extras kiln-flsun/extras"), so the
# Creator 5's (qemu/klippy_tree.sh, another Kiln tree) stay as they are.
#
# usage: python3 kiln_flsun_config.py <Kiln OS tree> <out dir (config/)>

import glob
import os
import re
import shutil
import subprocess
import sys

KILN, OUT = sys.argv[1], sys.argv[2]
K = os.path.join(KILN, 'klipper')
D = os.path.join(OUT, 'kiln-flsun')
PRINTERS = {'t1': 'flsunt1', 'v400': 'flsunv400'}

if not all(os.path.isdir(os.path.join(K, d))
           for d in ('flsun',) + tuple(PRINTERS.values())):
    print('no FLSun printers in', K, '- config/t1-kiln.cfg, v400-kiln.cfg skipped')
    sys.exit(0)


def drop_sections(text, names):
    for n in names:
        text = re.sub(r'^\[%s\]\n(?:[^\[\n#].*\n)*' % (re.escape(n),),
                      '# simulator: [%s] left out (the host\'s hardware)\n'
                      % (n,), text, flags=re.M)
    return text


def local(text):
    # the image's paths as this folder's
    text = re.sub(r'\[include /usr/share/kiln/klipper/(?:\w+/)?', '[include ',
                  text)
    text = text.replace('[include /home/klipper/printer_data/config/macros/',
                        '[include macros/')
    # the other printer_data files (nozzle.cfg, plugins-active.cfg) are
    # optional globs: none here
    text = text.replace('[include /home/klipper/printer_data/config/',
                        '[include ')
    text = re.sub(r'^\[include /run/kiln/.*\]\n',
                  '# simulator: /run/kiln (the host\'s) left out\n', text,
                  flags=re.M)
    return text


os.makedirs(os.path.join(D, 'macros'), exist_ok=True)
os.makedirs(os.path.join(D, 'extras'), exist_ok=True)
files = {
    'flsun.cfg': os.path.join(K, 'flsun', 'flsun.cfg'),
    'local.cfg': os.path.join(K, 'flsun', 'defaults', 'local.cfg'),
    'kiln.cfg': os.path.join(K, 'common', 'kiln.cfg'),
    'kiln-macros.cfg': os.path.join(K, 'common', 'kiln-macros.cfg'),
    'kiln-print.cfg': os.path.join(K, 'common', 'kiln-print.cfg'),
}
for p in PRINTERS.values():
    files[p + '.cfg'] = os.path.join(K, p, p + '.cfg')
for m in glob.glob(os.path.join(K, 'flsun', 'macros', '*.cfg')):
    files['macros/' + os.path.basename(m)] = m
for name, src in files.items():
    text = local(open(src).read())
    if name == 'flsun.cfg':
        text = drop_sections(text, ('temperature_sensor Armv7 mcu',))
    if name in ('flsunt1.cfg', 'flsunv400.cfg'):
        text = drop_sections(text, ('kiln_t1_mcu', 'kiln_flsun_mcu'))
    if name == 'flsunt1.cfg':
        text = drop_sections(text, ('t1_box_light',))
        # F106 S0|S1 was [t1_box_light]'s: the light's pin is the host's
        text = text.replace(
            '[gcode_macro LED_ON]',
            '[gcode_macro F106]\n'
            'description: Chamber light (simulator: none, the host\'s GPIO)\n'
            'gcode:\n'
            '  RESPOND MSG="chamber light {params.S|default(1)}"\n\n'
            '[gcode_macro LED_ON]', 1)
    open(os.path.join(D, name), 'w').write(text)
for src in (glob.glob(os.path.join(K, 'common', 'extras', '*.py'))
            + [f for p in PRINTERS.values()
               for f in glob.glob(os.path.join(K, p, 'extras', '*.py'))]):
    text = open(src).read()
    if os.path.basename(src) == 't1_power_loss.py':
        # the checkpoint's write: off the reactor in a thread on the
        # printer; the browser's Python has no threads, and its files are
        # in memory: written there and then
        old = 'threading.Thread(target=write_out, daemon=True).start()'
        assert text.count(old) == 1, 't1_power_loss: its write changed'
        text = text.replace(old, 'write_out()  # simulator: no threads')
    if os.path.basename(src) == 'ad5x_resume.py':
        # Kiln's resume state (the FLSuns' power-loss recovery): written
        # by a thread of its own on the printer (StateWriter); here, at
        # once, the same temporary file and rename
        old = '''            if self.thread is None:
                self.thread = threading.Thread(
                    target=self._run, name="ad5x_resume-writer")
                self.thread.daemon = True
                self.thread.start()
            self.cond.notify_all()
'''
        assert text.count(old) == 1, 'ad5x_resume: its writer changed'
        text = text.replace(old, '''            self.waiting = None
            epoch = self.epoch
        # simulator: no threads, the write here and now
        try:
            self._write_one(epoch, st)
        except Exception as e:
            self._report(logging.ERROR, "writer: %s: %s",
                         type(e).__name__, e)
''')
    open(os.path.join(D, 'extras', os.path.basename(src)), 'w').write(text)

for short, p in PRINTERS.items():
    text = open(os.path.join(K, p, 'printer.cfg')).read()
    text = text.replace('[include /usr/share/kiln/klipper/%s/%s.cfg]' % (p, p),
                        '[include kiln-flsun/%s.cfg]\n\n'
                        '# the emulated board\n[mcu]\nserial: /dev/kiln' % (p,))
    text = text.replace('[include local.cfg]', '[include kiln-flsun/local.cfg]')
    assert 'kiln-flsun/%s.cfg' % p in text and '[include /usr/share' not in text
    # the printer's device description, as the image's build makes it
    # from board/<printer>/device.toml (Kiln's extras and plugins read
    # it: /etc/kiln/device.json), when the tree has the build's files
    device = ''
    toml = os.path.join(KILN, 'buildroot', 'board', p, 'device.toml')
    tool = os.path.join(KILN, 'buildroot', 'board', 'common', 'kiln_device.py')
    if os.path.exists(toml) and os.path.exists(tool):
        out = subprocess.run([sys.executable, tool, 'json', toml], check=True,
                             capture_output=True, text=True).stdout
        open(os.path.join(D, 'device-%s.json' % short), 'w').write(out)
        device = '# kiln-sim: device kiln-flsun/device-%s.json\n' % short
    head = ('# kiln-sim: extras kiln-flsun/extras\n' + device +
            '# The FLSun %s on Kiln OS\'s printer config '
            '(py/kiln_flsun_config.py made\n# this and config/kiln-flsun/ '
            'from a Kiln OS tree): its printer.cfg.\n' % (short.upper(),))
    # Kiln takes timelapse frames with its camera plugin; slicers' files
    # call TIMELAPSE_TAKE_FRAME on every layer. None here: a no-op.
    text = re.sub(r'\n(#\*# <-+ SAVE_CONFIG)',
                  '\n# simulator: no camera\n[gcode_macro TIMELAPSE_TAKE_FRAME]\n'
                  'gcode:\n\n'
                  '# simulator: the page\'s Peripherals card and the add-ons laid\n'
                  '# on top (py/stage.sh); none, no file\n'
                  '[include kiln-sim-*.cfg]\n\n\\1', text, count=1)
    assert 'TIMELAPSE_TAKE_FRAME' in text and 'kiln-sim-*' in text
    open(os.path.join(OUT, short + '-kiln.cfg'), 'w').write(head + text)
print('config/t1-kiln.cfg, v400-kiln.cfg and config/kiln-flsun/ from', K)
