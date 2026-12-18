import { fromAscii, Writer } from '../bytes';
import { MSP } from '../msp/codec';
import { BetaflightSim, type BetaflightSimOptions } from './betaflight';

/**
 * A simulated INAV flight controller, by default a 4+1 quadplane VTOL: mixer profile 1 flies as a plane on a pusher motor,
 * mixer profile 2 hovers on four lift motors, and the pusher runs at 20% during transition. It follows INAV where it differs
 * from Betaflight: MSP v2 status and mixer messages, two mixer profiles in the console, `mixer_profile` storing itself at once,
 * and `exit` always restarting. Not a flight simulator.
 */
export interface InavSimOptions extends BetaflightSimOptions {
  /** false: an ordinary INAV quad, with nothing in mixer profile 2. */
  vtol?: boolean;
  /** The mixer profile in use at the start, 1 or 2. */
  mixerProfile?: 1 | 2;
  /** A servo that has a rule but does not move, as when it is unplugged. Counted from 0. */
  stuckServo?: number;
}
interface Mixer { settings: Record<string, string>; mmix: string[]; smix: string[] }
interface Extra { mixers: Mixer[]; servos: string[]; mixerProfile: number }

const PLATFORMS = ['MULTIROTOR', 'AIRPLANE', 'HELICOPTER', 'TRICOPTER', 'ROVER', 'BOAT'];
const OFF_ON = ['OFF', 'ON'];
const MIXER_DEFS: Record<string, { options?: string[]; min?: number; max?: number; value: string }> = {
  motor_direction_inverted: { options: OFF_ON, value: 'OFF' }, platform_type: { options: PLATFORMS, value: 'MULTIROTOR' }, has_flaps: { options: OFF_ON, value: 'OFF' },
  model_preview_type: { min: -1, max: 32767, value: '-1' }, motorstop_on_low: { options: OFF_ON, value: 'OFF' }, mixer_pid_profile_linking: { options: OFF_ON, value: 'OFF' },
  mixer_automated_switch: { options: OFF_ON, value: 'OFF' }, mixer_switch_trans_timer: { min: 0, max: 200, value: '0' }, tailsitter_orientation_offset: { options: OFF_ON, value: 'OFF' },
};
const MAX_MOTORS = 12, MAX_SERVOS = 18;
const f3 = (v: number) => (Object.is(v, -0) ? 0 : v).toFixed(3);
const QUAD_X = ['1.000 -1.000 1.000 -1.000', '1.000 -1.000 -1.000 1.000', '1.000 1.000 1.000 1.000', '1.000 1.000 -1.000 -1.000'];
const BOXES = ['ARM', 'PREARM', 'ANGLE', 'HORIZON', 'NAV ALTHOLD', 'NAV RTH', 'NAV POSHOLD', 'MANUAL', 'BEEPER', 'FAILSAFE', 'MIXER PROFILE 2', 'MIXER TRANSITION'];

function mixer(values: Record<string, string>, mmix: string[] = [], smix: string[] = []): Mixer {
  return { settings: { ...Object.fromEntries(Object.entries(MIXER_DEFS).map(([k, d]) => [k, d.value])), ...values }, mmix, smix };
}
export function vtolMixers(): Mixer[] {
  return [
    mixer({ platform_type: 'AIRPLANE', model_preview_type: '26', motorstop_on_low: 'ON', mixer_pid_profile_linking: 'ON' },
      ['-1.000 0.000 0.000 0.000', '-1.000 0.000 0.000 0.000', '-1.000 0.000 0.000 0.000', '-1.000 0.000 0.000 0.000', '1.000 0.000 0.000 0.000'],
      ['0 0 100 0 -1', '1 1 100 0 -1', '2 2 100 0 -1']),
    mixer({ platform_type: 'MULTIROTOR', model_preview_type: '3', mixer_pid_profile_linking: 'ON', mixer_switch_trans_timer: '30' }, [...QUAD_X, '-1.200 0.000 0.000 0.000']),
  ];
}

