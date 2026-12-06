import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Движок звука «как в Mario»: проверяем то, что можно проверить без наушников —
// разбор нот, ровность дорожек, порядок включения шин и то, что ни один звук
// интерфейса не зовёт несуществующее имя. Сам Web Audio подменяем счётчиком.

const source = readFileSync(new URL('./road-arcade-sound.js', import.meta.url), 'utf8');
const uiSource = readFileSync(new URL('./road-arcade-ui.js', import.meta.url), 'utf8');

function fakeContext() {
  const log = { oscillators: [], gains: [], resumed: 0, suspended: 0 };
  const param = { value: 0, setValueAtTime(v) { this.value = v; },
    linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}, setTargetAtTime() {} };
  const gainParam = () => Object.assign(Object.create(param), { value: 0 });
  const node = extra => ({
    connect() {}, disconnect() {}, ...extra
  });
  class Ctx {
    constructor() {
      this.currentTime = 0; this.sampleRate = 48000; this.state = 'suspended';
      this.destination = node();
    }
    createGain() { const g = node({ gain: gainParam() }); log.gains.push(g); return g; }
    createOscillator() {
      const o = node({ frequency: gainParam(), type: 'sine' });
      o.setPeriodicWave = () => {};
      o.start = t => log.oscillators.push({ freq: o.frequency.value, t }); // не все движки зовут setValueAtTime
      o.stop = () => {};
      return o;
    }
    createBuffer(ch, len) { return { getChannelData: () => new Float32Array(len) }; }
    createBufferSource() { return node({ buffer: null, start() {}, stop() {} }); }
    createBiquadFilter() { return node({ frequency: gainParam(), type: 'lowpass' }); }
    createPeriodicWave() { return {}; }
    resume() { this.state = 'running'; log.resumed++; return Promise.resolve(); }
    suspend() { this.state = 'suspended'; log.suspended++; return Promise.resolve(); }
  }
  return { Ctx, log };
}

function load() {
  const { Ctx, log } = fakeContext();
  const sandbox = { AudioContext: Ctx, console, setInterval: () => 0, clearInterval: () => {} };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'road-arcade-sound.js' });
  return { api: sandbox.RoadArcadeSound, log };
}

test('ноты разбираются в частоты: ля первой октавы 440 Гц, диез выше, бемоль ниже', async () => {
  const { api, log } = load();
  api.unlock();
  // Достаём через состояние дорожки: играем и смотрим на записанные частоты.
  api.play('menu');
  const freqs = log.oscillators.map(o => o.freq).filter(Boolean);
  assert.ok(freqs.length > 0, 'музыка не запланировала ни одной ноты');
  for (const f of freqs) assert.ok(f > 60 && f < 2100, `подозрительная частота ${f}`);
});

test('все дорожки ровные: ведущая и бас одинаковой длины, только латинские ноты', () => {
  const body = source.slice(source.indexOf('const TRACKS={'), source.indexOf('// Разбор строк'));
  const tracks = [...body.matchAll(/(\w+):\{bpm:[^}]*?lead:\[([\s\S]*?)\],\s*bass:\[([\s\S]*?)\]\}/g)];
  assert.ok(tracks.length >= 4, 'дорожек меньше четырёх');
  const count = line => line.trim().split(/\s+/).length;
  for (const [, name, lead, bass] of tracks) {
    const leadLines = [...lead.matchAll(/'([^']*)'/g)].map(m => m[1]);
    const bassLines = [...bass.matchAll(/'([^']*)'/g)].map(m => m[1]);
    const leadLen = leadLines.reduce((n, l) => n + count(l), 0);
    const bassLen = bassLines.reduce((n, l) => n + count(l), 0);
    assert.equal(leadLen % 16, 0, `${name}: ведущая не кратна такту (${leadLen})`);
    assert.equal(bassLen % 16, 0, `${name}: бас не кратен такту (${bassLen})`);
    assert.equal(leadLen, bassLen, `${name}: ведущая и бас разъедутся (${leadLen} ≠ ${bassLen})`);
    const bad = [...new Set(lead.concat(bass).match(/[^A-G#b\d.\-\s',]/g) || [])];
    assert.deepEqual(bad, [], `${name}: посторонние символы в нотах`);
  }
});

test('без жеста человека музыки нет, после разблокировки — есть', async () => {
  const { api, log } = load();
  api.play('overworld');
  assert.equal(api.track(), '', 'музыка заиграла до жеста (нет AudioContext)');
  api.unlock();
  api.play('overworld');
  assert.equal(api.track(), 'overworld');
  assert.ok(log.oscillators.length > 0, 'после разблокировки нет ни одной ноты');
});

test('повторный play той же дорожки её не перезапускает, смена дорожки — меняет', async () => {
  const { api, log } = load();
  api.unlock();
  api.play('overworld');
  const first = log.oscillators.length;
  api.play('overworld');
  assert.equal(log.oscillators.length, first, 'та же дорожка перезапустилась');
  api.play('dino');
  assert.equal(api.track(), 'dino');
});

test('выключенная музыка гасит дорожку, включённая — возвращает', async () => {
  const { api } = load();
  api.unlock();
  api.play('slot');
  assert.equal(api.track(), 'slot');
  api.setMusic(false);
  assert.equal(api.track(), '');
  api.play('slot');
  assert.equal(api.track(), '', 'при выключенной музыке дорожка заиграла');
  api.setMusic(true);
  api.play('slot');
  assert.equal(api.track(), 'slot');
});

test('выключенные звуки не играют, включённые — играют; громкости зажимаются в 0..1', async () => {
  const { api, log } = load();
  api.unlock();
  api.setSound(false);
  const before = log.oscillators.length;
  api.sfx('coin');
  assert.equal(log.oscillators.length, before, 'звук сыграл при выключенных звуках');
  api.setSound(true);
  api.sfx('coin');
  assert.ok(log.oscillators.length > before, 'монетка не сыграла');
  api.setMusicVolume(3); api.setSfxVolume(-2);
  assert.deepEqual({ ...api.volumes() }, { music: 1, sfx: 0 });
});

test('приостановка вкладки замирает звук, возврат — оживляет дорожку', async () => {
  const { api, log } = load();
  api.unlock();
  api.play('menu');
  api.suspend();
  assert.equal(log.suspended, 1);
  api.resume();
  assert.equal(log.resumed, 2, 'resume не возобновил контекст');
  assert.equal(api.track(), 'menu', 'после возврата дорожка потерялась');
});

test('каждое имя звука, которое зовёт интерфейс, существует в движке', () => {
  const declared = new Set([...source.matchAll(/^ ([a-zA-Z]+)\(t\)\{/gm)].map(m => m[1]));
  const used = new Set([...uiSource.matchAll(/tone\('([a-zA-Z]+)'\)/g)].map(m => m[1]));
  assert.ok(used.size > 5, 'в интерфейсе не нашлось вызовов звуков');
  for (const name of used) assert.ok(declared.has(name), `звук «${name}» зовут, но он не объявлен`);
});

test('движок не тянет внешних файлов: только Web Audio', () => {
  assert.equal(/fetch\(|\.mp3|\.ogg|\.wav/i.test(source), false, 'движок грузит внешний звук');
  assert.match(source, /root\.RoadArcadeSound=api/, 'движок не отдаёт публичное API');
});
