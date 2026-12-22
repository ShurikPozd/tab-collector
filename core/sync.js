// Один список на нескольких компьютерах — обмен с ботом (POST /api/ext-sync?app=tab-collector).
//
// Общее состояние хранит бот, слияние — здесь (sync-core.js). Один обмен:
//   1) спросить бота, есть ли новое (have — отпечаток последнего виденного);
//   2) сложить своё: прошлое общее состояние + что изменилось здесь, слить с новым и записать —
//      под замком хранилища (tc-store), чтобы ничего не затереть;
//   3) у нас есть то, чего нет у бота, — отправить (base — отпечаток, поверх которого).
//      Ответ 409 — другой компьютер успел раньше: слить с его состоянием и повторить.
//
// Когда: через минуту после изменений (будильник ставит store.js), когда открыли сборщик, при запуске
// браузера и раз в полчаса. Без секрета бота — молча ничего.

import { botSettings } from "./bot.js";
import { sendBackup } from "./backup.js";
import { SYNC_ALARM, load, loadSettings, syncSoon, uid, update } from "./store.js";
import { applyState, cleanState, merge, prune, reviveFirst, same, stamp } from "./sync-core.js";

const APP = "tab-collector";
const STATE = "syncState"; // общее состояние, каким этот компьютер видел его в последний раз
const META = "syncMeta"; // { ready — первый обмен был, rev, clean, at — последний удачный, err }
const TIMEOUT = 75 * 1000; // бот на бесплатном Render просыпается до минуты
const RETRY = 10 * 60 * 1000;
const EVERY = "tc-sync-every";

const get = (k) => chrome.storage.local.get(k).then((r) => r[k]);
// через cleanState: если правила адресов-ключей с тех пор изменились, ключи пересчитаются
const seen = async () => cleanState(await get(STATE));

async function gzip(text) {
  return new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
}
async function unpack(b64) {
  let s = null;
  try {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    s = cleanState(JSON.parse(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text()));
  } catch (e) {
    /* ниже — понятная ошибка */
  }
  if (!s) throw new Error("бот прислал непонятный список");
  return s;
}

