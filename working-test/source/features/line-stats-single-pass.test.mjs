// Аудит 106, пункт 15: статистика «Линии» одним обходом рейсов.
//
// Требование плана: `core/18-line-ui.js`, `features/anim-speeds.js` — собрать
// статистику одним обходом рейсов, сравнить с исходными итогами каждой машины
// и смены.
//
// Живой отрисовщик — `features/anim-speeds.js` (`window.renderLine`), поэтому
// проверяется его срез между маркерами `// ===== renderLine =====` и
// `// ===== UI в настройках =====` — тот же срез, что исполняет
// `truck-phone-line.test.mjs`. Мёртвый `renderLine` в `core/18-line-ui.js`
// не переписывается (п.42), его договор только читается.
//
// Что измеряется (30 машин × 20 рейсов = 600 записей, предел плана):
//   * сколько раз за одну отрисовку прочитано поле рейса, которое нужно
//     статистике (`truckId`, `volume`, `timestamp`). Рейсы и массив рейсов
//     обёрнуты Proxy ТОЛЬКО в проверке, продукт не правится.
//   * одна агрегация = не больше одного чтения каждого поля на рейс
//     (≤ 3 чтения на запись). Повторные проходы (ключ данных, потом карточка)
//     дают 7 — это и есть RED.
//   * итоги каждой карточки (число рейсов, м³), сумма всех карточек, порядок
//     линии и показ максимального времени — сверяются с исходными итогами.
//
// Семантика, которую нельзя потерять: ttn pending/true, arrive, noReturn,
// isGAI (объём не печатается), пустые машины, дробные объёмы, ноль,
// сортировка по первому времени из `getLogs` и показ
// `max(lastLoadTimestamp, все timestamp рейсов)`.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = path => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
const SRC = read('./anim-speeds.js');
const SLICE = SRC.split('  // ===== renderLine =====')[1]
  .split('  // ===== UI в настройках =====')[0];
// `formatReis` объявлен до маркера renderLine, поэтому в срез не попадает.
// Берём настоящую функцию, а не заглушку: карточка печатает «20-й рейс».
const REIS = SRC.slice(SRC.indexOf('  function formatReis(n)'),
  SRC.indexOf('  // ===== Тряска ====='));

const TRUCKS = 30;
const TRIPS = 20;
// Поля рейса, из которых собирается статистика. Чтение каждого из них на
// каждой записи — это проход по рейсам.
const STAT_FIELDS = new Set(['truckId', 'volume', 'timestamp']);

function makeLogs(n, m, base) {
  const logs = [];
  for (let i = 1; i <= n; i++) {
    for (let j = 0; j < m; j++) {
      logs.push({
        id: 'l' + i + '_' + j, truckId: 't' + i, volume: 12,
        timestamp: base + i * 60000 + j * 1000, shiftId: 's'
      });
    }
  }
  return logs;
}

