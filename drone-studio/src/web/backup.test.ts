import { afterEach, describe, expect, it } from 'vitest';
import { Runtime, type RuntimeOptions } from '../device/runtime';
import { ardupilotDemo, betaflightDemo } from '../device/sim/demo';
import { backupDiff, backupName, changesDrone, restoreChanges, sameValue } from './backup';

const options: RuntimeOptions = {
  detectMs: 600, reconnectMs: 2500,
  mav: { heartbeatMs: 800, ackMs: 250, paramIdleMs: 60, echoMs: 150, quietMs: 30, restoreMs: 400, logIdleMs: 60, esc: { responseMs: 300, settleMs: 1, retryMs: 1 } },
  bf: { mspMs: 300, cliMs: 2000, cliIdleMs: 15, pollMs: 15, rebootMs: 60, esc: { responseMs: 300, settleMs: 1, retryMs: 1 } },
};
const open: { runtime: Runtime; stop?: () => void }[] = [];
afterEach(async () => { for (const o of open.splice(0)) { await o.runtime.disconnect(); o.stop?.(); } });

/** Back up, let a change land, put the backup back: the drone ends where it started. */
async function roundTrip(runtime: Runtime, change: { id: string; value: string | number }) {
  const backup = await runtime.run('settings.snapshot', {});
  const saved = (backup.data as { values: Record<string, unknown> }).values;
  const before = runtime.settings().find(s => s.id === change.id)!.value;
  expect((await runtime.write([change], runtime.approve('write')))[0]).toMatchObject({ ok: true });
  expect(backupDiff(saved, runtime.settings())).toEqual([{ id: change.id, then: before, now: change.value }]);
  const put = await runtime.write(restoreChanges(saved, runtime.settings()), runtime.approve('write'));
  expect(put.every(r => r.ok)).toBe(true);
  expect(runtime.settings().find(s => s.id === change.id)!.value).toBe(before);
  expect(backupDiff(saved, runtime.settings())).toEqual([]);
}

describe('backups', () => {
  it('treats rounding and text forms of a number as the same value', () => {
    expect(sameValue(0.1, '0.1')).toBe(true);
    expect(sameValue(0.15, 0.1500001)).toBe(true);
    expect(sameValue(0.15, 0.16)).toBe(false);
    expect(sameValue('CRSF', 'SBUS')).toBe(false);
  });

  it('compares flight controller settings only, and only ones the backup holds', () => {
    const saved = { RTL_ALT: 1500, serialrx_provider: 'SBUS', MOT_SPIN_ARM: 0.1 };
    const settings = [
      { id: 'param.RTL_ALT', value: 2000 }, { id: 'bf.serialrx_provider', value: 'CRSF' }, { id: 'param.MOT_SPIN_ARM', value: 0.1 },
      { id: 'param.NEW_PARAM', value: 1 }, { id: 'esc.1.RTL_ALT', value: 7 },
    ];
    expect(backupDiff(saved, settings)).toEqual([
      { id: 'param.RTL_ALT', then: 1500, now: 2000 }, { id: 'bf.serialrx_provider', then: 'SBUS', now: 'CRSF' },
    ]);
  });

  it('puts values back in the type the drone uses, refusing any that moved again since', () => {
    const changes = restoreChanges({ RTL_ALT: '1500', serialrx_provider: 'SBUS' }, [{ id: 'param.RTL_ALT', value: 2000 }, { id: 'bf.serialrx_provider', value: 'CRSF' }]);
    expect(changes).toEqual([
      { id: 'param.RTL_ALT', value: 1500, expected: 2000 }, { id: 'bf.serialrx_provider', value: 'SBUS', expected: 'CRSF' },
    ]);
  });

  it('backs up before changes and configuring procedures, not before reading or spinning', () => {
    const tests = [{ id: 'cal.level', level: 2 as const }, { id: 'battery.check', level: 0 as const }, { id: 'motor.spin', level: 3 as const }];
    expect(changesDrone({ kind: 'change' }, tests)).toBe(true);
    expect(changesDrone({ kind: 'test', test: { id: 'cal.level' } }, tests)).toBe(true);
    expect(changesDrone({ kind: 'test', test: { id: 'battery.check' } }, tests)).toBe(false);
    expect(changesDrone({ kind: 'test', test: { id: 'motor.spin' } }, tests)).toBe(false);
    expect(changesDrone({ kind: 'test', test: { id: 'unknown' } }, tests)).toBe(false);
  });

  it('names automatic backups so they stand out', () => {
    const at = new Date('2026-12-18T09:30:00Z');
    expect(backupName({ craftName: 'Ripper', firmware: 'BTFL 4.5' }, true, at)).toBe('Auto backup · Ripper · 2026-12-18 09:30');
    expect(backupName({ craftName: '', firmware: 'ArduCopter' }, false, at)).toBe('ArduCopter · 2026-12-18 09:30');
    expect(backupName(undefined, false, at)).toBe('Aircraft · 2026-12-18 09:30');
  });

  it('on the Betaflight demo, undoes the receiver fix and a tune change', async () => {
    const source = betaflightDemo(), runtime = new Runtime(options);
    open.push({ runtime });
    await runtime.connect(source);
    await runtime.load();
    await roundTrip(runtime, { id: 'bf.serialrx_provider', value: 'CRSF' });
    await roundTrip(runtime, { id: 'bf.d_roll', value: 38 });
  });

  it('on the ArduPilot demo, undoes a parameter change', async () => {
    const source = ardupilotDemo({ tickMs: 10 }), runtime = new Runtime(options);
    open.push({ runtime, stop: () => source.sim.stop() });
    await runtime.connect(source);
    await runtime.load();
    await roundTrip(runtime, { id: 'param.RTL_ALT', value: 2000 });
  });
});
