import type { ProposalLike } from '../bench/bench';
import type { Change, Setting, SettingValue, TestSpec } from '../device/types';

/**
 * Backups, and putting one back. A backup is the settings.snapshot result: every flight controller setting, by the
 * firmware's own name. Armable takes one by itself before an assistant first changes the drone on a connection, so
 * whatever the assistant does next can be undone with one click.
 */

/** Two readings of one setting are the same value: as text, or as numbers within rounding. */
export const sameValue = (a: unknown, b: unknown) => String(a) === String(b)
  || (Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && Math.abs(Number(a) - Number(b)) <= Math.max(1e-6, Math.abs(Number(b)) * 1e-5));

/** The firmware's own name for a flight controller setting, as a backup stores it. ESC settings are not in backups. */
export const backupKey = (id: string) => /^(param|bf)\./.test(id) ? id.replace(/^(param|bf)\./, '') : undefined;

/** Every setting a backup holds a different value for: then, and now. */
export function backupDiff(saved: Record<string, unknown>, settings: Pick<Setting, 'id' | 'value'>[]) {
  return settings.flatMap(s => {
    const key = backupKey(s.id);
    return key !== undefined && key in saved && !sameValue(saved[key], s.value) ? [{ id: s.id, then: saved[key], now: s.value }] : [];
  });
}

/**
 * The writes that put a backup back. Each one expects the value the drone holds now, so a setting that moved again
 * in the meantime is refused rather than overwritten.
 */
export function restoreChanges(saved: Record<string, unknown>, settings: Pick<Setting, 'id' | 'value'>[]): Change[] {
  return backupDiff(saved, settings).map(({ id, then, now }) => ({
    id, value: (typeof now === 'number' ? Number(then) : String(then)) as SettingValue, expected: now,
  }));
}

/** Changes settings, or runs a procedure that configures the drone (level 2): worth a backup first. */
export function changesDrone(proposal: Pick<ProposalLike, 'kind' | 'test'>, tests: Pick<TestSpec, 'id' | 'level'>[]) {
  if (proposal.kind === 'change') return true;
  const spec = proposal.test && tests.find(t => t.id === proposal.test!.id);
  return spec?.level === 2;
}

/** What a backup is called in the list. Automatic ones say so. */
export function backupName(identity: { craftName?: string; firmware?: string } | undefined, auto = false, at = new Date()) {
  return `${auto ? 'Auto backup · ' : ''}${identity?.craftName || identity?.firmware || 'Aircraft'} · ${at.toISOString().slice(0, 16).replace('T', ' ')}`;
}
