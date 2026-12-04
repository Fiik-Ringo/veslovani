// Programy a průběh tréninku. Nezávisí na prohlížeči.
import { METERS_PER_STROKE } from './ftms.js';

export const RESISTANCE = {
  light: { label: 'Lehký odpor', part: 0.2 },
  medium: { label: 'Střední odpor', part: 0.5 },
  heavy: { label: 'Těžký odpor', part: 0.8 },
};
const SAMPLE_S = 5;

// Program: rozcvička, kroky opakované `rounds`krát a zklidnění (časy v sekundách).
export const DEFAULT_PROGRAMS = [
  { id: 'start', name: 'Krátký trénink', warmup: 180, rounds: 1, cooldown: 120,
    steps: [{ sec: 600, res: 'medium', rate: 24 }] },
  { id: 'endurance', name: 'Vytrvalost', warmup: 300, rounds: 1, cooldown: 300,
    steps: [{ sec: 1200, res: 'medium', rate: 24 }] },
  { id: 'intervals', name: 'Intervaly 8 × 1 min', warmup: 300, rounds: 8, cooldown: 300,
    steps: [{ sec: 60, res: 'heavy', rate: 28 }, { sec: 60, res: 'light', rate: 0 }] },
  { id: 'pyramid', name: 'Pyramida', warmup: 300, rounds: 1, cooldown: 300,
    steps: [60, 120, 180, 120, 60].flatMap((sec, i) => [
      ...(i ? [{ sec: 60, res: 'light', rate: 0 }] : []),
      { sec, res: 'heavy', rate: 26 },
    ]) },
  { id: 'cadence', name: 'Změny frekvence', warmup: 180, rounds: 3, cooldown: 180,
    steps: [22, 26, 30].map((rate) => ({ sec: 120, res: 'light', rate })) },
];

export function expand(program) {
  const out = [];
  if (program.warmup) out.push({ name: 'Rozcvička', sec: program.warmup, res: 'light', rate: 0 });
  for (let r = 1; r <= program.rounds; r++) {
    for (const step of program.steps) {
      out.push({ ...step, name: program.rounds > 1 ? `Kolo ${r} z ${program.rounds}` : 'Trénink' });
    }
  }
  if (program.cooldown) out.push({ name: 'Zklidnění', sec: program.cooldown, res: 'light', rate: 0 });
  return out;
}

export const totalSec = (segments) => segments.reduce((sum, s) => sum + s.sec, 0);

const average = (values) => {
  const used = values.filter((v) => v > 0);
  return used.length ? Math.round(used.reduce((a, b) => a + b, 0) / used.length) : 0;
};

export class Workout {
  state = 'waiting'; // waiting | running | paused | done
  elapsed = 0; // s
  strokes = 0;
  samples = []; // [s, frekvence, W, tep]

  constructor(program) {
    this.name = program ? program.name : 'Volné veslování';
    this.segments = program ? expand(program) : [];
    this.total = totalSec(this.segments);
    this.startedAt = Date.now();
  }

  addStrokes(count) {
    if (this.state === 'waiting' && count) {
      this.state = 'running';
      this.startedAt = Date.now();
    }
    if (this.state === 'running') this.strokes += count;
  }

  togglePause() {
    if (this.state === 'running') this.state = 'paused';
    else if (this.state === 'paused') this.state = 'running';
  }

  // Volá se několikrát za sekundu; počítá se skutečný čas, ne počet volání.
  tick(now, rate, watts, hr) {
    const delta = this.lastTick === undefined ? 0 : (now - this.lastTick) / 1000;
    this.lastTick = now;
    if (this.state !== 'running') return;
    this.elapsed += delta;
    if (this.total && this.elapsed >= this.total) {
      this.elapsed = this.total;
      this.state = 'done';
    }
    if (this.elapsed >= (this.samples.at(-1)?.[0] ?? 0) + SAMPLE_S) {
      this.samples.push([Math.round(this.elapsed), Math.round(rate), watts, hr]);
    }
  }

  // Aktuální úsek a kolik sekund z něj zbývá.
  position() {
    let end = 0;
    for (let i = 0; i < this.segments.length; i++) {
      end += this.segments[i].sec;
      if (this.elapsed < end || i === this.segments.length - 1) {
        return { index: i, segment: this.segments[i], left: Math.max(0, end - this.elapsed) };
      }
    }
    return null;
  }

  get meters() {
    return this.strokes * METERS_PER_STROKE;
  }

  result() {
    const column = (i) => this.samples.map((s) => s[i]);
    return {
      id: this.startedAt,
      name: this.name,
      sec: Math.round(this.elapsed),
      strokes: this.strokes,
      meters: this.meters,
      rate: average(column(1)),
      watts: average(column(2)),
      hr: average(column(3)),
      hrMax: Math.max(0, ...column(3)),
      samples: this.samples,
    };
  }
}
