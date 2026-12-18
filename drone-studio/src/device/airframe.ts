import type { Airframe, MotorSlot } from './types';

/** Motor layouts, as the firmware projects document them. Angles are degrees clockwise from the nose. */
type Spec = [number: number, angle: number, spin: 'cw' | 'ccw'][];
const at = (spec: Spec): MotorSlot[] => spec.map(([number, angle, spin]) => ({
  number, spin, x: +Math.sin((angle * Math.PI) / 180).toFixed(3), y: +Math.cos((angle * Math.PI) / 180).toFixed(3),
}));
const flip = (motors: MotorSlot[]): MotorSlot[] => motors.map(m => ({ ...m, spin: m.spin === 'cw' ? 'ccw' : m.spin === 'ccw' ? 'cw' : 'unknown' }));

// ArduPilot AP_MotorsMatrix: FRAME_CLASS / FRAME_TYPE.
const ARDU: Record<string, { label: string; motors: Spec }> = {
  '1/0': { label: 'Quad +', motors: [[1, 90, 'ccw'], [2, -90, 'ccw'], [3, 0, 'cw'], [4, 180, 'cw']] },
  '1/1': { label: 'Quad X', motors: [[1, 45, 'ccw'], [2, -135, 'ccw'], [3, -45, 'cw'], [4, 135, 'cw']] },
  '1/3': { label: 'Quad H', motors: [[1, 45, 'cw'], [2, -135, 'cw'], [3, -45, 'ccw'], [4, 135, 'ccw']] },
  '1/12': { label: 'Quad X · Betaflight order', motors: [[1, 135, 'cw'], [2, 45, 'ccw'], [3, -135, 'ccw'], [4, -45, 'cw']] },
  '1/13': { label: 'Quad X · DJI order', motors: [[1, 45, 'ccw'], [2, -45, 'cw'], [3, -135, 'ccw'], [4, 135, 'cw']] },
  '1/14': { label: 'Quad X · clockwise order', motors: [[1, -45, 'cw'], [2, 45, 'ccw'], [3, 135, 'cw'], [4, -135, 'ccw']] },
  '1/18': { label: 'Quad X · Betaflight order, props out', motors: [[1, 135, 'ccw'], [2, 45, 'cw'], [3, -135, 'cw'], [4, -45, 'ccw']] },
  '2/0': { label: 'Hex +', motors: [[1, 0, 'cw'], [2, 180, 'ccw'], [3, -120, 'cw'], [4, 60, 'ccw'], [5, -60, 'ccw'], [6, 120, 'cw']] },
  '2/1': { label: 'Hex X', motors: [[1, 90, 'cw'], [2, -90, 'ccw'], [3, -30, 'cw'], [4, 150, 'ccw'], [5, 30, 'ccw'], [6, -150, 'cw']] },
  '3/1': { label: 'Octo X', motors: [[1, 22.5, 'cw'], [2, -157.5, 'cw'], [3, 67.5, 'ccw'], [4, 157.5, 'ccw'], [5, -22.5, 'ccw'], [6, -112.5, 'ccw'], [7, -67.5, 'cw'], [8, 112.5, 'cw']] },
};
const CLASS_COUNT: Record<number, number> = { 1: 4, 2: 6, 3: 8, 4: 8, 5: 6, 7: 3, 12: 12, 14: 10 };