// Отрисовка одной линии на стенде. Возвращает разметку и счётчики чтений.
function render(opts = {}) {
  const n = opts.trucks || TRUCKS;
  const m = opts.trips == null ? TRIPS : opts.trips;
  const base = opts.base || (Date.now() - 30 * 24 * 3600000);
  const logs = opts.logs || makeLogs(n, m, base);
  const counters = { index: 0, fields: 0, byKey: {}, markup: 0, writes: 0 };

  const statFields = opts.countFields === false ? new Set() : STAT_FIELDS;
  const wrapRecord = r => (statFields.size
    ? new Proxy(r, {
      get(t, k) {
        if (typeof k === 'string' && statFields.has(k)) {
          counters.fields++;
          counters.byKey[k] = (counters.byKey[k] || 0) + 1;
        }
        return t[k];
      }
    })
    : r);
  const wrapArray = arr => new Proxy(arr, {
    get(t, k) {
      if (typeof k === 'string' && /^\d+$/.test(k)) counters.index++;
      return Reflect.get(t, k);
    }
  });

  const trucks = [];
  for (let i = 1; i <= n; i++) {
    trucks.push({
      id: 't' + i, brand: 'Мерседес ' + i,
      number: 'к' + String(100 + i) + 'хм199', defaultVol: 12,
      isGAI: !!(opts.gaiIds && opts.gaiIds.has('t' + i))
    });
  }
  const status = {};
  for (const t of trucks) {
    status[t.id] = Object.assign({ onLine: true, shiftId: 's' },
      (opts.status && opts.status[t.id]) || {});
  }
  if (opts.statusExtra) Object.assign(status, opts.statusExtra);

  // Контейнер без узловых операций (как заглушка в truck-phone-line.test.mjs):
  // отрисовка идёт полной пересборкой через innerHTML. `children` при этом
  // отражает текущую разметку — по нему п.11 отличает «DOM согласован» и
  // пропускает повтор, не собирая карточки заново.
  const list = {
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(v) { counters.writes++; this._html = String(v); },
    get children() {
      return (this._html.match(/data-truck-id="[^"]+"/g) || []).map(m => ({
        classList: { contains: c => c === 'truck-card' },
        dataset: { truckId: /"([^"]+)"/.exec(m)[1] },
        parentElement: list, isConnected: true, style: {}
      }));
    },
    querySelectorAll: () => []
  };
  const elements = { trucksLineList: list };
  for (const id of ['startShiftContainer', 'activeShiftContainer', 'changeObjBtn']) {
    elements[id] = { style: {} };
  }

  const perms = opts.perms || new Set(['action_arrive', 'action_load',
    'action_ttn', 'action_no_return', 'view_card_stats']);
  const context = vm.createContext({
    document: { getElementById: id => elements[id] },
    state: {
      shift: { id: 's', objectId: 'o', startDate: '13.12.2026' },
      trucks, truckStatus: status, logs
    },
    settings: { cycleMinutes: opts.cycleMinutes || 15 },
    getTimings: () => ({}),
    getActiveLineIds: () => trucks.map(t => t.id),
    // Ровно как core/03-formatting.js:getLogs — смена, сортировка по времени
    // вниз, локальные офлайн-рейсы уже внутри. Обёртка ставится ПОСЛЕ
    // сортировки: компаратор `getLogs` принадлежит другому модулю и в замер
    // п.15 не входит, иначе его чтения раздувают счётчик.
    getLogs: () => wrapArray(logs.filter(l => l.shiftId === 's')
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
      .map(wrapRecord)),
    findTruck: id => trucks.find(t => t.id === id),
    hasPermission: a => perms.has(a),
    escapeHtml: v => {
      counters.markup++;
      return String(v == null ? '' : v)
        .replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    },
    renderRussianPlate: v => v,
    formatLoadAge: ts => {
      counters.markup++;
      return ts ? 'свежая' : 'ещё не было';
    },
    formatIdleDuration: () => '00:01',
    truckPhoneIcon: () => { counters.markup++; return ''; },
    svgTtnIcon: () => { counters.markup++; return '<svg/>'; },
    svgNoReturnIcon: () => { counters.markup++; return '<svg/>'; }
  });
  context.window = context;
  // Аудит 106, п.42: живой отрисовщик ставится через реестр хуков
  // (core/18-line-ui.js setLineRenderer). Стенд забирает его и вызывает как
  // renderLine — тело и срез те же, что в продукте.
  context.setLineRenderer = fn => { context.renderLine = fn; return fn; };
  vm.runInContext(REIS, context);
  context.entry = null;
  vm.runInContext(SLICE, context);
  vm.runInContext('renderLine()', context);
  return { html: list.innerHTML, counters, list, logs, trucks, context };
}

function cards(html) {
  const out = {};
  html.split(/<div class="truck-card /).slice(1).forEach(chunk => {
    const id = /data-truck-id="([^"]+)"/.exec(chunk);
    if (id) out[id[1]] = chunk;
  });
  return out;
}

const tripText = card => {
  const m = /info-row info-trip">([\s\S]*?)<\/div>/.exec(card || '');
  return m ? m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
};

// Слово «рейс/рейса/рейсов» — правила склонения продукта, их не переписываем.
// Проверяем числа: сколько рейсов и сколько м³ печатает карточка.
const expectTrip = (card, label, trips, volume) => {
  const text = tripText(card);
  assert.ok(text.startsWith(trips + '-й '),
    label + ': ждали «' + trips + '-й …», получили «' + text + '»');
  if (volume === null) {
    assert.equal(text.includes('м³'), false,
      label + ': объём не должен печататься — «' + text + '»');
  } else {
    assert.ok(text.includes('· ' + volume + ' м³'),
      label + ': ждали ' + volume + ' м³ — «' + text + '»');
  }
};

