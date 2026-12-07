// Жалоба №14 (02.12.2026): записи Табеля канала восстановили (или откатили),
// и сервер стал отставать от локальной базы — на перенос материала с Линии он
// отвечал conflict future-base-revision. Операция навсегда оставалась в
// конфликте, а закрытие смены упиралось в «Материал пока не подтверждён
// сервером». Локальные данные новее сервера, поэтому Store обязан перенести
// операцию на текущую ревизию и повторить её один раз.
import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../../working-test/tabel-v2/store.mjs";

const KEY = "site-a/day:2026-12-01:night";
const day = () => ({
  date: "2026-12-01", shift: "night",
  values: { gravel: { quantity: 207, origin: "line", sourceId: "shift1" } },
  lineImports: { "shift1:gravel": { materialId: "gravel", volume: 207 } },
  equipment: [], people: []
});
function makeStore(commit, jobs) {
  const store = new Store("rebase-after-restore", { provider: "synology", commit },
    () => ({ uid: "qa", name: "QA" }));
  // Индексы браузера заменены памятью: проверяется логика очереди, не I/O.
  store.reloadQuiet = async () => {};
  store.persist = async () => {};
  store.state.records[KEY] = {
    revision: 7, localId: "op-1", data: day()
  };
  store.state.jobs = jobs;
  return store;
}
const job = () => ({
  id: "op-1", key: KEY, data: day(), before: { revision: 7, data: { date: "2026-12-01", shift: "night", values: {}, equipment: [], people: [] } },
  status: "queued", label: "Материал с Линии: Гранулят", author: { uid: "qa" }, time: 1
});

test("отставший сервер: материал переносится на текущую ревизию, очередь пуста, смена может закрыться", async () => {
  const calls = [];
  const commit = async (incoming) => {
    calls.push(structuredClone(incoming));
    if (calls.length === 1)
      return { conflict: true, current: { revision: 0, data: null }, fields: ["future-base-revision"] };
    return { recordId: "site-a~day~2026-12-01~night", key: incoming.key, revision: 1, data: incoming.data, operationId: incoming.id };
  };
  const store = makeStore(commit, [job()]);
  await store.flush();
  assert.equal(calls.length, 2, "после отставшего сервера операция повторяется ровно один раз");
  assert.equal(calls[1].id, calls[0].id, "повтор идёт с тем же ID операции, иначе сервер запишет дубль");
  assert.equal(calls[1].before.revision, 0, "база пересчитана на текущую ревизию сервера");
  assert.deepEqual(calls[1].data, day(), "локальный материал перенесён без потерь");
  assert.equal(store.state.jobs.length, 0, "очередь пуста — закрытие смены продолжается");
  assert.equal(store.error, "", "ошибки подтверждения нет");
  assert.equal(store.state.records[KEY].revision, 1, "запись показывает подтверждённую сервером ревизию");
});

test("ложный navigator.onLine не блокирует отправку и сохраняет job до серверного подтверждения", async () => {
  const prior = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', { configurable:true, value:{onLine:false} });
  try {
    let calls=0;
    const store=makeStore(async incoming=>{
      calls++;
      return {recordId:"site-a~day~2026-12-01~night",key:incoming.key,revision:8,data:incoming.data,operationId:incoming.id};
    },[job()]);
    await store.flush();
    assert.equal(calls,1,"проверяем реальную отправку, несмотря на флаг браузера");
    assert.equal(store.state.jobs.length,0,"очередь снимается только после подтверждения");
    assert.equal(store.state.records[KEY].revision,8);
  } finally {
    if(prior===undefined)delete globalThis.navigator;
    else Object.defineProperty(globalThis,'navigator',{configurable:true,value:prior});
  }
});

test("при реальной сетевой ошибке job остаётся queued и можно повторить приём", async () => {
  const prior=globalThis.navigator;
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{onLine:false}});
  try {
    let calls=0;
    const store=makeStore(async()=>{calls++;throw Error('network temporarily unavailable');},[job()]);
    const error=console.error;console.error=()=>{};
    try { await store.flush(); } finally { console.error=error; }
    assert.equal(calls,1,"проверка доходит до реального сетевого запроса");
    assert.equal(store.state.jobs.length,1,"неподтверждённая запись остаётся сохранённой");
    assert.equal(store.state.jobs[0].status,'queued');
    assert.equal(store.uploadError,KEY+": request-failed");
  } finally {
    if(prior===undefined)delete globalThis.navigator;
    else Object.defineProperty(globalThis,'navigator',{configurable:true,value:prior});
  }
});

test("настоящий конфликт содержимого остаётся видимым и не переписывает сервер молча", async () => {
  const calls = [];
  const commit = async (incoming) => {
    calls.push(structuredClone(incoming));
    return { conflict: true, current: { revision: 9, data: day() }, fields: ["base-not-verified"] };
  };
  const store = makeStore(commit, [job()]);
  await store.flush();
  assert.equal(calls.length, 1, "без future-base-revision повтора нет");
  assert.equal(store.state.jobs.length, 1, "конфликт остаётся в очереди для решения человеком");
  assert.equal(store.state.jobs[0].status, "conflict");
  assert.deepEqual(store.state.jobs[0].conflictFields, ["base-not-verified"],
    "причина конфликта сохранена для экрана");
});

test("повтор после отставшего сервера делается один раз, даже если сервер снова отстал", async () => {
  const calls = [];
  const commit = async (incoming) => {
    calls.push(structuredClone(incoming));
    return { conflict: true, current: { revision: 0, data: null }, fields: ["future-base-revision"] };
  };
  const store = makeStore(commit, [job()]);
  await store.flush();
  assert.equal(calls.length, 2, "бесконечного повтора нет");
  assert.equal(store.state.jobs[0].status, "conflict", "второй отказ показывается как конфликт");
});
