import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadPeripherals, peripheralsConfig, readerSetup, vdsSetup } from '../src/peripherals';

// the page's storage: what was saved
function storage(saved: Record<string, string> = {}) {
  vi.stubGlobal('localStorage', { getItem: (k: string) => saved[k] ?? null, setItem: () => {} });
}
const saved = (printer: string, s: object) => storage({ [`kiln-sim.peripherals.${printer}`]: JSON.stringify(s) });

afterEach(() => { vi.unstubAllGlobals(); });

describe('the level switch', () => {
  it('starts plugged in, and then as the card set it', () => {
    storage();
    expect(loadPeripherals('flsunv400').probe).toBe(true);
    saved('flsunv400', { probe: false });
    expect(loadPeripherals('flsunv400').probe).toBe(false);
  });

  it('unplugged, turns probing off in Kiln OS\'s config only', () => {
    saved('flsunt1', { probe: false });
    const s = loadPeripherals('flsunt1');
    expect(peripheralsConfig(s, 'flsunt1', true)).toContain('[gcode_macro _KILN_PROBE]\nvariable_enabled: False');
    expect(peripheralsConfig(s, 'flsunt1', false)).toBe('');
    expect(peripheralsConfig(s, 'creator5pro', true)).toBe('');
    expect(peripheralsConfig({ ...s, probe: true }, 'flsunt1', true)).toBe('');
  });
});

describe('what is plugged in', () => {
  it('is nothing at first, or with a broken save', () => {
    storage();
    expect(readerSetup(loadPeripherals('flsunt1'))).toBeUndefined();
    expect(vdsSetup(loadPeripherals('flsunt1'), 'flsunt1')).toBeUndefined();
    storage({ 'kiln-sim.peripherals.flsunt1': '{' });
    expect(loadPeripherals('flsunt1').reader).toBe(false);
  });

  it('adds no config: an add-on brings its own', () => {
    saved('flsunt1', { reader: true, vds: true, camera: true });
    expect(peripheralsConfig(loadPeripherals('flsunt1'), 'flsunt1', true)).toBe('');
  });

  it('gets the ports Linux gives it', () => {
    saved('flsunt1', { reader: true, vds: true });
    let s = loadPeripherals('flsunt1');
    expect(readerSetup(s)?.path).toBe('/dev/ttyUSB0');
    expect(vdsSetup(s, 'flsunt1')?.path).toBe('/dev/ttyUSB1');
    expect(vdsSetup(s, 'creator5pro')?.path).toBe('/dev/ttyS3');
    saved('flsunt1', { reader: true, bridge: true, vds: true });
    s = loadPeripherals('flsunt1');
    expect(readerSetup(s)?.path).toBe('/dev/ttyACM0');
    expect(vdsSetup(s, 'flsunt1')?.path).toBe('/dev/ttyUSB0');
  });
});