// ===== RED: одна агрегация каждого рейса за отрисовку =====
test('статистика линии: один обход рейсов, без повторных проходов ключа и карточки', () => {
  const r = render();
  const records = TRUCKS * TRIPS;
  const perRecord = r.counters.fields / records;
  const volumeReads = r.counters.byKey.volume || 0;
  console.log('П.15 замер (30x20):', JSON.stringify({
    records,
    statFieldReads: r.counters.fields,
    readsPerRecord: Math.round(perRecord * 100) / 100,
    byField: r.counters.byKey,
    volumeReadsPerRecord: Math.round(volumeReads / records * 100) / 100,
    arrayIndexReads: r.counters.index,
    markupCalls: r.counters.markup
  }));
  // Счётчик жив: `forEach`/`reduce`/`map` по массиву рейсов читают индексы,
  // плюс `getLogs` сортирует уже обёрнутый массив. Точное число не сверяем —
  // сверяем проходы по данным ниже.
  assert.ok(r.counters.index >= records,
    'счётчик чтений массива рейсов не сработал: ' + r.counters.index);
  // Объём — поле, которое нужно только статистике: на BASE оно читается
  // дважды на запись (ключ данных `lineDataKey`, затем `buildCard.reduce`).
  // Одна агрегация — ровно одно чтение на рейс.
  assert.ok(volumeReads <= records,
    'объём рейса прочитан ' + volumeReads + ' раз на ' + records + ' записей: '
    + 'повторные проходы (ключ данных, затем карточка). Нужен один проход.');
  assert.ok(perRecord <= 3.5,
    'за отрисовку ' + perRecord + ' чтений полей рейса на запись: повторные '
    + 'проходы (ключ данных, reduce, Math.max по рейсам). Одна агрегация — '
    + 'не больше 3 чтений (truckId, volume, timestamp) на рейс. Всего '
    + JSON.stringify(r.counters.byKey));
});

// ===== Итоги каждой карточки и всей смены =====
test('статистика линии: карточки и сумма смены совпадают с исходными итогами', () => {
  const logs = makeLogs(TRUCKS, TRIPS, Date.now() - 30 * 24 * 3600000);
  const r = render({ logs });
  const byCard = cards(r.html);
  assert.equal(Object.keys(byCard).length, TRUCKS, 'карточек ' + Object.keys(byCard).length);
  let sumVolume = 0;
  let sumTrips = 0;
  for (let i = 1; i <= TRUCKS; i++) {
    const id = 't' + i;
    const own = logs.filter(l => l.truckId === id);
    const expect = own.reduce((s, l) => s + l.volume, 0);
    expectTrip(byCard[id], 'карточка ' + id, own.length, expect);
    sumVolume += expect;
    sumTrips += own.length;
  }
  // Сводка смены (core/18-line-ui.js:renderHeaderStats и core/09-reports.js)
  // считает те же числа по не-ГАИ рейсам — сверяем сумму всех карточек.
  const stdLogs = logs.filter(l => !l.isGAI);
  assert.equal(sumVolume, stdLogs.reduce((s, l) => s + l.volume, 0),
    'сумма м³ карточек не равна итогу смены');
  assert.equal(sumTrips, stdLogs.length, 'число рейсов карточек не равно итогу смены');
});

test('статистика линии: ГАИ без объёма, пустая машина, дробный объём и ноль', () => {
  const base = Date.now() - 30 * 24 * 3600000;
  const logs = [
    { id: 'a1', truckId: 't1', volume: 12.25, timestamp: base + 1000, shiftId: 's' },
    { id: 'a2', truckId: 't1', volume: 0.5, timestamp: base + 2000, shiftId: 's' },
    { id: 'g1', truckId: 't2', volume: 9, timestamp: base + 3000, shiftId: 's', isGAI: true },
    { id: 'z1', truckId: 't3', volume: 0, timestamp: base + 4000, shiftId: 's' }
  ];
  const r = render({ trucks: 4, logs, gaiIds: new Set(['t2']) });
  const byCard = cards(r.html);
  expectTrip(byCard.t1, 'дробные объёмы', 2, 12.75);
  expectTrip(byCard.t2, 'ГАИ', 1, null);
  expectTrip(byCard.t3, 'нулевой объём', 1, 0);
  // Пустая машина печатает «Нет рейсов · 0 м³» — так сегодня, семантику не меняем.
  assert.equal(tripText(byCard.t4), 'Нет рейсов · 0 м³',
    'машина без рейсов: ' + tripText(byCard.t4));
});

