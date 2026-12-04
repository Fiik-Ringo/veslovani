import { StrokeTracker } from './ftms.js';
import { Rower, HeartRate, SimRower, SimHeartRate, diagnostics, note } from './devices.js';
import { Workout, DEFAULT_PROGRAMS, RESISTANCE, expand, totalSec } from './workout.js';

const $ = (id) => document.getElementById(id);
const view = $('view');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const clock = (sec) => {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s % 60).padStart(2, '0')}`;
};
const duration = (sec) => (sec < 60 ? `${sec} s` : sec % 60 ? `${clock(sec)} min` : `${sec / 60} min`);
const day = (ms) => new Date(ms).toLocaleString('cs', { day: 'numeric', month: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

/* Uložená data */
const load = (key, fallback) => {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
};
const save = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    toast('Data se nepodařilo uložit, úložiště je plné.');
  }
};
let programs = load('programs', DEFAULT_PROGRAMS);
let history = load('history', []);
const settings = load('settings', { maxHr: null, sound: true });

// Trénink přerušený zavřením aplikace
const draft = load('draft', null);
if (draft) {
  history.unshift(draft);
  save('history', history);
  localStorage.removeItem('draft');
}

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000);
}

/* Zařízení */
const devices = {};
const tracker = new StrokeTracker();
let workout = null;
let lastData = 0;
let pulse = { value: 0, at: -Infinity };
const heartRate = () => (performance.now() - pulse.at < 10000 ? pulse.value : 0);

function useDevices(simulate) {
  devices.rower?.disconnect();
  devices.hr?.disconnect();
  devices.rower = simulate ? new SimRower() : new Rower();
  devices.hr = simulate ? new SimHeartRate() : new HeartRate();
  devices.rower.addEventListener('data', (e) => {
    lastData = performance.now();
    const added = tracker.push(e.detail, performance.now());
    workout?.addStrokes(added);
  });
  // Platí i pro automatické obnovení spojení během tréninku.
  devices.rower.addEventListener('state', () => {
    if (workout && devices.rower.state === 'on') {
      devices.rower.start();
      applyResistance();
    }
  });
  devices.hr.addEventListener('data', (e) => { pulse = { value: e.detail, at: performance.now() }; });
  for (const key of ['rower', 'hr']) {
    const d = devices[key];
    d.remembered = settings.devices?.[key] ?? null;
    d.addEventListener('state', () => {
      showDevices();
      if (d.state === 'on' && d.device?.name && d.remembered !== d.device.name) {
        d.remembered = d.device.name;
        settings.devices = { ...settings.devices, [key]: d.remembered };
        save('settings', settings);
      }
    });
  }
  showDevices();
}

function showDevices() {
  for (const key of ['rower', 'hr']) {
    const d = devices[key];
    $(`${key}State`).textContent = { off: 'Připojit', connecting: 'Připojuji…', on: 'Připojeno' }[d.state];
  }
}

async function toggleDevice(key) {
  const d = devices[key];
  if (d.state !== 'off') {
    if (confirm(`Odpojit ${d.name}?`)) d.disconnect();
    return;
  }
  if (!d.simulated && !navigator.bluetooth) {
    toast('Tento prohlížeč neumí Bluetooth. Otevřete aplikaci v Chromu na Androidu.');
    return;
  }
  try {
    await d.connect();
  } catch (e) {
    if (e.name === 'NotFoundError' && d.remembered) {
      toast(`${d.remembered} jste nevybrali. Další klepnutí ukáže všechna zařízení.`);
      d.remembered = null;
    } else toast(e.name === 'NotFoundError'
      ? 'Nevybrali jste žádné zařízení. Pokud byl seznam prázdný, zapněte v tabletu polohu a povolte ji Chromu.'
      : 'Připojení se nezdařilo. Klepněte na připojení znovu.');
  }
}

/* Odpor */
let levels = {}; // co si uživatel během tréninku nastavil pro lehký, střední a těžký odpor
let segmentIndex = -1;

function levelFor(res) {
  const { min, max, step } = devices.rower.range;
  return levels[res] ?? min + Math.round(((max - min) * RESISTANCE[res].part) / step) * step;
}

function applyResistance() {
  const { rower } = devices;
  if (!workout || rower.state !== 'on' || !rower.range) return;
  const segment = workout.position()?.segment;
  // Volné veslování začíná na odporu z minula.
  rower.setLevel(segment ? levelFor(segment.res) : settings.level ?? levelFor('light'));
}

function changeResistance(direction) {
  const { range, level } = devices.rower;
  if (!range || devices.rower.state !== 'on') return;
  const next = Math.max(range.min, Math.min(range.max, (level ?? levelFor('light')) + direction * range.step));
  if (next === level) return;
  devices.rower.setLevel(next);
  // Výkon závisí na skutečném odporu, takže ukáže, které stupně trenažér opravdu má.
  const now = performance.now();
  const shown = (raw) => (raw === null ? '?' : raw / range.scale);
  note(`odpor ${shown(level)} → ${shown(devices.rower.level)}, předtím ${tracker.rate(now).toFixed(1)}/min a ${tracker.watts(now)} W`);
  const segment = workout?.position()?.segment;
  if (segment) levels[segment.res] = next;
  else {
    settings.level = next;
    save('settings', settings);
  }
  if (workout) showWorkout(workout.position(), performance.now());
}

/* Zvuk a displej */
let audio;
function beep(freq, sec = 0.12) {
  if (!settings.sound || !audio) return;
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.frequency.value = freq;
  gain.gain.value = 0.3;
  osc.connect(gain).connect(audio.destination);
  osc.start();
  osc.stop(audio.currentTime + sec);
}

let wakeLock = null;
async function keepAwake() {
  try {
    wakeLock = await navigator.wakeLock?.request('screen');
  } catch { /* displej zůstane řízený systémem */ }
}
document.addEventListener('visibilitychange', () => {
  if (workout && document.visibilityState === 'visible') keepAwake();
});

/* Průběh tréninku */
let timer;
let lastSecond = 0;
let lastDraft = 0;

function startWorkout(program) {
  if (workout && !confirm('Ukončit rozdělaný trénink a začít nový?')) return;
  if (workout) finish(true);
  workout = new Workout(program);
  levels = {};
  segmentIndex = -1;
  lastDraft = 0;
  audio ??= new AudioContext();
  audio.resume();
  keepAwake();
  if (devices.rower.state === 'on') devices.rower.start();
  if (!program) applyResistance();
  clearInterval(timer);
  timer = setInterval(tick, 250);
  location.hash = 'trenink';
}

function tick() {
  const now = performance.now();
  workout.tick(now, tracker.rate(now), tracker.watts(now), heartRate());
  if (workout.state === 'done') {
    beep(1200, 0.8);
    finish();
    return;
  }
  const pos = workout.position();
  if (pos && pos.index !== segmentIndex) {
    if (segmentIndex >= 0) beep(1000, 0.5);
    segmentIndex = pos.index;
    applyResistance();
  }
  const second = pos ? Math.ceil(pos.left) : 0;
  if (second !== lastSecond && second > 0 && second <= 3 && workout.state === 'running') beep(660);
  lastSecond = second;
  if (workout.elapsed - lastDraft >= 15) {
    lastDraft = workout.elapsed;
    save('draft', result());
  }
  if ($('clock')) showWorkout(pos, now);
}

function result() {
  const r = workout.result();
  if (devices.rower.simulated) r.name += ' (simulace)';
  return r;
}

function finish(stay) {
  clearInterval(timer);
  const done = workout.strokes ? result() : null;
  workout = null;
  devices.rower.stop();
  wakeLock?.release();
  wakeLock = null;
  localStorage.removeItem('draft');
  if (done) {
    history.unshift(done);
    save('history', history);
  }
  if (!stay) location.replace(done ? `#historie/${done.id}` : '#');
}

