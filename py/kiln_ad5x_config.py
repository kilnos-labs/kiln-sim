# SPDX-License-Identifier: GPL-3.0-or-later
# The Flashforge AD5X's Kiln OS printer config for the simulator, from a
# Kiln OS tree with klipper/ad5x: its files as they are, in
# config/kiln-ad5x/, with only what the emulated printer needs changed, and
# config/ad5x-kiln.cfg as its printer.cfg.
#
# Changed:
#  - the includes: the image installs these files at /usr/share/ad5x/
#    config/ and the editable macros at printer_data/config/macros/; here
#    they are next to each other (kiln-ad5x/, kiln-ad5x/macros/);
#  - [mcu] and [mcu eboard] serial: the emulated boards' (/dev/kiln,
#    /dev/kiln-ad5x-eboard);
#  - [ad5x_weight] serial: the bed weighing board the page emulates
#    (/dev/ad5x-weight, src/emu/ad5xworld.js);
#  - [ifs] serial: the IFS the page emulates on Flashforge's firmware
#    (/dev/ad5x-ifs, src/emu/ad5xifs.js; gone with its cable out);
#  - ad5x_resume.py writes its state in place, not in a thread, and
#    ad5x_sound.py starts none (Pyodide has no threads, and the simulator
#    no speaker).
#
# Kiln's extras for the AD5X (klipper/common/extras and klipper/ad5x/
# extras) go to config/kiln-ad5x/extras/: kiln_lockstep.py copies them
# into klippy's extras when the config loads ("# kiln-sim: extras
# kiln-ad5x/extras").
#
# usage: python3 kiln_ad5x_config.py <Kiln OS tree> <out dir (config/)>

import glob
import os
import re
import sys

KILN, OUT = sys.argv[1], sys.argv[2]
K = os.path.join(KILN, 'klipper')
D = os.path.join(OUT, 'kiln-ad5x')

if not os.path.isdir(os.path.join(K, 'ad5x')):
    print('no AD5X in', K, '- config/ad5x-kiln.cfg skipped')
    sys.exit(0)


def local(text):
    # the image's paths as this folder's
    text = text.replace('[include /usr/share/ad5x/config/', '[include ')
    text = text.replace('[include /home/klipper/printer_data/config/macros/',
                        '[include macros/')
    # the other printer_data files (nozzle.cfg, plugins-active.cfg,
    # ad5x-tuning.cfg) are optional globs: none here
    text = text.replace('[include /home/klipper/printer_data/config/',
                        '[include ')
    text = re.sub(r'^\[include /run/ad5x/.*\]\n',
                  '# simulator: /run/ad5x (the host\'s) left out\n', text,
                  flags=re.M)
    # the image's plugins (zmod-compat, nopoop): not here
    text = re.sub(r'^\[include /usr/share/ad5x/plugins/.*\]\n',
                  '# simulator: the image\'s plugins left out\n', text,
                  flags=re.M)
    return text


def serial(text, section, path):
    new, n = re.subn(r'(^\[%s\]\n(?:.*\n)*?)serial: .*\n' % re.escape(section),
                     r'\1serial: %s\n' % path, text, count=1, flags=re.M)
    assert n == 1, 'no serial in [%s]' % section
    return new


os.makedirs(os.path.join(D, 'macros'), exist_ok=True)
os.makedirs(os.path.join(D, 'extras'), exist_ok=True)
files = {
    'kiln.cfg': os.path.join(K, 'common', 'kiln.cfg'),
    'kiln-macros.cfg': os.path.join(K, 'common', 'kiln-macros.cfg'),
    'kiln-print.cfg': os.path.join(K, 'common', 'kiln-print.cfg'),
}
for name in ('ad5x.cfg', 'ifs.cfg', 'setup.cfg', 'plugins.cfg', 'unit.cfg',
             'local.cfg', 'generic-flashforge-ifs.cfg'):
    if os.path.exists(os.path.join(K, 'ad5x', name)):
        files[name] = os.path.join(K, 'ad5x', name)
for m in glob.glob(os.path.join(K, 'ad5x', 'macros', '*.cfg')):
    files['macros/' + os.path.basename(m)] = m
for name, src in files.items():
    text = local(open(src).read())
    if name == 'ad5x.cfg':
        text = serial(text, 'mcu', '/dev/kiln')
        text = serial(text, 'mcu eboard', '/dev/kiln-ad5x-eboard')
        text = serial(text, 'ad5x_weight', '/dev/ad5x-weight')
    if name == 'ifs.cfg':
        text = serial(text, 'ifs', '/dev/ad5x-ifs')
    open(os.path.join(D, name), 'w').write(text)
for src in (glob.glob(os.path.join(K, 'common', 'extras', '*.py'))
            + glob.glob(os.path.join(K, 'ad5x', 'extras', '*.py'))):
    text = open(src).read()
    if os.path.basename(src) == 'ad5x_resume.py':
        # Kiln's resume state: written by a thread of its own on the
        # printer (StateWriter); here, at once, the same temporary file
        # and rename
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
    if os.path.basename(src) == 'ad5x_sound.py':
        # the player's thread: SOUND_STOP starts it, with nothing to stop
        old = '''            if self.thread is None:
                self.thread = threading.Thread(target=self._run,
                                               name="ad5x_sound")
                self.thread.daemon = True
                self.thread.start()
            self.cond.notify_all()
'''
        assert text.count(old) == 1, 'ad5x_sound: its player changed'
        text = text.replace(old, '''            # simulator: no speaker, no player
            self.waiting = None
''')
    open(os.path.join(D, 'extras', os.path.basename(src)), 'w').write(text)

text = open(os.path.join(K, 'ad5x', 'printer.cfg')).read()
text = text.replace('[include /usr/share/ad5x/config/ad5x.cfg]',
                    '[include kiln-ad5x/ad5x.cfg]')
text = text.replace('[include unit.cfg]', '[include kiln-ad5x/unit.cfg]')
text = text.replace('[include local.cfg]', '[include kiln-ad5x/local.cfg]')
assert 'kiln-ad5x/ad5x.cfg' in text and '[include /usr/share' not in text
head = ('# kiln-sim: extras kiln-ad5x/extras\n'
        '# The Flashforge AD5X on Kiln OS\'s printer config '
        '(py/kiln_ad5x_config.py made\n# this and config/kiln-ad5x/ '
        'from a Kiln OS tree): its printer.cfg.\n')
# Kiln takes timelapse frames with its camera plugin; slicers' files call
# TIMELAPSE_TAKE_FRAME on every layer. None here: a no-op. And the page's
# Peripherals card's config, and add-ons' laid on top.
tail = ('\n# simulator: no camera\n[gcode_macro TIMELAPSE_TAKE_FRAME]\n'
        'gcode:\n\n'
        '# simulator: the page\'s peripherals, and add-ons laid on top\n'
        '# (py/stage.sh KILN_SIM_ADDONS); none, no file\n'
        '[include kiln-sim-*.cfg]\n')
m = re.search(r'\n#\*# <-+ SAVE_CONFIG', text)
text = text[:m.start()] + tail + text[m.start():] if m else text + tail
open(os.path.join(OUT, 'ad5x-kiln.cfg'), 'w').write(head + text)
print('config/ad5x-kiln.cfg and config/kiln-ad5x/ from', K)