// ===== Сортировка и показ времени =====
test('статистика линии: порядок по первому времени из getLogs, показ — максимум времени', () => {
  const base = Date.now() - 30 * 24 * 3600000;
  // t1: последний рейс раньше всех; t2 позже; t3 без рейсов.
  const logs = [
    { id: 'a', truckId: 't1', volume: 10, timestamp: base + 1000, shiftId: 's' },
    { id: 'b', truckId: 't2', volume: 10, timestamp: base + 5000, shiftId: 's' },
    { id: 'c', truckId: 't1', volume: 10, timestamp: base + 2000, shiftId: 's' }
  ];
  const r = render({ trucks: 3, logs });
  const order = Object.keys(cards(r.html));
  // Сохранённая семантика компаратора (`noReturn → arrive → ttn → lastTs`):
  // у машины без рейсов lastTs = 0, и она идёт ПЕРВОЙ (`if (lA === 0) return -1`),
  // затем машины по возрастанию первого времени из `getLogs` (сортировка вниз).
  assert.deepEqual(order, ['t3', 't1', 't2'],
    'порядок линии изменился: ' + order.join(','));
  // Показ «Загрузился» — max(lastLoadTimestamp, все timestamp рейсов).
  const withLoad = render({
    trucks: 3, logs,
    status: { t1: { lastLoadTimestamp: base + 9000 } }
  });
  const ts = /data-truck-id="t1"[\s\S]*?load-age-card" data-timestamp="(\d+)"/.exec(withLoad.html);
  assert.ok(ts, 'у карточки t1 нет метки времени загрузки');
  assert.equal(ts[1], String(base + 9000),
    'показ времени должен брать максимум из lastLoadTimestamp и рейсов');
  const tripsWin = render({ trucks: 3, logs, status: { t1: { lastLoadTimestamp: base - 5000 } } });
  const ts2 = /data-truck-id="t1"[\s\S]*?load-age-card" data-timestamp="(\d+)"/.exec(tripsWin.html);
  assert.equal(ts2[1], String(base + 2000),
    'показ времени должен брать максимум рейсов, если он позже последней погрузки');
});

// ===== Состояния карточки, которые входят в ключ данных =====
test('статистика линии: состояния ТТН, приезда и «не приедет» доходят до карточки', () => {
  const base = Date.now() - 30 * 24 * 3600000;
  const logs = [{ id: 'a', truckId: 't1', volume: 10, timestamp: base + 1000, shiftId: 's' }];
  const check = (status, marker, label) => {
    const r = render({ trucks: 2, logs, status: { t1: status } });
    assert.ok(cards(r.html).t1.includes(marker), label);
  };
  check({ ttnStatus: true }, 'active-ttn', 'ТТН true — кнопка активна');
  check({ ttnStatus: 'pending' }, 'active-ttn', 'ТТН pending — тоже активна (третье состояние)');
  check({ ttnStatus: true }, 'ТТН забрал', 'ТТН true и не приехал — метка на карточке');
  check({ arriveStatus: '14:20', arriveBy: 'Иван' }, 'active-arrive', 'приезд виден на карточке');
  check({ noReturn: true }, 'Больше не приедет', '«больше не приедет» видно');
  const plain = render({ trucks: 2, logs });
  assert.equal(cards(plain.html).t1.includes('active-ttn'), false, 'без ТТН кнопка не активна');
});

// ===== Повтор без изменений и правка одной записи =====
test('статистика линии: повтор без изменений не собирает разметку, правка меняет одну карточку', () => {
  const logs = makeLogs(TRUCKS, TRIPS, Date.now() - 30 * 24 * 3600000);
  const r = render({ logs });
  const before = cards(r.html);
  const writesAfterFirst = r.counters.writes;

  // Повтор на тех же данных через тот же контекст.
  r.counters.markup = 0;
  r.counters.fields = 0;
  r.counters.index = 0;
  r.context.renderLine();
  assert.equal(r.counters.markup, 0,
    'повтор без изменений собирал разметку: ' + r.counters.markup + ' вызовов');
  assert.equal(r.counters.writes, writesAfterFirst,
    'повтор без изменений переписал список');
  const perRecord = r.counters.fields / (TRUCKS * TRIPS);
  assert.ok(perRecord <= 3.5,
    'повтор без изменений читает поля рейсов ' + perRecord + ' раз на запись');

  // Правка одной записи: меняется только карточка своей машины.
  r.counters.writes = 0;
  const target = r.logs.find(l => l.truckId === 't5');
  target.volume = 20;
  r.context.renderLine();
  const after = cards(r.list.innerHTML);
  assert.notEqual(after.t5, before.t5, 'объём изменился, а карточка t5 осталась прежней');
  const diff = Object.keys(after).filter(id => after[id] !== before[id]);
  assert.deepEqual(diff, ['t5'], 'после правки изменились карточки: ' + diff.join(','));
  expectTrip(after.t5, 'итог правленой карточки t5', TRIPS, 248);
});