async function ask(s, query, body) {
  let r;
  try {
    r = await fetch(`${s.baseUrl}/api/ext-sync?${new URLSearchParams({ app: APP, ...query })}`, {
      method: "POST",
      headers: { "Content-Type": "application/gzip", "X-Sec-Token": s.token },
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (e) {
    throw new Error("нет связи с ботом");
  }
  const d = (await r.json().catch(() => null)) || {};
  if (r.status === 403) throw new Error("бот не принял секрет");
  if (r.status === 413) throw new Error("список слишком большой для обмена");
  if (r.status === 429) throw new Error("бот просит подождать");
  // бот старой версии про app не знает и ответил бы списком другого расширения — такому ответу не верим
  if (r.status === 404 || (d.app !== APP && (r.ok || r.status === 409))) throw new Error("бот пока не умеет хранить общий список");
  if (r.status !== 409 && (!r.ok || !d.ok)) throw new Error(d.error || `бот ответил ${r.status}`);
  return { rev: String(d.rev || ""), state: d.state ? await unpack(d.state) : null, conflict: r.status === 409 };
}

// список цел: каждая ссылка из порядка на месте. Нет порядка или части записей — это сбой, а не «всё убрали»
const whole = (order, items) => Array.isArray(order) && order.length === items.length;

// сложить своё с общим и записать; → { state, need } — need: у бота этого ещё нет
function absorb({ rev, state: remote }) {
  return update(
    async (d, extra, all) => {
      const now = Date.now();
      const meta = all[META] || {};
      // список повреждён — складываем как в первый раз: ничего не удаляя
      const prev = meta.ready && whole(all.order, d.items) ? await seen() : null;
      if (!prev && !remote && rev) throw new Error("список на этом компьютере не читается"); // не пишем поверх того, чего не видели
      let mine = stamp(prev, d, all.syncDirty, now);
      if (!prev && remote) mine = reviveFirst(mine, remote);
      const state = prune(remote ? merge(mine, remote) : mine, now);
      const need = remote ? !same(state, remote) : !meta.clean || meta.rev !== rev || !prev || !same(state, prev);
      Object.assign(d, applyState(state, d, uid));
      Object.assign(extra, { [STATE]: state, syncDirty: {}, [META]: { ...meta, ready: true, rev, clean: !need } });
      return { state, need };
    },
    { quiet: true }
  );
}

function patchMeta(patch) {
  return navigator.locks.request("tc-store", async () => chrome.storage.local.set({ [META]: { ...(await get(META)), ...patch } }));
}

// Повтор назначаем до запроса: если бот отвечает дольше 30 с, Chrome может остановить фон, и до catch
// дело не дойдёт. После удачи снимаем — но только свой: будильник могла переставить новая правка.
async function spare() {
  await syncSoon(RETRY);
  const mine = (await chrome.alarms.get(SYNC_ALARM))?.scheduledTime;
  return async () => {
    const cur = await chrome.alarms.get(SYNC_ALARM);
    if (cur && cur.scheduledTime === mine && mine - Date.now() > 60000) await chrome.alarms.clear(SYNC_ALARM);
  };
}

async function exchange() {
  if ((await loadSettings()).sync === false) return { skip: "off" };
  const s = await botSettings();
  if (!s.token) return { skip: "setup" };
  const meta = (await get(META)) || {};
  const cancelSpare = await spare();
  const keep = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), 20000); // ждём бота — фону не уснуть
  try {
    // прошлое состояние или сам список потерялись (сбой Chrome) — просим состояние целиком, а не «что нового»:
    // иначе пустой список ушёл бы боту и стёр ссылки на другом компьютере
    const known = meta.ready && whole(await get("order"), (await load()).items) && !!(await seen());
    let got = await ask(s, { have: known ? meta.rev || "" : "" });
    if (!meta.ready) {
      // перед первым слиянием — копия списка в Telegram: из неё всё можно вернуть
      let copy = await sendBackup();
      if (copy.busy) {
        // копию уже отправляют (будильник, кнопка) — дождаться и убедиться, что дошла
        await navigator.locks.request("tc-backup", () => {});
        const { lastAt } = (await loadSettings()).backup || {};
        copy = Date.now() - (lastAt || 0) < RETRY ? { ok: true } : await sendBackup();
      }
      if (!copy.ok) throw new Error(`сначала нужна копия списка. ${copy.text}`);
    }
    for (let i = 0; ; i++) {
      const mine = await absorb(got);
      if (!mine.need) break;
      if (i >= 4) throw new Error("другой компьютер меняет список прямо сейчас");
      const r = await ask(s, { base: got.rev }, await gzip(JSON.stringify(mine.state)));
      if (!r.conflict) {
        await patchMeta({ rev: r.rev, clean: true });
        break;
      }
      got = r;
    }
    await patchMeta({ at: Date.now(), err: "" });
    await cancelSpare();
    return { ok: true };
  } catch (e) {
    const err = String((e && e.message) || e);
    await patchMeta({ err });
    await syncSoon(RETRY);
    return { err };
  } finally {
    clearInterval(keep);
  }
}

let running = null;
let last = 0;
/** Обмен; два одновременных вызова — один обмен. gap — не чаще, чем раз в столько мс. */
export function syncNow(gap = 0) {
  if (running) return running;
  if (gap && Date.now() - last < gap) return Promise.resolve({ skip: "recent" });
  last = Date.now();
  running = navigator.locks
    .request("tc-sync", exchange)
    .catch((e) => ({ err: String((e && e.message) || e) }))
    .finally(() => (running = null));
  return running;
}

/** Будильники: полчаса — забрать изменения с другого компьютера, даже если здесь ничего не меняли. */
export async function scheduleSync(on) {
  if (!on) {
    await chrome.alarms.clear(EVERY);
    await chrome.alarms.clear(SYNC_ALARM);
  } else if (!(await chrome.alarms.get(EVERY))) await chrome.alarms.create(EVERY, { periodInMinutes: 30, delayInMinutes: 1 });
}
export const isSyncAlarm = (name) => name === EVERY || name === SYNC_ALARM;
