import { afterEach, describe, expect, it } from 'vitest';
import { loopback } from '../transport';
import { InavSim, type InavSimOptions } from '../sim/inav';
import { inavFrame, type MotorRule } from '../airframe';
import type { Grant } from '../types';
import { parseDump, restoreLines } from './cli';
import { BetaflightDriver } from './driver';

const timing = { mspMs: 300, cliMs: 2000, cliIdleMs: 15, pollMs: 15, rebootMs: 60, esc: { responseMs: 300, settleMs: 1, retryMs: 1 } };
const grant = (operation: string, ...conditions: Grant['conditions'][number][]): Grant => ({ operation, conditions });
const open: BetaflightDriver[] = [];
async function plug(sim: InavSim) {
  const [host, device] = loopback('sim');
  sim.attach(device);
  const driver = await BetaflightDriver.connect(host, { timing });
  open.push(driver);
  return driver;
}
async function bench(options: InavSimOptions = {}) { const sim = new InavSim(options); return { sim, driver: await plug(sim) }; }
afterEach(async () => { for (const d of open.splice(0)) await d.close(); });
const until = async (check: () => boolean, ms = 1500) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error('condition not reached'); await new Promise(r => setTimeout(r, 10)); } };
const rule = (throttle: number, roll = 0, pitch = 0, yaw = 0): MotorRule => ({ throttle, roll, pitch, yaw });
const QUAD = [rule(1, -1, 1, -1), rule(1, -1, -1, 1), rule(1, 1, 1, 1), rule(1, 1, -1, -1)];

describe('INAV layouts from the motor mix', () => {
  it('draws a 4+1 quadplane: four lift motors in hover, a pusher in plane and transition', () => {
    const frame = inavFrame([{ platform: 'AIRPLANE', rules: [rule(-1), rule(-1), rule(-1), rule(-1), rule(1)] }, { platform: 'MULTIROTOR', rules: [...QUAD, rule(-1.2)] }], 0);
    expect(frame).toMatchObject({ label: 'VTOL · 4 lift + 1 forward', known: true, modes: ['Plane', 'Hover'] });
    expect(frame.motors.map(m => [m.number, m.role, m.modes, m.spin])).toEqual([[1, 'lift', [1], 'cw'], [2, 'lift', [1], 'ccw'], [3, 'lift', [1], 'ccw'], [4, 'lift', [1], 'cw'], [5, 'forward', [0, 1], 'unknown']]);
    // Motor 1 is rear right, as in INAV's Quad X; the pusher is at the tail.
    expect(frame.motors[0]).toMatchObject({ x: 0.707, y: -0.707 });
    expect(frame.motors[4]).toMatchObject({ x: 0, y: -0.66 });
  });
  it('knows a tilt-rotor, whose lift motors also run as a plane', () => {
    const tri = [rule(1, -1, -0.667), rule(1, 1, -0.667), rule(1, 0, 1.333)];
    const frame = inavFrame([{ platform: 'AIRPLANE', rules: [rule(1), rule(1), rule(-1)] }, { platform: 'TRICOPTER', rules: tri }], 1);
    expect(frame.label).toBe('Tilt-rotor VTOL · 3 motors');
    expect(frame.motors[2]).toMatchObject({ x: 0, y: -1, role: 'lift', modes: [1] });
  });
  it('draws ordinary aircraft without modes', () => {
    expect(inavFrame([{ platform: 'MULTIROTOR', rules: QUAD }, { platform: 'MULTIROTOR', rules: [] }], 0)).toMatchObject({ label: 'Quad X', known: true });
    expect(inavFrame([{ platform: 'MULTIROTOR', rules: QUAD }], 0, true).motors.map(m => m.spin)).toEqual(['ccw', 'cw', 'cw', 'ccw']);
    const plane = inavFrame([{ platform: 'AIRPLANE', rules: [rule(1, 0, 0, 0.3), rule(1, 0, 0, -0.3)] }], 0);
    expect(plane).toMatchObject({ label: 'Plane · 2 motors' });
    expect(plane.modes).toBeUndefined();
    expect(plane.motors.map(m => [m.role, m.x])).toEqual([['forward', -0.45], ['forward', 0.45]]);
  });
  it('stops reading at the first rule with throttle 0, as INAV does', () => {
    expect(inavFrame([{ platform: 'MULTIROTOR', rules: [rule(1, -1, 1), rule(0), rule(1, 1, -1)] }], 0).motors).toHaveLength(1);
  });
});

