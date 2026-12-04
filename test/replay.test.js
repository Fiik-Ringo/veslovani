// Přehrává skutečné záznamy z R700 Air.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseRowerData, parseResistanceRange, StrokeTracker } from '../js/ftms.js';
import { Workout, DEFAULT_PROGRAMS, expand, totalSec } from '../js/workout.js';

const view = (hex) => new DataView(Uint8Array.from(Buffer.from(hex, 'hex')).buffer);
function replay(file) {
  const tracker = new StrokeTracker();
  const rows = JSON.parse(readFileSync(new URL(`fixtures/${file}`, import.meta.url)));
  let strokes = 0;
  return rows.map(([t, hex]) => {
    strokes += tracker.push(parseRowerData(view(hex)), t);
    return { t, strokes, rate: tracker.rate(t), watts: tracker.watts(t) };
  });
}

test('záznam se změnou odporu', () => {
  const out = replay('odpor.json');
  assert.equal(out.at(-1).strokes, 109 - 73);
  assert.ok(Math.max(...out.map((o) => o.rate)) < 50, 'skok na 89/min se nesmí projevit');
  assert.ok(Math.max(...out.map((o) => o.watts)) < 60, 'ani výkon 153 W');
  const at = (s) => out.find((o) => o.t >= s * 1000);
  assert.ok(Math.abs(at(15).rate - 26) < 2);
  assert.ok(at(50).watts >= 39, 'těžký odpor');
  assert.ok(Math.abs(at(78).rate - 40) < 2);
});

test('záznam s nulami v klidu', () => {
  const out = replay('klid.json');
  const idle = out.filter((o) => o.t < 110000);
  assert.ok(idle.length > 300);
  assert.equal(idle.at(-1).strokes, 0, 'střídání 0 a 8 nejsou záběry');
  assert.equal(out.at(-1).strokes, 60 - 8);
  assert.equal(out.at(-1).rate, 0);
});

test('vynulování počítadla', () => {
  const t = new StrokeTracker();
  const counts = [40, 41, 0, 0, 1, 2].map((strokes, i) => t.push({ strokes }, i * 2000));
  assert.deepEqual(counts, [0, 1, 0, 0, 1, 1]);
});

test('rozsah odporu', () => {
  assert.deepEqual(parseResistanceRange(view('0a00a0000a00')), { min: 10, max: 160, step: 10, scale: 10 });
  assert.deepEqual(parseResistanceRange(view('010010000100')), { min: 1, max: 16, step: 1, scale: 1 });
  assert.equal(parseResistanceRange(view('000000000000')), null);
});

test('průběh programu', () => {
  const program = DEFAULT_PROGRAMS.find((p) => p.id === 'intervals');
  assert.equal(totalSec(expand(program)), 26 * 60);
  const w = new Workout(program);
  w.tick(0, 0, 0, 0);
  w.tick(60000, 0, 0, 0);
  assert.equal(w.elapsed, 0, 'čas běží až od prvního záběru');
  w.addStrokes(1);
  w.tick(60000 + 301000, 24, 20, 130);
  assert.equal(w.position().index, 1);
  assert.equal(w.position().left, 59);
  w.togglePause();
  w.tick(500000, 24, 20, 130);
  assert.equal(w.elapsed, 301);
  w.togglePause();
  w.tick(500000 + 2000000, 24, 20, 130);
  assert.equal(w.state, 'done');
  assert.equal(w.result().sec, 1560);
  assert.equal(w.result().hr, 130);
});
