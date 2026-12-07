import { readFlight } from "./read-flight.mjs";
import {sheetManager,sheetVisible} from './sheet-access.mjs';
import { copy, uid } from "./table-domain.mjs";
import {mergeRecord} from "./merge-record.mjs";
// Server label for user-facing messages. Ubuntu is the current NAS host;
// Synology is kept for older stored sessions.
const remoteLabel=p=>p==='ubuntu'?'Ubuntu':p==='synology'?'Synology':'Firebase';
// All local snapshots and pending operations are committed in one IndexedDB transaction.
export class Store {
  constructor(name, remote, actor) {
    this.name = name;
    this.remote = remote;
    this.actor = actor;
    this.listeners = new Set();
    this.state = { records: {}, jobs: [], history: [] };
    this.chain = Promise.resolve();
    this.error = "";
    this.uploadError = "";
    this.lastNetworkSuccessAt = 0;
    this.closed = false;
  }
  async open() {
    this.db = await new Promise((ok, no) => {
      const r = indexedDB.open("samosval_tabel_v2_v1_" + this.name, 1);
      r.onupgradeneeded = () => r.result.createObjectStore("state");
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
    this.state = await new Promise((ok, no) => {
      const r = this.db.transaction("state").objectStore("state").get("main");
      r.onsuccess = () => ok(r.result || this.state);
      r.onerror = () => no(r.error);
    });
    this.channel =
      typeof BroadcastChannel === "function"
        ? new BroadcastChannel(this.name)
        : null;
    if (this.channel) this.channel.onmessage = () => this.reload();
    this.online = () => this.flush();
    globalThis.addEventListener?.("online", this.online);
    this.timer = setInterval(() => this.flush(), 15000);
    return this;
  }
  async reload() {
    await this.chain;
    this.state = await new Promise((ok, no) => {
      const r = this.db.transaction("state").objectStore("state").get("main");
      r.onsuccess = () => ok(r.result || this.state);
      r.onerror = () => no(r.error);
    });
    this.emit();
  }
  async persist() {
    await new Promise((ok, no) => {
      const t = this.db.transaction("state", "readwrite");
      t.objectStore("state").put(this.state, "main");
      t.oncomplete = ok;
      t.onerror = () => no(t.error);
      t.onabort = () => no(t.error || Error("Не удалось сохранить"));
    });
    this.channel?.postMessage("change");
    globalThis.dispatchEvent?.(new Event("tabel-v2-records-change"));
    this.emit();
  }
  serialize(fn) {
    const task = async () => {
      await this.reloadQuiet();
      const before = copy(this.state);
      try {
        return await fn();
      } catch (e) {
        this.state = before;
        throw e;
      }
    };
    const run = () =>
      globalThis.navigator?.locks
        ? navigator.locks.request("tabel-v2:" + this.name, task)
        : task();
    const result = this.chain.then(run);
    this.chain = result.catch(() => {});
    return result;
  }
  async reloadQuiet() {
    this.state = await new Promise((ok, no) => {
      const r = this.db.transaction("state").objectStore("state").get("main");
      r.onsuccess = () => ok(r.result || this.state);
      r.onerror = () => no(r.error);
    });
  }
  emit() {
    this.listeners.forEach((fn) => fn());
  }
  get(key) {
    return copy(this.state.records[key] || { revision: 0, data: null });
  }
  list(prefix) {
    return Object.entries(this.state.records)
      .filter(([k]) => k.startsWith(prefix))
      .map(([key, v]) => ({ key, ...copy(v) }));
  }
  async save(key, data, base, label) {
    if (new TextEncoder().encode(JSON.stringify(data)).length > 350000)
      throw Error(
        "Запись превышает 350 КБ. Уменьшите объём данных записи.",
      );
    return this.serialize(async () => {
      const current = this.get(key);
      let savedData = data;
      if (
        (current.localId !== base.localId ||
          current.revision !== base.revision) &&
        JSON.stringify(current.data) !== JSON.stringify(base.data)
      ) {
        const candidate = mergeRecord(base.data, data, current.data, key);
        if (!candidate.conflicts.length) savedData = candidate.merged;
        else {
        const conflict = {
          id: uid(),
          key,
          data: copy(data),
          before: base,
          remote: current,
          status: "conflict",
          label,
          author: this.actor(),
          time: Date.now(),
        };
        this.state.jobs.push(conflict);
        await this.persist();
        return false;
        }
      }
      const job = {
        id: uid(),
        key,
        data: copy(savedData),
        before: current,
        status: "queued",
        label,
        author: this.actor(),
        time: Date.now(),
      };
      this.state.jobs.push(job);
      this.state.records[key] = {
        ...current,
        data: copy(savedData),
        localId: job.id,
      };
      await this.persist();
      return true;
    });
  }
  // Queue snapshots from the local-only releases before accepting server data.
  // An existing server revision becomes a visible conflict, never a silent overwrite.
  async prepareSync() {
    if (!this.remote) return;
    await this.serialize(async () => {
      let changed = false;
      for (const [key, row] of Object.entries(this.state.records)) {
        try { recordIdFor(key); } catch { continue; }
        if (!row.data || row.revision || this.state.jobs.some(j => j.key === key)) continue;
        const job = {id: uid(), key, data: copy(row.data),
          before: {revision: 0, data: null}, status: "queued",
          label: "Перенос локального табеля на сервер", author: this.actor(), time: Date.now()};
        this.state.jobs.push(job);
        row.localId = job.id;
        changed = true;
      }
      if (changed) await this.persist();
    });
  }
  async pullHistory(objectId) {
    if (!this.remote?.history) return;
    try {
      const rows = await this.remote.history(objectId);
      await this.serialize(async () => {
        const known = new Set(this.state.history.map(h => h.id));
        for (const h of rows) if (!known.has(h.id)) this.state.history.push(h);
        this.state.history.sort((a,b) => a.time - b.time);
        await this.persist();
      });
    } catch (e) { this.error = e.message; this.emit(); }
  }
  async pullObject(objectId) {
    if (!this.remote) return;
    try {
      await this.accept(await this.remote.list(objectId));
      this.error = "";
      this.emit();
    } catch (e) { this.error = e.message; this.emit(); }
  }
  async accept(records) {
    await this.serialize(async () => {
      for (const [key, row] of records)
        if (
          !this.state.jobs.some((j) => j.key === key) &&
          (row.revision || 0) >= (this.state.records[key]?.revision || 0)
        )
          this.state.records[key] = row;
      await this.persist();
    });
  }
  async pull(key) {
    if (!this.remote) return;
    try {
      const row = await this.remote.read(key);
      await this.serialize(async () => {
        if (
          !this.state.jobs.some((j) => j.key === key) &&
          (row.revision || 0) >= (this.state.records[key]?.revision || 0)
        ) {
          this.state.records[key] = row;
          await this.persist();
        }
      });
      this.error = "";
    } catch (e) {
      this.error = e.message;
      this.emit();
    }
  }
  // Resolve old false-positive conflicts that were stored by prior builds.
  // Numeric disagreements remain intact and continue to require a choice.
  async recoverBenignConflicts() {
    return this.serialize(async () => {
      const keys=[...new Set(this.state.jobs.filter(j=>j.status==="conflict"&&j.remote).map(j=>j.key))];
      let changed=false;
      for(const key of keys) {
        const related=this.state.jobs.filter(j=>j.key===key);
        const disputed=related.find(j=>j.status==="conflict"&&j.remote);
        const latest=related.at(-1);
        if(!disputed||!latest)continue;
        const combined=mergeRecord(disputed.before?.data,latest.data,disputed.remote.data,key);
        if(combined.conflicts.length)continue;
        const replacement={
          id:uid(),key,data:copy(combined.merged),
          before:copy(disputed.remote),status:"queued",
          label:"Автоматически объединены независимые изменения",
          author:this.actor(),time:Date.now()
        };
        for(const job of related) this.state.history.push({
          ...copy(job),resolution:"auto-nonoverlap",resolvedAt:Date.now()
        });
        this.state.jobs=this.state.jobs.filter(j=>j.key!==key);
        this.state.jobs.push(replacement);
        this.state.records[key]={
          ...copy(disputed.remote),data:copy(combined.merged),
          localId:replacement.id
        };
        changed=true;
      }
      if(changed)await this.persist();
    });
  }
  async flush() {
    if (
      this.busy ||
      this.closed ||
      !this.remote
    )
      return;
    this.busy = true;
    const blocked = new Set();
    let failure = "";
    try {
      // Remote commits must NEVER occupy the IndexedDB/navigator.locks
      // serialization queue. Otherwise one slow Firebase request blocks the
      // Save button in every Tabel view, including material selection.
      // Only short reads and applying server acknowledgements take the lock.
      await this.recoverBenignConflicts();
      const ids = await this.serialize(async () =>
        this.state.jobs.filter(j => j.status === "queued").map(j => j.id)
      );
      for (const id of ids) {
        if (this.closed) break;
        const job = await this.serialize(async () => {
          const candidate = this.state.jobs.find(j => j.id === id);
          if (!candidate || candidate.status !== "queued" ||
              blocked.has(candidate.key) ||
              this.state.jobs.some(j => j.key === candidate.key &&
                j.status === "conflict"))
            return null;
          return copy(candidate);
        });
        if (!job) continue;
        let pending = job;
        try {
          this.uploading = {key: pending.key, started: Date.now()};
          this.emit();
          let timer;
          // The network await is intentionally OUTSIDE serialize().
          let result = await Promise.race([
            this.remote.commit(pending),
            new Promise((_,reject) => {
              timer = setTimeout(() =>
                reject(Error("Нет подтверждения "+remoteLabel(this.remote.provider)+" за 25 секунд. Повтор будет с тем же ID операции.")), 25000);
            })
          ]).finally(() => clearTimeout(timer));
          // Сервер отстал от нашей базы (future-base-revision): записи канала
          // восстановили или откатили, и подтверждения по нашей базе больше
          // нет. Локальные данные новее, поэтому переносим их на текущую
          // ревизию сервера и повторяем операцию один раз. Иначе закрытие
          // смены навсегда упирается в конфликт (жалоба №14, 02.12.2026).
          if (result?.conflict && Array.isArray(result.fields) &&
              result.fields.includes("future-base-revision")) {
            const rebased = await this.serialize(async () => {
              const active = this.state.jobs.find(j => j.id === pending.id);
              if (!active) return null;
              active.before = {revision: result.current.revision, data: copy(result.current.data)};
              this.state.records[pending.key] = {
                ...copy(result.current), data: copy(active.data), localId: active.id
              };
              await this.persist();
              return copy(active);
            });
            if (rebased) {
              pending = rebased;
              clearTimeout(timer);
              result = await Promise.race([
                this.remote.commit(pending),
                new Promise((_,reject) => {
                  timer = setTimeout(() =>
                    reject(Error("Нет подтверждения "+remoteLabel(this.remote.provider)+" за 25 секунд. Повтор будет с тем же ID операции.")), 25000);
                })
              ]).finally(() => clearTimeout(timer));
            }
          }
          await this.serialize(async () => {
            const active = this.state.jobs.find(j => j.id === pending.id);
            if (!active) return;
            if (result.conflict) {
              active.status = "conflict";
              active.remote = result.current;
              active.conflictFields = Array.isArray(result.fields) ? result.fields : [];
              await this.persist();
              return;
            }
            this.state.jobs = this.state.jobs.filter(j => j.id !== pending.id);
            this.state.history.push({
              ...active, confirmed: Date.now(), after: result
            });
            // If the server auto-merged an unrelated edit, rebase every
            // queued local successor onto that merged result as well.
            // Otherwise the next operation could overwrite the remote data.
            let parentId=pending.id,rebased=result;
            while(true) {
              const next=this.state.jobs.find(j=>j.key===pending.key &&
                j.before.localId===parentId && j.status==="queued");
              if(!next)break;
              const merged=mergeRecord(next.before?.data,next.data,rebased.data,pending.key);
              if(merged.conflicts.length){
                next.status="conflict";
                next.remote=copy(rebased);
                break;
              }
              next.before={...copy(rebased),localId:parentId};
              next.data=copy(merged.merged);
              parentId=next.id;
              rebased={...copy(rebased),localId:parentId,data:copy(next.data)};
            }
            if(this.state.records[pending.key]?.localId===parentId)
              this.state.records[pending.key]=parentId===pending.id
                ? copy(result)
                : {...copy(rebased),localId:parentId};
            await this.persist();
          });
          this.error = "";
          this.lastNetworkSuccessAt = Date.now();
          this.emit();
        } catch (e) {
          const safeCode=typeof e?.code==='string'&&/^[a-z][a-z0-9-]{1,40}$/.test(e.code)?e.code:'request-failed';
          failure = pending.key + ": " + safeCode;
          this.uploadError = failure;
          this.error = failure;
          blocked.add(pending.key);
          console.error("["+remoteLabel(this.remote.provider)+" табель]", failure);
          this.emit();
        } finally {
          this.uploading = null;
          this.emit();
        }
      }
      this.uploadError = failure;
    } finally {
      this.uploading = null;
      this.busy = false;
      this.emit();
    }
  }
  async resolve(id, choice) {
    await this.serialize(async () => {
      const job = this.state.jobs.find((j) => j.id === id);
      if (!job) return;
      const related = this.state.jobs.filter((j) => j.key === job.key),
        latest = related.at(-1);
      for (const version of related)
        this.state.history.push({
          ...version,
          resolution: choice,
          resolvedAt: Date.now(),
        });
      this.state.jobs = this.state.jobs.filter((j) => j.key !== job.key);
      if (choice === "mine") {
        const replacement = {
          ...latest,
          before: copy(job.remote),
          status: "queued",
          id: uid(),
        };
        delete replacement.remote;
        this.state.jobs.push(replacement);
        this.state.records[job.key] = {
          ...job.remote,
          data: copy(replacement.data),
          localId: replacement.id,
        };
      } else this.state.records[job.key] = copy(job.remote);
      await this.persist();
    });
    await this.flush();
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    globalThis.removeEventListener?.("online", this.online);
    await this.chain;
    this.channel?.close();
    this.db?.close();
  }
}
export const recordIdFor = (key) => {
  if (
    !/^[A-Za-z0-9_-]+\/(?:config|day:\d{4}-\d{2}-\d{2}:(?:day|night)|sheet:[A-Za-z0-9_-]+)$/.test(
      key,
    )
  )
    throw Error("Некорректный ключ нового табеля");
  return key.replace(/[/:]/g, "~");
};
// Firestore rejects undefined at any depth. Omit absent map fields; preserve array positions.
export function firestoreData(value) {
  if(Array.isArray(value))return value.map(item=>item===undefined?null:firestoreData(item));
  if(value && typeof value==='object' && Object.getPrototypeOf(value)===Object.prototype)
    return Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined).map(([k,v])=>[k,firestoreData(v)]));
  return value;
}
export function firestoreRemote(host, guard) {
  const collection = host.workspace.collection("tabelNextRecords"),
    receipts = host.workspace.collection("tabelNextOperations");
  const ref = (key) => collection.doc(recordIdFor(key));
  const actor=()=>{const a=host.session();return {...a,status:a.status||(a.active?'active':''),tabAccess:a.tabAccess??a.view};};
  const dayQuery=objectId=>collection.where('objectId','==',objectId).where('key','>=',objectId+'/day:').where('key','<',objectId+'/day;');
  const sheetIds=config=>Object.keys(config.sheetAccess||{}).filter(id=>sheetVisible(actor(),config,id));
  const reads = readFlight(() => host.session());
  const get = (key, query) => reads.run(key, () => query.get({source: "server"}));

  return {
    async read(key) {
      const s = await get("record:" + key, ref(key));
      return s.exists ? s.data() : { revision: 0, data: null };
    },
    async list(objectId) {
      if(!sheetManager(actor())){
        const config=await this.read(objectId+'/config'),rows=[[objectId+'/config',config]];
        const keys=sheetIds(config.data||{}).map(id=>objectId+'/sheet:'+id);
        if(sheetVisible(actor(),config.data,'linked')){
          if(!keys.includes(objectId+'/sheet:linked'))keys.push(objectId+'/sheet:linked');
          const snap=await get('days:'+objectId, dayQuery(objectId));rows.push(...snap.docs.map(d=>[d.data().key,d.data()]));
        }
        for(const key of keys){const row=await this.read(key);if(row.data)rows.push([key,row]);}
        return rows;
      }

      const field = host.documentId?.() || globalThis.firebase.firestore.FieldPath.documentId();
      const prefix = objectId + "~";
      const base = collection.orderBy(field).startAt(prefix).endAt(prefix + "\uf8ff");
      const rows = [];
      let cursor = null;
      for (;;) {
        const query = (cursor ? base.startAfter(cursor) : base).limit(200);
        const snapshot = await get("object:" + objectId + ":after:" + (cursor?.id || ""), query);
        rows.push(...snapshot.docs.map(d => [d.data().key, d.data()]));
        if (snapshot.docs.length < 200) return rows;
        cursor = snapshot.docs.at(-1);
      }
    },
    watch(objectId, from, to, onData, onError) {
      const receive = records => { reads.invalidate(); onData(records); };
      if(!sheetManager(actor())){
        let children=[],closed=false,signature='';
        const stop=ref(objectId+'/config').onSnapshot(snapshot=>{
          if(snapshot.metadata.fromCache||closed)return;
          const config=snapshot.exists?snapshot.data():{revision:0,data:null};receive([[objectId+'/config',config]]);
          const ids=sheetIds(config.data||{}),linked=sheetVisible(actor(),config.data,'linked');
          if(linked&&!ids.includes('linked'))ids.push('linked');
          const next=JSON.stringify([ids,linked]);if(next===signature)return;signature=next;
          children.forEach(stop=>stop());children=[];
          for(const id of ids)children.push(ref(objectId+'/sheet:'+id).onSnapshot(snap=>{if(!snap.metadata.fromCache&&snap.exists)receive([[objectId+'/sheet:'+id,snap.data()]]);},onError));
          if(linked)children.push(dayQuery(objectId).onSnapshot(snap=>{if(!snap.metadata.fromCache)receive(snap.docs.map(d=>[d.data().key,d.data()]));},onError));
        },onError);
        return ()=>{closed=true;stop();children.forEach(stop=>stop());};
      }

      const field = host.documentId?.() || globalThis.firebase.firestore.FieldPath.documentId();
      // Include configuration, all past/future shifts, tombstones and independent sheets.
      const prefix = objectId + "~";
      const stop = collection.orderBy(field).startAt(prefix).endAt(prefix + "\uf8ff")
        .onSnapshot(snapshot => {
          if (!snapshot.metadata.fromCache)
            receive(snapshot.docs.map(d => [d.data().key, d.data()]));
        }, onError);
      const globals = ["_catalog/config", "_defaults/config"].map(key => ref(key).onSnapshot(snapshot => {
        if (!snapshot.metadata.fromCache && snapshot.exists) receive([[key, snapshot.data()]]);
      }, onError));
      return () => { stop(); globals.forEach(fn => fn()); };
    },
    async history(objectId) {
      if(!sheetManager(actor()))return [];
      const snapshot = await get("history:" + objectId, receipts.where("objectId", "==", objectId));
      return snapshot.docs.map(d => {
        const row = d.data();
        return {id:d.id, key:row.key, before:row.before, after:row.after, data:row.after.data,
          label:row.label || "Изменение табеля", time:row.time,
          author:{uid:row.author,name:row.after.authorName}, confirmed:row.time};
      });
    },
    async commit(job) {
      guard(job);
      if (new TextEncoder().encode(JSON.stringify(job.data)).length > 350000)
        throw Error("Запись превышает 350 КБ; локальная версия сохранена");
      reads.invalidate();
      return host
        .transaction(async (tx) => {
          guard(job);
          const receipt = await tx.get(receipts.doc(job.id));
          if (receipt.exists) return receipt.data().after;
          const s = await tx.get(ref(job.key)),
            current = s.exists ? s.data() : { revision: 0, data: null };
          let outgoing=job.data;
          if (current.revision !== job.before.revision) {
            const merged=mergeRecord(job.before?.data,job.data,current.data,job.key);
            if(merged.conflicts.length)
              return { conflict: true, current, fields:merged.conflicts };
            outgoing=merged.merged;
          }
          const after = {
            recordId: recordIdFor(job.key),
            key: job.key,
            objectId: job.key.split("/")[0],
            revision: current.revision + 1,
            data: firestoreData(outgoing),
            author: host.session().uid,
            authorName: host.session().name || host.session().uid,
            time: Date.now(),
            operationId: job.id,
          };
          tx.set(ref(job.key), after);
          tx.set(receipts.doc(job.id), {
            key: job.key,
            label: job.label || "Изменение табеля",
            objectId: after.objectId,
            before: current,
            after,
            author: after.author,
            time: after.time,
          });
          return after;
        })
        .catch(async (error) => {
          if (["permission-denied", "aborted"].includes(error.code)) {
            try {
              const latest = await ref(job.key).get({ source: "server" }),
                current = latest.exists
                  ? latest.data()
                  : { revision: 0, data: null };
              if (current.revision !== job.before.revision)
                return { conflict: true, current };
            } catch {
              /* A revoked read permission must not be bypassed. */
            }
          }
          throw error;
        }).finally(() => reads.invalidate());
    },
  };
}