/** A ring of motors with no claimed order or direction, for layouts Armable does not know. */
export function unknownFrame(count: number, label = 'Unknown layout'): Airframe {
  const motors: MotorSlot[] = Array.from({ length: count }, (_, i) => {
    const angle = (360 / count) * i + (count % 2 ? 0 : 180 / count);
    return { number: i + 1, spin: 'unknown', x: +Math.sin((angle * Math.PI) / 180).toFixed(3), y: +Math.cos((angle * Math.PI) / 180).toFixed(3) };
  });
  return { id: `unknown-${count}`, label, motors, known: false };
}
export function ardupilotFrame(frameClass: number | undefined, frameType: number | undefined, fallbackCount = 4): Airframe {
  const hit = ARDU[`${frameClass}/${frameType}`];
  if (hit) return { id: `ardupilot-${frameClass}-${frameType}`, label: hit.label, motors: at(hit.motors), known: true };
  return unknownFrame(CLASS_COUNT[frameClass ?? 0] ?? fallbackCount, frameClass === undefined ? 'Layout not read yet' : `Frame class ${frameClass}, type ${frameType}`);
}
// Betaflight mixer.c: QUADX is rear-right, front-right, rear-left, front-left.
const BF: Record<number, { label: string; motors: Spec }> = {
  3: { label: 'Quad X', motors: [[1, 135, 'cw'], [2, 45, 'ccw'], [3, -135, 'ccw'], [4, -45, 'cw']] },
  2: { label: 'Quad +', motors: [[1, 180, 'cw'], [2, 90, 'ccw'], [3, -90, 'ccw'], [4, 0, 'cw']] },
};
const BF_COUNT: Record<number, number> = { 1: 3, 2: 4, 3: 4, 4: 2, 6: 6, 7: 6, 9: 4, 10: 6, 11: 8, 12: 8, 13: 8, 17: 4, 18: 6 };
export function betaflightFrame(mixer: number | undefined, yawReversed: boolean, motorCount = 4): Airframe {
  const hit = mixer === undefined ? undefined : BF[mixer];
  if (hit) return { id: `betaflight-${mixer}${yawReversed ? '-reversed' : ''}`, label: yawReversed ? `${hit.label} · props out` : hit.label, motors: yawReversed ? flip(at(hit.motors)) : at(hit.motors), known: true };
  return unknownFrame(BF_COUNT[mixer ?? 0] ?? motorCount, mixer === undefined ? 'Layout not read yet' : `Mixer ${mixer}`);
}
/** PX4 publishes real rotor positions and spin in its control-allocation parameters. */
export function px4Frame(param: (name: string) => number | undefined): Airframe {
  const count = param('CA_ROTOR_COUNT');
  if (!count) return unknownFrame(4, 'Layout not read yet');
  const raw = Array.from({ length: count }, (_, i) => ({ px: param(`CA_ROTOR${i}_PX`), py: param(`CA_ROTOR${i}_PY`), km: param(`CA_ROTOR${i}_KM`) }));
  if (raw.some(r => r.px === undefined || r.py === undefined)) return unknownFrame(count, 'Layout not read yet');
  const reach = Math.max(...raw.map(r => Math.hypot(r.px!, r.py!)), 1e-6);
  return {
    id: 'px4-control-allocation', label: `${count} rotors`, known: true,
    motors: raw.map((r, i) => ({ number: i + 1, x: +(r.py! / reach).toFixed(3), y: +(r.px! / reach).toFixed(3), spin: r.km === undefined || r.km === 0 ? 'unknown' : r.km > 0 ? 'ccw' : 'cw' })),
  };
}

/** One INAV motor mix rule (`mmix`): how much throttle, roll, pitch and yaw drive the motor. */
export interface MotorRule { throttle: number; roll: number; pitch: number; yaw: number }
/** INAV keeps up to two mixer profiles; a VTOL flies on one as a plane and on the other as a multirotor. */
export interface InavMixer { platform?: string; rules: MotorRule[] }
export const INAV_PLATFORMS = ['MULTIROTOR', 'AIRPLANE', 'HELICOPTER', 'TRICOPTER', 'ROVER', 'BOAT'];
/** INAV stops reading rules at the first with throttle 0. -1 holds a place; between -2 and -1 spins only while transitioning. */
export function activeRules(rules: MotorRule[]): MotorRule[] {
  const end = rules.findIndex(r => r.throttle === 0);
  return end < 0 ? rules : rules.slice(0, end);
}
const runs = (r: MotorRule | undefined) => !!r && (r.throttle > 0 || (r.throttle > -2 && r.throttle < -1));
const isPlane = (platform?: string) => platform === 'AIRPLANE';
const COUNT_NAMES: Record<number, string> = { 3: 'Tricopter', 4: 'Quad', 6: 'Hex', 8: 'Octo' };
export function modeName(platform: string | undefined, index: number) {
  return isPlane(platform) ? 'Plane' : platform === 'MULTIROTOR' || platform === 'TRICOPTER' || platform === 'HELICOPTER' ? 'Hover' : `Mixer profile ${index + 1}`;
}
/** Is this a VTOL: two mixer profiles with motors, one a plane and the other a multirotor? */
export function inavIsVtol(profiles: InavMixer[]) {
  const used = profiles.filter(p => activeRules(p.rules).some(runs));
  return used.length >= 2 && used.some(p => isPlane(p.platform)) && used.some(p => !isPlane(p.platform));
}

/**
 * INAV draws its layout from the motor mix itself, so the layout is read, not looked up.
 * A motor rolls right by speeding up on the left, so it sits at x = -roll; it pitches down by speeding up at the rear, so y = -pitch.
 * Positive yaw speeds up the motors that turn anticlockwise.
 */
