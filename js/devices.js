// Připojení k trenažéru a k měřiči tepu přes Web Bluetooth.
import { parseRowerData, parseHeartRate, parseResistanceRange } from './ftms.js';

const FTMS = 0x1826;
const HEART_RATE = 0x180d;
const hex = (view) => [...new Uint8Array(view.buffer, view.byteOffset, view.byteLength)]
  .map((b) => b.toString(16).padStart(2, '0')).join(' ');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Diagnostika, kterou jde zkopírovat z nastavení.
export const diagnostics = [];
export function note(text) {
  diagnostics.push(`${new Date().toLocaleTimeString('cs')} ${text}`);
  if (diagnostics.length > 200) diagnostics.shift();
}

class Device extends EventTarget {
  state = 'off'; // off | connecting | on
  device = null;
  name = '';
  remembered = null; // název zařízení z minula
  onDrop = () => this.dropped();

  setState(state) {
    this.state = state;
    this.dispatchEvent(new Event('state'));
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  // Nabídne jen zapamatované zařízení, jinak všechna v okolí.
  async choose() {
    note(`hledám ${this.remembered ?? 'všechna zařízení'} (Bluetooth ${await navigator.bluetooth.getAvailability() ? 'zapnutý' : 'nedostupný'})`);
    const which = this.remembered ? { filters: [{ namePrefix: this.remembered }] } : { acceptAllDevices: true };
    try {
      const device = await navigator.bluetooth.requestDevice({ ...which, optionalServices: [this.service] });
      device.addEventListener('gattserverdisconnected', this.onDrop);
      return device;
    } catch (e) {
      note(`výběr zařízení: ${e}`);
      throw e;
    }
  }

  // Do zavření aplikace se k už vybranému zařízení připojuje bez výběru.
  async connect() {
    this.device ??= await this.choose();
    this.name = this.device.name || 'Bez názvu';
    this.wanted = true;
    this.setState('connecting');
    try {
      await this.open();
    } catch (e) {
      note(`${this.name}: ${e}`);
      const cancelled = !this.wanted;
      this.disconnect();
      this.device = null;
      if (!cancelled) throw e;
    }
  }

  forget() {
    this.disconnect();
    this.device = null;
    this.remembered = null;
  }

  async open() {
    const server = await this.device.gatt.connect();
    await this.setup(server);
    this.setState('on');
    note(`${this.name}: připojeno`);
  }

  async dropped() {
    if (!this.wanted || this.retrying) return;
    this.retrying = true;
    note(`${this.name}: spojení ztraceno`);
    this.setState('connecting');
    for (let i = 0; i < 20 && this.wanted; i++) {
      await sleep(Math.min(1000 * (i + 1), 5000));
      if (!this.wanted) break;
      try {
        await this.open();
        break;
      } catch (e) {
        note(`${this.name}: ${e}`);
      }
    }
    this.retrying = false;
    if (this.state !== 'on') this.disconnect();
  }

  disconnect() {
    this.wanted = false;
    this.device?.gatt.disconnect();
    this.setState('off');
  }
}

async function subscribe(service, uuid, handler) {
  const ch = await service.getCharacteristic(uuid);
  // Po opětovném připojení vzniká nová charakteristika, posluchače se nezdvojí.
  ch.addEventListener('characteristicvaluechanged', (e) => handler(e.target.value));
  await ch.startNotifications();
  return ch;
}

export class Rower extends Device {
  service = FTMS;
  range = null; // rozsah odporu, null = trenažér ho neumí měnit na dálku
  level = null; // poslední známý odpor v jednotkách trenažéru
  problem = '';

  async setup(server) {
    const service = await server.getPrimaryService(FTMS);
    this.control = null;
    this.hasControl = false;
    try {
      const raw = await (await service.getCharacteristic(0x2ad6)).readValue();
      note(`rozsah odporu: ${hex(raw)}`);
      this.range = parseResistanceRange(raw);
      this.control = await subscribe(service, 0x2ad9, (v) => {
        note(`odpověď na příkaz: ${hex(v)}`);
        this.reply?.(v);
      });
    } catch (e) {
      note(`ovládání odporu: ${e}`);
      this.range = null;
    }
    try {
      await subscribe(service, 0x2ada, (v) => {
        note(`stav trenažéru: ${hex(v)}`);
        // 0x07 = odpor změněn, třeba tlačítky na trenažéru
        if (v.getUint8(0) === 0x07 && v.byteLength > 1 && !this.busy) {
          this.level = v.byteLength > 2 ? v.getInt16(1, true) : v.getUint8(1);
          this.emit('level');
        }
      });
    } catch (e) {
      note(`stav trenažéru: ${e}`);
    }
    // Ukázka přijatých dat do diagnostiky: nejvýš 20 záznamů, jeden za 5 s.
    let noted = 0;
    let notedAt = 0;
    this.data = await subscribe(service, 0x2ad1, (v) => {
      if (noted < 20 && Date.now() - notedAt >= 5000) {
        noted++;
        notedAt = Date.now();
        note(`data: ${hex(v)}`);
      }
      this.emit('data', parseRowerData(v));
    });
  }