/* Obrazovky */
const strip = (segments) => `<div class="strip" aria-hidden="true">${segments.map((s) => `<i class="${s.res}" style="flex-grow:${s.sec}"></i>`).join('')}</div>`;

function homeView() {
  return `
    ${workout ? '<p><a class="button primary wide" href="#trenink">Zpět do tréninku</a></p>' : ''}
    <p><button class="${workout ? '' : 'primary '}wide" data-a="free">Volné veslování</button></p>
    <h2>Programy</h2>
    <ul class="programs">${programs.map((p) => {
      const segments = expand(p);
      return `<li>
        <button class="start" data-a="start" data-id="${esc(p.id)}"><span><b>${esc(p.name)}</b>${duration(totalSec(segments))}</span>${strip(segments)}</button>
        <a class="button" href="#program/${esc(p.id)}" aria-label="Upravit ${esc(p.name)}">Upravit</a>
      </li>`;
    }).join('')}</ul>
    <div class="row">
      <a class="button" href="#program/novy">Nový program</a>
      <a class="button" href="#historie">Historie</a>
      <a class="button" href="#nastaveni">Nastavení</a>
    </div>`;
}

function workoutView() {
  return `<section class="train">
    <div class="now" id="now"><p id="segName"></p><div class="clock" id="clock"></div><p id="segNext"></p></div>
    ${workout.segments.length ? strip(workout.segments).replace('</div>', '<u id="marker"></u></div>') : ''}
    <div class="cadence"><b id="rate"></b><div>záběrů/min<b id="target"></b></div></div>
    <dl class="stats">
      <div><dt>Výkon</dt><dd id="watts"></dd><small>W</small></div>
      <div><dt>Tep</dt><dd id="pulse"></dd><small id="pulsePart"></small></div>
      <div><dt>Vzdálenost</dt><dd id="meters"></dd><small>m</small></div>
    </dl>
    <div class="resist" id="resist">
      <button data-a="less" aria-label="Snížit odpor">−</button>
      <div>Odpor<b id="level"></b></div>
      <button data-a="more" aria-label="Zvýšit odpor">+</button>
    </div>
    <p class="notice muted" id="notice"></p>
    <div class="row"><button data-a="pause" id="pause">Pozastavit</button><button data-a="finish">Ukončit</button></div>
  </section>`;
}