export class InavSim extends BetaflightSim {
  mixers: Mixer[];
  servos: string[] = Array.from({ length: MAX_SERVOS }, () => '1000 2000 1500 100');
  /** The mixer profile in use, counted from 0. */
  mixerProfile: number;
  /** Times the console stored a mixer profile switch, for assertions. */
  profileSwitches: number[] = [];
  protected variant = 'INAV';

  constructor(options: InavSimOptions = {}) {
    super({ rebootOnExit: true, version: [8, 0, 0], ...options });
    this.mixers = options.vtol === false ? [mixer({}, [...QUAD_X]), mixer({})] : vtolMixers();
    this.mixerProfile = (options.mixerProfile ?? 1) - 1;
    this.aux = options.vtol === false ? { '0': '0 0 900 1300', '1': '1 1 1300 2100' }
      : { '0': '0 0 1700 2100', '1': '2 1 1300 2100', '2': '62 2 1300 2100', '3': '63 2 1300 1700' };
    this.saved = this.snapshot();
  }
  private get inav() { return this.options as InavSimOptions; }
  // The base constructor saves before this class's fields exist.
  protected saveExtra(): Extra | undefined { if (!this.mixers) return undefined; return { mixers: structuredClone(this.mixers), servos: [...this.servos], mixerProfile: this.mixerProfile }; }
  protected loadExtra(extra: unknown) {
    if (!extra) return;
    const e = extra as Extra;
    this.mixers = structuredClone(e.mixers); this.servos = [...e.servos]; this.mixerProfile = e.mixerProfile;
  }
  private get current() { return this.mixers[this.mixerProfile]; }
  /** INAV reads motor rules up to the first with throttle 0. */
  private active(m: Mixer) { const end = m.mmix.findIndex(r => Number(r.split(' ')[0]) === 0); return end < 0 ? m.mmix : m.mmix.slice(0, end); }
  private activeServoRules(m: Mixer) { const end = m.smix.findIndex(r => Number(r.split(' ')[2]) === 0); return end < 0 ? m.smix : m.smix.slice(0, end); }

  protected request(command: number, payload: Uint8Array) {
    const w = new Writer();
    switch (command) {
      case MSP.API_VERSION: return this.reply(command, Uint8Array.of(0, 2, 5));
      // INAV has neither of these; it answers with an error.
      case MSP.MIXER_CONFIG: case MSP.MOTOR_CONFIG: return this.fail(command);
      // INAV's STATUS_EX is shorter than Betaflight's and ends with the calibration flags.
      case MSP.STATUS_EX: return this.reply(command, w.u16(1000).u16(0).u16(1 | 2 | 8).u32(this.armed ? 1 : 0).u8(0).u16(14).u16(this.armingFlags() & 0xffff).u8(0).done());
      case MSP.INAV_STATUS: {
        const boxes = new Uint8Array(8), on = (name: string) => { const i = BOXES.indexOf(name); boxes[i >> 3] |= 1 << (i & 7); };
        if (this.armed) on('ARM');
        on('ANGLE');
        if (this.mixerProfile === 1) on('MIXER PROFILE 2');
        return this.reply(command, w.u16(1000).u16(0).u16(1 | 2 | 8).u16(14).u8(0).u32(this.armingFlags() >>> 0).bytes(boxes).u8(this.mixerProfile).done());
      }
      case MSP.INAV_MIXER: {
        const s = this.current.settings;
        return this.reply(command, w.u8(s.motor_direction_inverted === 'ON' ? 1 : 0).u8(0).u8(s.motorstop_on_low === 'ON' ? 1 : 0).u8(PLATFORMS.indexOf(s.platform_type)).u8(s.has_flaps === 'ON' ? 1 : 0).u16(0).u8(MAX_MOTORS).u8(MAX_SERVOS).done());
      }
      case MSP.COMMON_MOTOR_MIXER: {
        for (const m of [this.current, this.mixers[1 - this.mixerProfile]]) for (let i = 0; i < MAX_MOTORS; i++) {
          const rule = (m.mmix[i] ?? '0 0 0 0').split(' ').map(Number);
          for (const v of rule) w.u16(Math.round(Math.max(0, Math.min(4, v + 2)) * 1000));
        }
        return this.reply(command, w.done());
      }
      case MSP.INAV_SERVO_MIXER: {
        for (const m of [this.current, this.mixers[1 - this.mixerProfile]]) for (let i = 0; i < 2 * MAX_SERVOS; i++) {
          const [servo, input, rate, speed, condition] = (m.smix[i] ?? '0 0 0 0 -1').split(' ').map(Number);
          w.u8(servo).u8(input).i16(rate).u8(speed).u8(condition & 0xff);
        }
        return this.reply(command, w.done());
      }
      case MSP.BOXNAMES: return this.reply(command, fromAscii(`${BOXES.join(';')};`));
      case MSP.SERVO: {
        // Servos with a rule sweep, as if someone were moving the sticks.
        const driven = new Set(this.activeServoRules(this.current).map(r => Number(r.split(' ')[0])));
        const t = this.tick++ / 3;
        for (let i = 0; i < MAX_SERVOS; i++) w.u16(driven.has(i) && i !== this.inav.stuckServo ? Math.round(1500 + 350 * Math.sin(t + i)) : 1500);
        return this.reply(command, w.done());
      }
      default: return super.request(command, payload);
    }
  }
  private armingFlags() { return (this.armed ? 1 << 2 : 0) | (this.signalLost ? 1 << 18 : 0) | (this.cli ? 1 << 20 : 0); }