  // Příkazy jdou po jednom, trenažér ani prohlížeč je souběžně neumí.
  command(bytes) {
    const result = (this.queue ?? Promise.resolve()).then(() => this.send(bytes));
    this.queue = result.catch(() => {});
    return result;
  }

  async takeControl() {
    if (!this.hasControl) this.hasControl = (await this.command([0x00])) === 1;
  }

  // Zahájí trénink na trenažéru, jinak nemusí posílat naměřené hodnoty.
  async start() {
    if (!this.control) return;
    try {
      await this.takeControl();
      await this.command([0x07]);
    } catch (e) {
      note(`start: ${e}`);
    }
  }

  // Ukončí trénink a vrátí řízení trenažéru, aby se mu znovu rozsvítil displej.
  async stop() {
    if (!this.control || !this.hasControl) return;
    this.hasControl = false;
    try {
      await Promise.all([this.command([0x08, 0x01]), this.command([0x01])]);
    } catch (e) {
      note(`stop: ${e}`);
    }
  }

  // Pošle příkaz a vrátí kód výsledku (1 = úspěch).
  async send(bytes) {
    note(`příkaz: ${bytes.map((b) => b.toString(16).padStart(2, '0')).join(' ')}`);
    const answer = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(0), 3000);
      this.reply = (v) => {
        if (v.byteLength < 3 || v.getUint8(0) !== 0x80 || v.getUint8(1) !== bytes[0]) return;
        clearTimeout(timer);
        resolve(v.getUint8(2));
      };
    });
    await this.control.writeValueWithResponse(new Uint8Array(bytes));
    return answer;
  }

  async sendLevel(raw) {
    await this.takeControl();
    const wide = [0x04, raw & 255, (raw >> 8) & 255];
    if (raw > 255) return this.command(wide);
    const result = await this.command([0x04, raw]);
    return result === 3 ? this.command(wide) : result; // 3 = neplatný parametr
  }

  // Při rychlém klepání se odešle jen poslední hodnota.
  async setLevel(raw) {
    if (!this.range) return;
    const { min, max } = this.range;
    this.level = Math.max(min, Math.min(max, raw));
    this.emit('level');
    if (this.busy) return;
    this.busy = true;
    let sent = null;
    try {
      while (sent !== this.level) {
        sent = this.level;
        const result = await this.sendLevel(sent);
        this.problem = result === 1 ? '' : 'Trenažér změnu nepotvrdil, nastavte odpor na něm.';
      }
    } catch (e) {
      note(`změna odporu: ${e}`);
      this.problem = 'Změnu odporu se nepodařilo odeslat.';
    }
    this.busy = false;
    this.emit('level');
  }
}

export class HeartRate extends Device {
  service = HEART_RATE;

  async setup(server) {
    const service = await server.getPrimaryService(HEART_RATE);
    await subscribe(service, 0x2a37, (v) => this.emit('data', parseHeartRate(v)));
  }
}

// Náhrada trenažéru a hodinek pro zkoušení bez Bluetooth.
export class SimRower extends Device {
  simulated = true;
  name = 'Simulátor';
  range = { min: 10, max: 160, step: 10, scale: 10 };
  level = null;
  problem = '';
  strokes = 0;

  async connect() {
    this.setState('on');
    let phase = 0;
    this.timer = setInterval(() => {
      const rate = 25 + 2 * Math.sin(Date.now() / 9000);
      phase += rate / 240;
      if (phase >= 1) { phase -= 1; this.strokes++; }
      const power = Math.round(rate * rate * (0.013 + (this.level ?? 40) * 0.0003));
      this.emit('data', { rate: Math.round(rate), strokes: this.strokes, power });
    }, 250);
  }

  async start() {}

  async stop() {}

  async setLevel(raw) {
    this.level = Math.max(this.range.min, Math.min(this.range.max, raw));
    this.emit('level');
  }

  disconnect() {
    clearInterval(this.timer);
    this.setState('off');
  }
}

export class SimHeartRate extends Device {
  simulated = true;
  name = 'Simulátor';

  async connect() {
    this.setState('on');
    let hr = 85;
    this.timer = setInterval(() => {
      hr += (142 - hr) / 60 + (Math.random() - 0.5) * 2;
      this.emit('data', Math.round(hr));
    }, 1000);
  }

  disconnect() {
    clearInterval(this.timer);
    this.setState('off');
  }
}