function showWorkout(pos, now) {
  const set = (id, text) => { if ($(id).textContent !== String(text)) $(id).textContent = text; };
  const { rower } = devices;
  const connected = rower.state === 'on';
  const segment = pos?.segment;
  const rate = Math.round(tracker.rate(now));
  const hr = heartRate();

  $('now').className = `now ${segment?.res ?? ''}`;
  const status = { waiting: 'Začněte veslovat', paused: 'Pozastaveno' }[workout.state];
  set('segName', status ?? (segment ? `${segment.name}: ${RESISTANCE[segment.res].label.toLowerCase()}` : workout.name));
  set('clock', clock(pos ? Math.ceil(pos.left) : workout.elapsed));
  const next = pos && workout.segments[pos.index + 1];
  set('segNext', next ? `Pak ${duration(next.sec)}, ${RESISTANCE[next.res].label.toLowerCase()}` : pos ? 'Poslední úsek' : '');
  if ($('marker')) $('marker').style.left = `${(workout.elapsed / workout.total) * 100}%`;

  set('rate', rate || '–');
  const diff = segment?.rate && rate ? rate - segment.rate : 0;
  set('target', segment?.rate ? `cíl ${segment.rate}${diff > 2 ? ', zpomalte' : diff < -2 ? ', zrychlete' : ''}` : '');
  set('watts', tracker.watts(now) || '–');
  set('pulse', hr || '–');
  set('pulsePart', hr && settings.maxHr ? `${Math.round((hr / settings.maxHr) * 100)} % maxima` : 'tepů/min');
  set('meters', workout.meters);

  const remote = connected && rower.range;
  $('resist').hidden = !remote;
  if (remote) set('level', rower.level === null ? '–' : rower.level / rower.range.scale);
  set('notice', !connected ? 'Trenažér není připojený, připojte ho nahoře.'
    : now - lastData > 5000 ? 'Trenažér neposílá data. Zkuste ho odpojit a znovu připojit.'
    : !remote ? 'Odpor se nastavuje přímo na trenažéru.' : rower.problem);
  set('pause', workout.state === 'paused' ? 'Pokračovat' : 'Pozastavit');
  $('pause').disabled = workout.state === 'waiting';
}