describe('INAV console', () => {
  it('reads both mixer profiles from dump all, and keeps the control profile in use', () => {
    const dump = parseDump(['set looptime = 1000', 'control_profile 1', 'set mc_p_roll = 40', 'control_profile 2', 'set mc_p_roll = 50', 'mixer_profile 1', 'set platform_type = AIRPLANE', 'mmix reset', 'mmix 0 -1.000 0.000 0.000 0.000', 'smix reset', 'smix 0 0 0 100 0 -1',
      'mixer_profile 2', 'set platform_type = MULTIROTOR', 'mmix 0 1.000 -1.000 1.000 -1.000', 'servo 0 1000 2000 1500 -100', 'battery_profile 1', 'set bat_cells = 4', 'control_profile 2', 'mixer_profile 1', 'battery_profile 1', 'save'].join('\n'));
    expect(dump.settings).toEqual([{ name: 'looptime', value: '1000', scope: undefined }, { name: 'mc_p_roll', value: '50', scope: 'control_profile 2' }, { name: 'bat_cells', value: '4', scope: 'battery_profile 1' }]);
    expect(dump.mixer['1']).toEqual({ settings: { platform_type: 'AIRPLANE' }, mmix: { '0': '-1.000 0.000 0.000 0.000' }, smix: { '0': '0 0 100 0 -1' } });
    expect(dump.mixer['2'].mmix['0']).toBe('1.000 -1.000 1.000 -1.000');
    expect(dump.servo['0']).toBe('1000 2000 1500 -100');
    expect(dump.selected).toMatchObject({ mixer_profile: '1', control_profile: '2' });
  });
  it('restores an INAV backup with its profiles and mixes', () => {
    const { lines, rejected } = restoreLines('mixer_profile 2\nset platform_type = MULTIROTOR\nmmix reset\nmmix 4 -1.200 0.000 0.000 0.000\nsmix reset\nsmix 0 3 38 50 0 -1\nservo 3 1000 2000 1500 100\ncontrol_profile 1\nmixer_profile 1\nbattery_profile 1\nsave\n');
    expect(rejected).toEqual([]);
    expect(lines).toHaveLength(10);
  });
});