  protected dump(diff: boolean): string {
    const base = super.dump(diff).split('\n');
    // Keep Betaflight's master section, then INAV's profile sections in INAV's order.
    const master = base.slice(0, base.indexOf('profile 0')).filter(l => !/^board_name|^manufacturer_id/.test(l));
    const scoped = (scope: string) => Object.entries(this.settings).filter(([, d]) => d.scope === scope).map(([name, d]) => `set ${name} = ${d.value}`);
    const lines = [...master.map(l => l.replace(/^# Betaflight.*$/, '# INAV/MATEKF405 8.0.0 Jan  1 2025 / 00:00:00 (abcdef0)')), '# servo', ...this.servos.map((v, i) => `servo ${i} ${v}`)];
    for (let p = 1; p <= 3; p++) lines.push('', '# control_profile', `control_profile ${p}`, '', ...scoped('profile'), ...scoped('rateprofile'));
    this.mixers.forEach((m, i) => lines.push('', '# mixer_profile', `mixer_profile ${i + 1}`, '', ...Object.entries(m.settings).map(([k, v]) => `set ${k} = ${v}`),
      '', '# Mixer: motor mixer', '', 'mmix reset', '', ...this.active(m).map((r, n) => `mmix ${n} ${r}`), '', '# Mixer: servo mixer', 'smix reset', '', ...this.activeServoRules(m).map((r, n) => `smix ${n} ${r}`)));
    for (let p = 1; p <= 3; p++) lines.push('', '# battery_profile', `battery_profile ${p}`, '', 'set bat_cells = 0');
    lines.push('', '# restore original profile selection', 'control_profile 1', `mixer_profile ${this.mixerProfile + 1}`, 'battery_profile 1', '', '# save configuration', 'save', '');
    return lines.join('\n');
  }
  protected describe(name: string): string {
    const d = MIXER_DEFS[name];
    if (!d) return super.describe(name).replace(/^(profile|rateprofile) 0\n/, '');
    const allowed = d.options ? `Allowed values: ${d.options.join(', ')}` : `Allowed range: ${d.min} - ${d.max}`;
    return `${name} = ${this.current.settings[name]}\n${allowed}\nDefault value: ${d.value}\n`;
  }
  protected execute(command: string): string | null {
    let m: RegExpMatchArray | null;
    const mix = this.current;
    if (command === 'mixer_profile') return `mixer_profile ${this.mixerProfile + 1}`;
    if ((m = command.match(/^mixer_profile (\d+)$/))) {
      const i = Number(m[1]) - 1;
      if (i < 0 || i > 1) return '';
      // INAV stores the switch at once, with everything else changed so far.
      this.mixerProfile = i; this.profileSwitches.push(i + 1); this.saved = this.snapshot();
      return `mixer_profile ${i + 1}`;
    }
    if (/^(control|battery)_profile \d$/.test(command)) return command;
    if (command === 'mmix') return this.active(mix).map((r, n) => `mmix ${n} ${r}`).join('\n');
    if (command === 'mmix reset') { mix.mmix = []; return ''; }
    if ((m = command.match(/^mmix (\d+) (.+)$/))) {
      const n = Number(m[1]), v = m[2].trim().split(/\s+/).map(Number);
      if (n >= MAX_MOTORS) return `index not between 0 and ${MAX_MOTORS - 1}`;
      if (v.length !== 4 || v.some(x => !Number.isFinite(x))) return 'Parse error';
      while (mix.mmix.length < n) mix.mmix.push('0.000 0.000 0.000 0.000');
      mix.mmix[n] = v.map(f3).join(' ');
      return this.execute('mmix');
    }
    if (command === 'smix') return this.activeServoRules(mix).map((r, n) => `smix ${n} ${r}`).join('\n');
    if (command === 'smix reset') { mix.smix = []; return ''; }
    if ((m = command.match(/^smix (.+)$/))) {
      const v = m[1].trim().split(/\s+/).map(Number);
      if (v.length === 5) v.push(-1);
      const [n, servo, input, rate, speed, condition] = v;
      if (v.length !== 6 || !v.every(Number.isInteger) || n < 0 || n >= 2 * MAX_SERVOS || servo < 0 || servo >= MAX_SERVOS || input < 0 || input > 60 || rate < -1000 || rate > 1000 || speed < 0 || speed > 255 || condition < -1 || condition > 63) return 'Parse error';
      while (mix.smix.length < n) mix.smix.push('0 0 0 0 -1');
      mix.smix[n] = [servo, input, rate, speed, condition].join(' ');
      return this.execute('smix');
    }
    if (command === 'servo') return this.servos.map((v, i) => `servo ${i} ${v}`).join('\n');
    if ((m = command.match(/^servo (\d+) (.+)$/))) {
      const n = Number(m[1]), v = m[2].trim().split(/\s+/).map(Number);
      if (n >= MAX_SERVOS || v.length !== 4 || !v.every(Number.isInteger) || v.slice(0, 3).some(x => x < 500 || x > 2500) || v[3] < -125 || v[3] > 125) return 'Parse error';
      this.servos[n] = v.join(' ');
      return '';
    }
    if ((m = command.match(/^set (\w+) = (.*)$/)) && MIXER_DEFS[m[1]]) {
      const d = MIXER_DEFS[m[1]], value = m[2].trim();
      if (d.options) { const hit = d.options.find(o => o.toLowerCase() === value.toLowerCase()); if (!hit) return `###ERROR IN set: INVALID VALUE###\nAllowed values: ${d.options.join(', ')}`; mix.settings[m[1]] = hit; }
      else { const n = Number(value); if (!Number.isInteger(n) || n < d.min! || n > d.max!) return `###ERROR IN set: INVALID VALUE RANGE###\nAllowed range: ${d.min} - ${d.max}`; mix.settings[m[1]] = String(n); }
      return `${m[1]} set to ${mix.settings[m[1]]}`;
    }
    if ((m = command.match(/^get ?(\w*)$/))) {
      const own = Object.keys(MIXER_DEFS).filter(name => name.includes(m![1]));
      const rest = Object.keys(this.settings).filter(name => name.includes(m![1]));
      return own.length || rest.length ? [...rest, ...own].map(name => this.describe(name)).join('\n') : `Invalid name`;
    }
    if (command === 'vtxtable') return `Unknown command, try 'help'`;
    return super.execute(command);
  }
}