/* Editor programu */
let edited = null;
const DURATIONS = [15, 20, 30, 45, 60, 90, 120, 180, 240, 300, 360, 480, 600, 720, 900, 1200, 1500, 1800, 2400, 2700, 3600];
const options = (list, value) => list.map(([v, text]) => `<option value="${v}"${v === value ? ' selected' : ''}>${text}</option>`).join('');
const durations = DURATIONS.map((s) => [s, duration(s)]);
const RATES = [[0, 'Bez cíle'], ...Array.from({ length: 13 }, (_, i) => [16 + i * 2, `${16 + i * 2}/min`])];

function editorView(id) {
  const existing = programs.find((p) => p.id === id);
  if (!edited || edited.id !== id) {
    edited = structuredClone(existing ?? { id, name: '', warmup: 300, rounds: 1, cooldown: 300, steps: [{ sec: 300, res: 'medium', rate: 24 }] });
  }
  return `<h1>${existing ? 'Upravit program' : 'Nový program'}</h1>
    <label>Název<input id="name" data-f="name" maxlength="40" value="${esc(edited.name)}"></label>
    <label>Rozcvička<select data-f="warmup">${options([[0, 'Bez rozcvičky'], ...durations], edited.warmup)}</select></label>
    <h2>Úseky</h2>
    ${edited.steps.map((s, i) => `<div class="step">
      <select data-f="sec" data-i="${i}" aria-label="Délka">${options(durations, s.sec)}</select>
      <select data-f="res" data-i="${i}" aria-label="Odpor">${options(Object.entries(RESISTANCE).map(([k, r]) => [k, r.label]), s.res)}</select>
      <select data-f="rate" data-i="${i}" aria-label="Frekvence záběrů">${options(RATES, s.rate)}</select>
      <button data-a="removeStep" data-i="${i}"${edited.steps.length < 2 ? ' disabled' : ''}>Odebrat</button>
    </div>`).join('')}
    <button data-a="addStep">Přidat úsek</button>
    <label>Kolikrát úseky zopakovat<select data-f="rounds">${options(Array.from({ length: 20 }, (_, i) => [i + 1, `${i + 1}×`]), edited.rounds)}</select></label>
    <label>Zklidnění<select data-f="cooldown">${options([[0, 'Bez zklidnění'], ...durations], edited.cooldown)}</select></label>
    <h2 id="sum"></h2><div id="preview"></div>
    <div class="row"><button class="primary" data-a="saveProgram">Uložit</button>
    ${existing ? '<button data-a="deleteProgram">Smazat</button>' : ''}<a class="button" href="#">Zrušit</a></div>`;
}

function preview() {
  const segments = expand(edited);
  $('sum').textContent = `Celkem ${duration(totalSec(segments))}`;
  $('preview').innerHTML = strip(segments);
}

view.addEventListener('input', (e) => {
  const { f, i } = e.target.dataset;
  if (f) {
    const value = ['name', 'res'].includes(f) ? e.target.value : Number(e.target.value);
    (i === undefined ? edited : edited.steps[i])[f] = value;
    preview();
  }
  if (e.target.id === 'maxHr') settings.maxHr = Number(e.target.value) || null;
  if (e.target.id === 'sound') settings.sound = e.target.checked;
  if (e.target.id === 'simulate') useDevices(e.target.checked);
  if (['maxHr', 'sound'].includes(e.target.id)) save('settings', settings);
});