describe('INAV VTOL on the bench', () => {
  it('connects through INAV status, knows it is a VTOL in plane mode, and follows the switch', async () => {
    const { driver, sim } = await bench();
    expect(driver.identity).toMatchObject({ stack: 'inav', vehicle: 'vtol' });
    expect(driver.airframe().label).toBe('VTOL · 4 lift + 1 forward');
    expect(driver.state()).toMatchObject({ mode: 'Disarmed', flightMode: 0, armingBlocks: [] });
    expect(driver.state().sensors).toMatchObject({ gyro: 'ok', accel: 'ok', receiver: 'ok' });
    expect(driver.tests().find(t => t.id === 'motor.spin')!.args![0].max).toBe(5);
    sim.mixerProfile = 1;
    await until(() => driver.state().flightMode === 1);
  });

  it('reports INAV arming blocks in plain words', async () => {
    const { driver } = await bench({ rxLoss: true });
    const prearm = await driver.run('prearm.check');
    expect(prearm.ok).toBe(false);
    expect(prearm.summary).toContain('No signal from the receiver');
  });

  it('lists each mixer profile as settings in the Motors part, named by what it flies as', async () => {
    const { driver, sim } = await bench();
    await driver.loadSettings();
    const all = driver.settings();
    expect(all.find(s => s.id === 'bf.mixer.1.platform_type')).toMatchObject({ value: 'AIRPLANE', type: 'enum', part: 'motors', group: 'Mixer profile 1 · Plane', title: 'Aircraft type' });
    expect(all.find(s => s.id === 'bf.mixer.2.mixer_switch_trans_timer')).toMatchObject({ value: 30, unit: '×0.1 s', group: 'Mixer profile 2 · Hover' });
    expect(all.find(s => s.id === 'bf.mmix.2')).toMatchObject({ value: '1 -1 1 -1 / 1 -1 -1 1 / 1 1 1 1 / 1 1 -1 -1 / -1.2 0 0 0', title: 'Motor mix', group: 'Mixer profile 2 · Hover' });
    expect(all.find(s => s.id === 'bf.mmix.1')).toMatchObject({ value: '-1 0 0 0 / -1 0 0 0 / -1 0 0 0 / -1 0 0 0 / 1 0 0 0' });
    expect(all.find(s => s.id === 'bf.smix.1')).toMatchObject({ value: '0 0 100 0 -1 / 1 1 100 0 -1 / 2 2 100 0 -1', title: 'Servo mix' });
    expect(all.find(s => s.id === 'bf.smix.2')).toMatchObject({ value: '' });
    expect(all.find(s => s.id === 'bf.servo.0')).toMatchObject({ value: '1000 2000 1500 100', group: 'Servo outputs' });
    expect(all.find(s => s.id === 'bf.servo.7')).toBeDefined();
    expect(all.find(s => s.id === 'bf.servo.9')).toBeUndefined();
    expect(all.find(s => s.id === 'bf.aux.2')?.description).toMatch(/62 mixer profile 2/);
    expect(all.filter(s => s.id === 'bf.p_roll')).toHaveLength(1);
    expect(driver.airframe().label).toBe('VTOL · 4 lift + 1 forward');
    // INAV restarts when the console is left. Reading changes nothing.
    expect(sim.profileSwitches).toEqual([]);
  });

  it('changes the other mixer profile, switches back before saving, and the change survives the restart', async () => {
    const { driver, sim } = await bench();
    const results = await driver.write([
      { id: 'bf.mmix.2', value: '1 -1 1 -1 / 1 -1 -1 1 / 1 1 1 1 / 1 1 -1 -1 / -1.3 0 0 0', expected: '1 -1 1 -1 / 1 -1 -1 1 / 1 1 1 1 / 1 1 -1 -1 / -1.2 0 0 0' },
      { id: 'bf.mixer.2.mixer_automated_switch', value: 'ON' },
      { id: 'bf.mixer.1.mixer_automated_switch', value: 'ON' },
      { id: 'bf.smix.2', value: '3 38 50 0' },
      { id: 'bf.servo.3', value: '1100 1900 1500 -100' },
    ], { grant: grant('write') });
    expect(results.map(r => r.ok)).toEqual([true, true, true, true, true]);
    expect(results[0]).toMatchObject({ before: '1 -1 1 -1 / 1 -1 -1 1 / 1 1 1 1 / 1 1 -1 -1 / -1.2 0 0 0', after: '1 -1 1 -1 / 1 -1 -1 1 / 1 1 1 1 / 1 1 -1 -1 / -1.3 0 0 0' });
    expect(sim.profileSwitches).toEqual([2, 1]);
    expect(sim.reboots).toBe(1);
    expect(sim.mixerProfile).toBe(0);
    expect(sim.mixers[1].mmix[4]).toBe('-1.300 0.000 0.000 0.000');
    expect(sim.mixers[1].smix[0]).toBe('3 38 50 0 -1');
    expect(sim.mixers[0].settings.mixer_automated_switch).toBe('ON');
    expect(sim.servos[3]).toBe('1100 1900 1500 -100');
    const again = await plug(sim);
    const [hover] = await again.refresh(['bf.mmix.2']);
    expect(hover.value).toMatch(/ \/ -1\.3 0 0 0$/);
    expect(sim.profileSwitches).toEqual([2, 1]);
  });

  it('refuses a motor mix that would silently drop later motors, and still switches back', async () => {
    const { driver, sim } = await bench();
    const results = await driver.write([
      { id: 'bf.mmix.2', value: '1 -1 1 -1 / 0 0 0 0 / 1 1 1 1' }, { id: 'bf.smix.1', value: '0 0 100' }, { id: 'bf.mmix.1', value: '1 0 0 0', expected: '9 9 9 9' },
    ], { grant: grant('write') });
    expect(results.every(r => !r.ok)).toBe(true);
    expect(results[0].note).toMatch(/Throttle 0 on motor 2 would end the motor list/);
    expect(results[1].note).toMatch(/servo, input, rate, speed/);
    expect(results[2].note).toMatch(/is now -1 0 0 0/);
    expect(sim.mixers[1].mmix[0]).toBe('1.000 -1.000 1.000 -1.000');
    expect(sim.profileSwitches).toEqual([]);
    expect(sim.mixerProfile).toBe(0);
    expect(sim.cliLog).not.toContain('save');
  });

  it('builds a hover mix from nothing in one approved change, and puts the old mix back if the board will not take it', async () => {
    const { driver, sim } = await bench();
    sim.mixers[1].mmix = [];
    const [built] = await driver.write([{ id: 'bf.mmix.2', value: '1 -1 1 -1 / 1 -1 -1 1 / 1 1 1 1 / 1 1 -1 -1 / -1.2 0 0 0', expected: '' }], { grant: grant('write') });
    expect(built).toMatchObject({ ok: true, before: '' });
    expect(sim.mixers[1].mmix).toHaveLength(5);
    expect(sim.profileSwitches).toEqual([2, 1]);
    const again = await plug(sim);
    expect(again.airframe().label).toBe('VTOL · 4 lift + 1 forward');
    // Thirteen motors is more than the board has: refused before anything is sent.
    const [tooMany] = await again.write([{ id: 'bf.mmix.1', value: Array(13).fill('1 0 0 0').join(' / ') }], { grant: grant('write') });
    expect(tooMany.note).toMatch(/motors 1 to 12/);
  });

  it('checks servos while the sticks move, and names one that does not', async () => {
    const good = await bench();
    const ok = await good.driver.run('servo.check', { args: { seconds: 1 } });
    expect(ok.ok).toBe(true);
    expect(ok.summary).toMatch(/^Servo 1 moved/);
    const stuck = await bench({ stuckServo: 1 });
    const bad = await stuck.driver.run('servo.check', { args: { seconds: 1 } });
    expect(bad.ok).toBe(false);
    expect(bad.summary).toMatch(/servo 2 did not move/);
  });

  it('is an ordinary quad when mixer profile 2 is empty', async () => {
    const { driver } = await bench({ vtol: false });
    expect(driver.identity.vehicle).toBe('quad');
    expect(driver.airframe()).toMatchObject({ label: 'Quad X', known: true });
    expect(driver.airframe().modes).toBeUndefined();
    expect(driver.state().flightMode).toBeUndefined();
    await driver.loadSettings();
    const all = driver.settings();
    expect(all.find(s => s.id === 'bf.mixer.1.platform_type')).toMatchObject({ group: 'Mixer' });
    expect(all.find(s => s.id === 'bf.mixer.2.platform_type')).toMatchObject({ group: 'Mixer profile 2 · not in use' });
  });
});