export function inavFrame(profiles: InavMixer[], current: number, inverted = false): Airframe {
  const vtol = inavIsVtol(profiles);
  const shown = vtol ? profiles.map((p, i) => ({ p, i })).filter(({ p }) => activeRules(p.rules).some(runs)) : [{ p: profiles[current] ?? profiles[0], i: current }];
  const rules = shown.map(({ p, i }) => ({ i, plane: isPlane(p?.platform), rules: activeRules(p?.rules ?? []) }));
  const count = Math.max(0, ...rules.map(r => r.rules.reduce((n, rule, k) => runs(rule) ? k + 1 : n, 0)));
  if (!count) return unknownFrame(4, profiles.length ? 'No motors in the mix' : 'Layout not read yet');
  const slots = Array.from({ length: count }, (_, k) => {
    const hover = rules.find(r => !r.plane && r.rules[k]?.throttle > 0 && (Math.abs(r.rules[k].roll) > 0.01 || Math.abs(r.rules[k].pitch) > 0.01))?.rules[k];
    const any = rules.map(r => r.rules[k]).find(r => r && r.throttle > 0);
    const modes = rules.filter(r => runs(r.rules[k])).map(r => r.i);
    const yaw = hover?.yaw ?? 0;
    const spin: MotorSlot['spin'] = !hover || Math.abs(yaw) < 0.01 ? 'unknown' : (yaw > 0) !== inverted ? 'ccw' : 'cw';
    return { k, hover, any, modes, spin };
  });
  const reach = Math.max(1e-6, ...slots.filter(s => s.hover).map(s => Math.hypot(s.hover!.roll, s.hover!.pitch)));
  const forward = slots.filter(s => !s.hover && s.modes.length);
  const motors: MotorSlot[] = slots.map(s => {
    if (s.hover) return { number: s.k + 1, x: +(-s.hover.roll / reach).toFixed(3), y: +(-s.hover.pitch / reach).toFixed(3), spin: s.spin, ...(vtol ? { role: 'lift' as const, modes: s.modes } : {}) };
    const at = forward.indexOf(s), yaw = s.any?.yaw ?? 0;
    const x = forward.length === 1 ? 0 : Math.abs(yaw) > 0.01 ? -Math.sign(yaw) * 0.45 : (at - (forward.length - 1) / 2) * 0.3;
    // Forward motors: at the tail on a VTOL, where a pusher usually sits; at the nose on a plane.
    return { number: s.k + 1, x: +x.toFixed(3), y: vtol ? -0.66 : 0.85, spin: 'unknown', ...(s.modes.length ? { role: 'forward' as const } : {}), ...(vtol ? { modes: s.modes } : {}) };
  });
  const lift = motors.filter(m => m.role === 'lift'), push = motors.filter(m => m.role === 'forward');
  const tilt = vtol && lift.some(m => m.modes!.some(i => isPlane(profiles[i]?.platform)));
  if (vtol) {
    const label = tilt ? `Tilt-rotor VTOL · ${lift.length + push.length} motors` : push.length ? `VTOL · ${lift.length} lift + ${push.length} forward` : `VTOL · ${lift.length} motors`;
    return { id: `inav-vtol-${lift.length}-${push.length}${tilt ? '-tilt' : ''}`, label, motors, known: true, modes: profiles.map((p, i) => modeName(p.platform, i)) };
  }
  const platform = rules[0].plane ? 'AIRPLANE' : profiles[current]?.platform;
  if (isPlane(platform)) return { id: `inav-plane-${count}`, label: `Plane · ${count} motor${count > 1 ? 's' : ''}`, motors: motors.map(m => ({ ...m, role: 'forward' as const })), known: true };
  const ring = slots.filter(s => s.hover).map(s => s.hover!);
  const shape = ring.length === 4 && ring.every(r => Math.abs(Math.abs(r.roll) - Math.abs(r.pitch)) < 0.05) ? ' X' : ring.length === 4 && ring.every(r => Math.abs(r.roll) < 0.01 || Math.abs(r.pitch) < 0.01) ? ' +' : '';
  const name = platform === 'TRICOPTER' ? 'Tricopter' : COUNT_NAMES[count] ? `${COUNT_NAMES[count]}${shape}` : `${count} motors`;
  return { id: `inav-${platform?.toLowerCase() ?? 'mix'}-${count}${shape.trim().toLowerCase()}${inverted ? '-reversed' : ''}`, label: inverted ? `${name} · props out` : name, motors, known: true };
}