/* Historie */
function historyView(id) {
  const w = history.find((h) => String(h.id) === id);
  if (!w) {
    return `<h1>Historie</h1><div class="history">${history.map((h) => `<a href="#historie/${h.id}"><span><b>${esc(h.name)}</b><br><span class="muted">${day(h.id)}</span></span><span>${clock(h.sec)}</span></a>`).join('')
      || '<p>Zatím tu není žádný trénink.</p>'}</div><div class="row"><a class="button" href="#">Zpět</a></div>`;
  }
  const stat = (label, value, unit) => `<div><dt>${label}</dt><dd>${value || '–'}</dd><small>${unit}</small></div>`;
  const minutes = w.samples.filter((s) => s[0] % 60 < 5);
  return `<h1>${esc(w.name)}</h1><p class="muted">${day(w.id)}</p>
    <dl class="stats">${stat('Čas', clock(w.sec), '')}${stat('Záběry', w.strokes, '')}${stat('Vzdálenost', w.meters, 'm')}
    ${stat('Frekvence', w.rate, 'záběrů/min')}${stat('Výkon', w.watts, 'W')}${stat('Tep', w.hr, w.hrMax ? `nejvíc ${w.hrMax}` : '')}</dl>
    ${plot(w, 1, 'Frekvence', '/min')}${plot(w, 2, 'Výkon', 'W')}${plot(w, 3, 'Tep', '/min')}
    ${minutes.length > 1 ? `<details><summary>Hodnoty po minutách</summary><table><tr><th>Čas</th><th>Frekvence</th><th>Výkon</th><th>Tep</th></tr>
    ${minutes.map((s) => `<tr><td>${clock(s[0])}</td>${s.slice(1).map((v) => `<td>${v || '–'}</td>`).join('')}</tr>`).join('')}</table></details>` : ''}
    <div class="row"><a class="button primary" href="#">Hotovo</a><a class="button" href="#historie">Historie</a><button data-a="deleteWorkout" data-id="${w.id}">Smazat</button></div>`;
}

function plot(w, column, title, unit) {
  const values = w.samples.map((s) => s[column]).filter(Boolean);
  if (values.length < 2) return '';
  const low = Math.floor(Math.min(...values) / 10) * 10;
  const high = Math.ceil((Math.max(...values) + 1) / 10) * 10;
  let pen = 'M';
  const path = w.samples.map((s) => {
    if (!s[column]) { pen = 'M'; return ''; } // pauza čáru přeruší
    const point = `${pen}${((s[0] / w.sec) * 100).toFixed(2)} ${(100 - ((s[column] - low) / (high - low)) * 100).toFixed(2)}`;
    pen = 'L';
    return point;
  }).join('');
  return `<figure><figcaption><b>${title}</b><span data-read="${column}" data-unit="${unit}"></span></figcaption>
    <div class="plot" data-id="${w.id}"><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path d="${path}"/></svg>
    <span>${high}</span><span>${low}</span><u hidden></u></div>
    <div class="axis"><span>0:00</span><span>${clock(w.sec)}</span></div></figure>`;
}

// Dotyk na jednom grafu ukáže hodnoty ze stejného okamžiku ve všech.
function readPlot(e) {
  const target = e.target.closest?.('.plot');
  if (!target) return;
  const w = history.find((h) => String(h.id) === target.dataset.id);
  const box = target.getBoundingClientRect();
  const at = ((e.clientX - box.left) / box.width) * w.sec;
  const sample = w.samples.reduce((a, b) => (Math.abs(b[0] - at) < Math.abs(a[0] - at) ? b : a));
  for (const line of view.querySelectorAll('.plot u')) {
    line.hidden = false;
    line.style.left = `${(sample[0] / w.sec) * 100}%`;
  }
  for (const out of view.querySelectorAll('[data-read]')) {
    out.textContent = `${clock(sample[0])}: ${sample[out.dataset.read] || '–'} ${out.dataset.unit}`;
  }
}
view.addEventListener('pointermove', readPlot);
view.addEventListener('pointerdown', readPlot);

