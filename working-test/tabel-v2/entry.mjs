import {storageScope,sameTableSession,connectTable,isNasProvider} from "./backend.mjs";
import { onlinePolicy } from "./online-policy.mjs";
import { mount } from "./workspace.mjs";
import { normalizedObject, migrate } from "./migration.mjs";
import { esc, field, input, dialog } from "./messages.mjs";
let opened = null, opening=Promise.resolve();
export function open(...args){const result=opening.then(()=>openInner(...args));opening=result.catch(()=>{});return result;}
async function openInner(
  host,
  settingsOnly = false,
  { requestFirst = false, backgroundMode=false } = {},
) {
  const initial = host.session();
  if (
    !initial.projectId ||
    !initial.uid ||
    !initial.active ||
    !initial.view
  )
    throw Error("Нет доступа к табелю");
  if (settingsOnly && !initial.objectId)
    throw Error(
      "Выберите объект для его настроек. Заявки доступны через «Табель».",
    );
  if (opened) {
    if(opened.scope===storageScope(initial) && opened.runtimeId===initial.runtimeId && !requestFirst){if(!backgroundMode)await opened.show(settingsOnly);return opened;}
    await opened.dispose(); opened = null;
  }
  let requestObject = null;
  if (requestFirst) {
    if (!document.querySelector("[data-tabel-v2-css]")) {
      const l = document.createElement("link");
      l.rel = "stylesheet";
      l.href = new URL("./workspace.css", import.meta.url);
      l.dataset.tabelV2Css = "";
      document.head.append(l);
    }
    requestObject = await pickRequestObject(host);
    if (!requestObject) return null;
  }
  const container = document.createElement("div");
  // settingsOnly — «Настройки линии» с шестерёнки: табель монтируется, но на
  // экран не выходит, человек остаётся на «Линии» и видит только окно
  // настроек объекта (замечание владельца 01.12.2026).
  container.className = "active";container.hidden=backgroundMode||settingsOnly;
  document.body.append(container);
  const errors = [];
  const read = async (name) => {
    try {
      const snap = await host.workspace.collection(name).get();
      return snap.docs
        .map((d) => ({ ...d.data(), id: d.id }))
        .filter((x) => !x.deleted);
    } catch (e) {
      errors.push("Не загружен общий справочник " + name + ": " + e.message);
      return [];
    }
  };
  const cacheKey=isNasProvider(initial.provider)?JSON.stringify(['tabel-v2-catalog',storageScope(initial)]):JSON.stringify(['tabel-v2-catalog',initial.projectId,initial.workspaceId,initial.uid]);
  let cached={equipment:[],people:[]};try{cached=JSON.parse(localStorage.getItem(cacheKey))||cached;}catch{}
  const catalog={equipment:cached.equipment||[],people:cached.people||[]};
  const background=async()=>{
    if(isNasProvider(initial.provider)){
      if(!sameTableSession(initial,host.session()))throw Error('Сеанс табеля изменился');
      if(typeof host.readCatalog!=='function')throw Error('Справочник Ubuntu не подключён');
      const value=await host.readCatalog();
      if(!sameTableSession(initial,host.session()))throw Error('Сеанс табеля изменился');
      catalog.equipment=value.equipment;catalog.people=value.people;
      try{localStorage.setItem(cacheKey,JSON.stringify(catalog));}catch{}
      return true;
    }
    const [equipment,people]=await Promise.all([read('timesheetEquipment'),read('timesheetPeople')]);
    if(!errors.length){catalog.equipment=equipment.map(e=>({...e,ownership:e.ownership==='hired'?'hired':'own',pump:!!e.pumpEnabled,plate:e.number||e.plate||''}));catalog.people=people;try{localStorage.setItem(cacheKey,JSON.stringify(catalog));}catch{}}
    return host.transaction ? onlinePolicy(host) : false;
  };
  const ledgerHost = {
    session: () => {
      const a = host.session();
      return {
        ...a,
        name: a.name || a.uid,
        role: a.role || "operator",
        status: a.active ? "active" : "disabled",
        tabAccess: a.view,
        permissions: { view: a.view, edit: a.edit },
        hostPermissions: true,
      };
    },
    data: () => ({
      ...host.snapshot?.(),
      objects: [
        ...new Map(
          [
            ...(host.objects || []),
            ...(requestObject ? [requestObject] : []),
          ].map((o) => [o.id, normalizedObject(o)]),
        ).values(),
      ],
      shift: host.shift || null,
    }),
    requestObjectId: requestObject?.id || (settingsOnly ? initial.objectId : null),
    workspace: host.workspace,
    remoteFactory:host.remoteFactory,
    presenceRemote:host.presenceRemote,
    registerPresenceLeave:host.registerPresenceLeave,
    catalog,
    users: () => host.users?.() || [],
    transaction: host.transaction,
    documentId: host.documentId,
    errors,
    prepare: (store, object) => isNasProvider(initial.provider)?undefined:migrate(host, store, object, catalog),
    createObject: host.createObject,
    leave: () => {
      container.hidden = true;
    },
  };
  let runtime;
  try {
    runtime = await mount({ledgerHost,refs:host.refs},container,{remoteEnabled:false});
  } catch (error) {
    // Пустая накладка не должна оставаться на экране: иначе табель выглядит
    // как пустой белый экран и человек не понимает, что произошло.
    container.remove();
    throw error;
  }
  let disposed=false;
  const connect=()=>{if(disposed)return;void connectTable(host,runtime,background,()=>disposed).catch(e=>{if(!disposed)runtime.notice('На устройстве · ошибка подключения сервера: '+e.message);});};
  connect();globalThis.addEventListener('online',connect);
  let timer;
  opened = {
    uid:initial.uid,scope:storageScope(initial),runtimeId:initial.runtimeId,
    prepareUpdate:()=>runtime.prepareUpdate(),
    async show(settings=false){
      // Настройки показываем, не выводя табель на экран: иначе человек, придя
      // за настройками линии, оказывался внутри табеля.
      if(settings){await runtime.settings(host.session().objectId);return;}
      container.hidden=false;await runtime.show();
    },
    ensureDay: (request) => runtime.ensureDay(request),
    syncLineMaterials: (request) => runtime.syncLineMaterials(request),
    refreshRemote: () => runtime.refreshRemote(),
    objectId: () => runtime.selectedObjectId(),
    setPollMs: (ms) => runtime.setPollMs(ms),
    hide(){container.hidden=true;},
    async dispose() {
      disposed=true;globalThis.removeEventListener("online",connect);
      clearInterval(timer);
      if (globalThis.__tabelV2Instance === opened) globalThis.__tabelV2Instance = null;
      await runtime.dispose();
      container.remove();
    },
  };
  timer = setInterval(() => {
    const a = host.session();
    if (!sameTableSession(a,initial) || !a.active || !a.view) {
      void opened?.dispose();
      opened = null;
    }
  }, 500);
  globalThis.__tabelV2Instance = opened;
  if (settingsOnly) await runtime.settings(initial.objectId);
  return opened;
}

