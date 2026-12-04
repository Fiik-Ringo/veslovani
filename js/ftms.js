// Čtení dat z trenažéru (FTMS Rower Data, 0x2AD1) a jejich čištění.
// Nezávisí na prohlížeči, testuje se v Node na záznamech ze skutečného R700 Air.

export const METERS_PER_STROKE = 8; // R700 Air přičítá vždy přesně 8 m na záběr
const IDLE_MS = 6000;

export function parseRowerData(view) {
  const flags = view.getUint16(0, true);
  const data = {};
  let i = 2;
  if (!(flags & 0x01)) {
    data.rate = view.getUint8(i) / 2;
    data.strokes = view.getUint16(i + 1, true);
    i += 3;
  }
  if (flags & 0x02) i += 1; // průměrná frekvence
  if (flags & 0x04) i += 3; // vzdálenost
  if (flags & 0x08) i += 2; // tempo
  if (flags & 0x10) i += 2; // průměrné tempo
  if (flags & 0x20) data.power = view.getInt16(i, true);
  return data;
}

export function parseHeartRate(view) {
  return view.getUint8(0) & 1 ? view.getUint16(1, true) : view.getUint8(1);
}

// Rozsah odporu (0x2AD6). Hodnoty necháváme v jednotkách trenažéru,
// `scale` slouží jen k zobrazení čísla stupně.
export function parseResistanceRange(view) {
  const min = view.getInt16(0, true);
  const max = view.getInt16(2, true);
  const step = view.getUint16(4, true) || 10;
  if (max <= min) return null;
  return { min, max, step, scale: step % 10 === 0 ? 10 : 1 };
}

export class StrokeTracker {
  last = null;
  lastAt = 0;
  times = [];
  power = 0;

  // Vrátí počet nových záběrů.
  push(data, now) {
    if (data.strokes === undefined) return 0;
    // V klidu trenažér střídá skutečný záznam se záznamem plným nul.
    if (data.strokes === 0 && this.last > 0) return 0;

    let added = 0;
    if (this.last !== null) {
      // Menší číslo než minule znamená, že se počítadlo vynulovalo.
      const diff = data.strokes < this.last ? data.strokes : data.strokes - this.last;
      // Skok větší, než se dalo odveslovat, je jen starý stav počítadla.
      if (diff <= 2 + (now - this.lastAt) / 1000) added = diff;
    }
    this.last = data.strokes;
    this.lastAt = now;

    if (added) {
      const prev = this.times.at(-1);
      if (prev === undefined || now - prev > IDLE_MS || added > 2) this.times = [now];
      else {
        if (added === 2) this.times.push((prev + now) / 2);
        this.times.push(now);
        this.times = this.times.slice(-5);
      }
    }

    if (data.power !== undefined) {
      // Trenažér občas na chvíli ohlásí nesmyslnou frekvenci a s ní i výkon.
      const rate = this.rate(now);
      if (!rate || !data.power || Math.abs(data.rate - rate) <= rate * 0.35) this.power = data.power;
    }
    return added;
  }

  // Záběry za minutu z časů posledních záběrů.
  rate(now) {
    const t = this.times;
    if (t.length < 2 || now - t.at(-1) > IDLE_MS) return 0;
    const interval = (t.at(-1) - t[0]) / (t.length - 1);
    const since = now - t.at(-1);
    return 60000 / (since > interval * 1.5 ? since : interval);
  }

  watts(now) {
    return this.rate(now) ? this.power : 0;
  }
}