function settingsView() {
  return `<h1>Nastavení</h1>
    <label>Maximální tep<input id="maxHr" type="number" inputmode="numeric" min="100" max="230" value="${settings.maxHr ?? ''}"></label>
    <p class="muted">Když ho vyplníte, uvidíte při tréninku i procenta z maxima.</p>
    <label class="check"><input id="sound" type="checkbox"${settings.sound ? ' checked' : ''}>Zvukové signály</label>
    <label class="check"><input id="simulate" type="checkbox"${devices.rower.simulated ? ' checked' : ''}>Vyzkoušet bez trenažéru (simulace)</label>
    ${settings.devices ? `<h2>Zapamatovaná zařízení</h2><p>${esc(Object.values(settings.devices).join(', '))}</p><button data-a="forget">Zapomenout</button>` : ''}
    <h2>Diagnostika Bluetooth</h2>
    <pre id="log">${esc([navigator.userAgent, ...diagnostics].join('\n'))}</pre>
    <div class="row"><button data-a="copyLog">Kopírovat diagnostiku</button><a class="button" href="#">Zpět</a></div>`;
}

/* Ovládání */
const actions = {
  rower: () => toggleDevice('rower'),
  hr: () => toggleDevice('hr'),
  free: () => startWorkout(null),
  start: (d) => startWorkout(programs.find((p) => p.id === d.id)),
  less: () => changeResistance(-1),
  more: () => changeResistance(1),
  pause: () => workout.togglePause(),
  finish: () => { if (!workout.strokes || confirm('Ukončit trénink?')) finish(); },
  addStep: () => { edited.steps.push({ ...edited.steps.at(-1) }); render(); },
  removeStep: (d) => { edited.steps.splice(d.i, 1); render(); },
  saveProgram: () => {
    edited.name = edited.name.trim();
    if (!edited.name) {
      toast('Zadejte název programu.');
      $('name').focus();
      return;
    }
    const index = programs.findIndex((p) => p.id === edited.id);
    if (index < 0) programs.push({ ...edited, id: `p${Date.now()}` });
    else programs[index] = edited;
    save('programs', programs);
    location.hash = '';
  },
  deleteProgram: () => {
    if (!confirm(`Smazat program ${edited.name}?`)) return;
    programs = programs.filter((p) => p.id !== edited.id);
    save('programs', programs);
    location.hash = '';
  },
  deleteWorkout: (d) => {
    if (!confirm('Smazat tento trénink z historie?')) return;
    history = history.filter((h) => String(h.id) !== d.id);
    save('history', history);
    location.hash = 'historie';
  },
  forget: () => {
    devices.rower.forget();
    devices.hr.forget();
    delete settings.devices;
    save('settings', settings);
    render();
  },
  copyLog: async () => {
    await navigator.clipboard.writeText([navigator.userAgent, ...diagnostics].join('\n'));
    toast('Zkopírováno.');
  },
};
document.addEventListener('click', (e) => {
  const button = e.target.closest('[data-a]');
  if (button) actions[button.dataset.a](button.dataset);
});

function render() {
  const [page, id] = location.hash.slice(1).split('/');
  if (page !== 'program') edited = null;
  if (page === 'trenink' && workout) {
    view.innerHTML = workoutView();
    showWorkout(workout.position(), performance.now());
  } else if (page === 'program') {
    view.innerHTML = editorView(id);
    preview();
  } else if (page === 'historie') view.innerHTML = historyView(id);
  else if (page === 'nastaveni') view.innerHTML = settingsView();
  else view.innerHTML = homeView();
}
window.addEventListener('hashchange', () => { render(); scrollTo(0, 0); });

useDevices(new URLSearchParams(location.search).has('sim'));
render();
navigator.serviceWorker?.register('sw.js');