// Start the same durable queue even when the user stays on the Line after a reload.
export async function background(host){if(opened?.scope===storageScope(host.session())&&opened?.runtimeId===host.session().runtimeId)return;await open(host,false,{backgroundMode:true});}

// Доставка изменений: сервер сказал, что записи табеля изменились — будим
// живой цикл чтения. Если табель не открыт, будить нечего: следующий старт
// прочитает всё сам.
export function refreshRemote(host){
  if(!opened)return false;
  try{if(storageScope(host.session())!==opened.scope)return false;}catch(_){return false;}
  return opened.refreshRemote();
}
// Интервал страховочного опроса табеля: реже при живом потоке, прежний при
// откате. Открытого табеля нет — менять нечего.
export function setTabelPollMs(ms){
  if(!opened)return false;
  return opened.setPollMs(ms);
}

// Смена на линии открыта — открываем смену в табеле на ту же дату и объект.
// Табель монтируется в фоне, поэтому это работает и без открытой вкладки табеля.
export async function ensureDay(host, request = {}) {
  const initial = host.session();
  let instance = opened;
  if (!instance || instance.scope !== storageScope(initial) || instance.runtimeId !== initial.runtimeId)
    instance = await open(host, false, { backgroundMode: true });
  return instance.ensureDay(request);
}

// Материалы Линии → смена Табеля: та же тонкая обёртка, что ensureDay.
// Ошибку возвращаем вызывающему: он пишет её только в консоль, чтобы Табель
// ни при каких условиях не ломал Линию.
export async function syncLineMaterials(host, request = {}) {
  const initial = host.session();
  let instance = opened;
  if (!instance || instance.scope !== storageScope(initial) || instance.runtimeId !== initial.runtimeId)
    instance = await open(host, false, { backgroundMode: true });
  return instance.syncLineMaterials(request);
}

async function pickRequestObject(host) {
  return new Promise((resolve) => {
    let result = null;
    const objects = host.objects || [];
    const session = host.session();
    const scope = storageScope(session);
    const lastKey = 'tabel-v2-last-request-object:' + scope;
    let lastId = '';
    try { lastId = localStorage.getItem(lastKey) || ''; } catch {}
    const hasLast = lastId && objects.some((o) => o.id === lastId);
    const el = dialog(
      "Адрес для заявки",
      field(
        "Выберите адрес",
        '<select name="object">' +
          (hasLast ? '' : '<option value="">Выберите объект</option>') +
          objects
            .map(
              (o) =>
                `<option value="${esc(o.id)}"${o.id === lastId ? ' selected' : ''}>${esc(o.address || o.name)}</option>`,
            )
            .join("") +
          '<option value="__new">＋ Новый адрес</option></select>',
      ) +
        "<div data-new hidden>" +
        field("Новый адрес", input("name", "", 'maxlength="180"')) +
        field(
          "Дата начала работ",
          input(
            "start",
            (() => {
              const parts = new Intl.DateTimeFormat("en-GB", {
                timeZone: "Europe/Moscow",
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
              }).formatToParts(new Date());
              const part = (type) => parts.find((item) => item.type === type)?.value;
              return `${part("year")}-${part("month")}-${part("day")}`;
            })(),
            'type="date"',
          ),
        ) +
        "</div>",
      async (f) => {
        const current = host.session();
        if (!current.active || !current.view) throw Error("Нет доступа");
        if (f.get("object") === "__new") {
          const name = String(f.get("name")).trim();
          if (!name) throw Error("Введите адрес");
          if (!host.createObject) throw Error("Нет права добавлять объекты");
          result = await host.createObject(name, f.get("start"));
        } else {
          result = objects.find((o) => o.id === f.get("object"));
          if (!result) throw Error("Выберите адрес");
        }
      },
    );
    el.classList.add("tn-picker");
    el.querySelector("[type=submit]").textContent = "Открыть заявку";
    el.querySelector("[name=object]").onchange = (e) => {
      const fresh = e.target.value === "__new";
      el.querySelector("[data-new]").hidden = !fresh;
      el.querySelector("[name=name]").required = fresh;
    };
    el.addEventListener("close", () => resolve(result), { once: true });
  });
}

// The PWA update checks persisted table operations before reloading this window.
globalThis.__tabelPrepareUpdate=()=>opened?.prepareUpdate()||Promise.resolve({pending:0,uploading:false});
