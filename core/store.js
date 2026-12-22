// Хранилище списка: chrome.storage.local (unlimitedStorage).
//   it:<id> — каждая собранная ссылка отдельно (см. makeItem): изменение одной ссылки
//             не перезаписывает весь список (важно при тысячах ссылок)
//   order   — порядок ссылок [id, …] (новые — сверху)
//   folders — свои папки [{id, name}]
//   settings — адрес бота, секрет, тема, масштаб
//   syncState, syncMeta, syncDirty — общий список на нескольких компьютерах (см. sync.js)
// Все записи — через update(): прочитать → изменить → записать только изменившееся.
// Старый формат (весь список одним ключом items) переносится при первой записи.

import { normalizeUrl, collectable, recognize, kindFromOgType, kindMeta, KINDS } from "./url.js";
import { clip } from "./format.js";
import { noteChanges } from "./sync-core.js";

const area = () => chrome.storage.local;

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/** Новая запись из вкладки (tab) и того, что успели прочитать со страницы (grab). */
export function makeItem(tab, grab = {}, now = Date.now(), batch = null) {
  let r = recognize(tab.url);
  // сайт без своего распознавания: тип — по og:type страницы (статья, видео, товар…)
  if (r.kind === "page" && grab.ogType) r = { ...r, ...kindMeta(kindFromOgType(grab.ogType)) };
  const desc = (grab.description || "").trim();
  const known = r.provider && r.provider !== "page";
  const search = r.kind === "search" && r.ref;
  const yt = r.provider === "youtube";
  let title = grab.title || tab.title || tab.url;
  if (yt) title = title.replace(/^\(\d+\+?\)\s*/, "").replace(/ - YouTube$/, "") || title; // «(3) Видео - YouTube» — без счётчика и хвоста
  return {
    id: uid(),
    url: tab.url,
    nkey: normalizeUrl(tab.url),
    title: clip(search ? `«${search.q}»` : title, 300),
    favicon: tab.favIconUrl && /^https?:|^data:image\//.test(tab.favIconUrl) ? tab.favIconUrl : "",
    site: r.site,
    siteName: grab.siteName || "",
    provider: r.provider,
    ref: r.ref,
    kind: r.kind,
    icon: r.icon,
    kindLabel: r.kindLabel,
    kindLocked: r.kind !== "page",
    meta: search ? `Поиск в ${search.engine}` : "",
    description: clip(desc, 600),
    image: grab.image && /^https:\/\//.test(grab.image) ? grab.image : yt ? `https://i.ytimg.com/vi/${r.ref.id}/hqdefault.jpg` : "",
    scrollY: Math.max(0, Math.round(grab.scrollY || 0)),
    folder: null,
    addedAt: now,
    batch, // время сбора: всё, что собрано за один раз, — с одним значением («По сборам»)
    sentAt: null,
    sentCategory: "",
    // известные сайты — уточняем через API; остальные — если страница не отдала описания
    enrich: (known || !desc) && !search && /^https?:/.test(tab.url) ? "pending" : "done",
  };
}

const IT = "it:";
export const isItemKey = (k) => k === "order" || k.startsWith(IT) || k === "items";

async function readAll() {
  // только нужное: порядок, папки, настройки — и сами ссылки по порядку (без чтения всей базы)
  const head = await area().get(["order", "folders", "settings", "items", "syncMeta", "syncDirty"]);
  let items;
  let all = head;
  if (Array.isArray(head.order)) {
    const got = head.order.length ? await area().get(head.order.map((id) => IT + id)) : {};
    items = head.order.map((id) => got[IT + id]).filter(Boolean);
  } else items = Array.isArray(head.items) ? head.items : []; // старый формат
  return { all, d: { items, folders: head.folders || [], settings: head.settings || {} } };
}

/**
 * Ссылки, у которых нет места в порядке, — это удалённые, чей ключ не успел стереться
 * (браузер закрыли посреди удаления): новые ссылки всегда пишутся одним set вместе с order.
 * Убираем их и старый ключ items, оставшийся после переноса. Раз за запуск страницы.
 */
export function cleanOrphans() {
  return navigator.locks.request("tc-store", async () => {
    // только ключи, без самих записей (getKeys — Chrome 130+; иначе читаем всё)
    const keys = typeof area().getKeys === "function" ? await area().getKeys() : Object.keys(await area().get(null));
    const { order } = await area().get("order");
    if (!Array.isArray(order)) return 0;
    const keep = new Set(order.map((id) => IT + id));
    const drop = keys.filter((k) => (k.startsWith(IT) && !keep.has(k)) || k === "items");
    if (drop.length) await area().remove(drop);
    return drop.length;
  });
}

export async function load() {
  return (await readAll()).d;
}

/**
 * Правила склейки менялись (0.3.2): у старых записей ключ пересчитываем один раз,
 * иначе та же ссылка, собранная снова, не узнаётся как уже собранная.
 */
const KEYS_VERSION = 4; // 4: новые сайты (AniLibria, MangaLib, Webtoons, Rutube, hh.ru, Ozon)
export async function migrateKeys() {
  if (((await loadSettings()).keysVersion || 0) >= KEYS_VERSION) return 0; // без чтения всей базы
  return update(async (d) => {
    if ((d.settings.keysVersion || 0) >= KEYS_VERSION) return 0;
    let n = 0;
    for (const it of d.items) {
      const k = normalizeUrl(it.url);
      if (k !== it.nkey) {
        it.nkey = k;
        n++;
      }
      // сайт, который раньше был «просто страницей», теперь распознаётся: тип и описание — заново
      const r = recognize(it.url);
      if (r.provider && r.provider !== "page" && (!it.provider || it.provider === "page")) {
        Object.assign(it, { provider: r.provider, ref: r.ref, kind: r.kind, icon: r.icon, kindLabel: r.kindLabel, kindLocked: true });
        if (r.kind !== "search") it.enrich = "pending";
        n++;
      }
    }
    // зеркала и регионы (spb.hh.ru и hh.ru, anilibria.top и .wtf) теперь дают один ключ — склеиваем,
    // как при сборе: остаётся верхняя запись, пустые поля и отметки дополняются из нижней
    const byKey = new Map();
    d.items = d.items.filter((it) => {
      const old = byKey.get(it.nkey);
      if (!old) {
        byKey.set(it.nkey, it);
        return true;
      }
      for (const k of ["description", "image", "favicon", "siteName", "meta", "mark", "folder", "sentCategory"]) if (!old[k] && it[k]) old[k] = it[k];
      if ((it.sentAt || 0) > (old.sentAt || 0)) old.sentAt = it.sentAt;
      if (old.enrich === "pending" && it.enrich === "done" && it.description) old.enrich = "done";
      if (old.enrich === "failed" && old.description && (!old.provider || old.provider === "page")) old.enrich = "done";
      n++;
      return false;
    });
    d.settings.keysVersion = KEYS_VERSION;
    return n;
  });
}

/** Только настройки — без чтения всего списка. */
export async function loadSettings() {
  return (await area().get("settings")).settings || {};
}

/**
 * Изменения по одному: прочитать → изменить → записать. Замок navigator.locks общий для
 * фона и всех страниц расширения — иначе страница (уточнение описаний) и фон (сбор из меню
 * значка) затирали бы записи друг друга. Пишутся только изменившиеся ссылки.
 * Заодно — журнал «что и когда менялось» для обмена с другим компьютером (одной записью со списком);
 * quiet — пишет сам обмен, это не ваши правки. fn(d, extra, all): extra — что записать ещё.
 */
export function update(fn, { quiet = false } = {}) {
  return navigator.locks.request("tc-store", async () => {
    const { all, d } = await readAll();
    const legacy = !Array.isArray(all.order);
    const before = new Map(d.items.map((it) => [it.id, JSON.stringify(it)]));
    const foldersBefore = JSON.stringify(d.folders);
    const settingsBefore = JSON.stringify(d.settings);
    const extra = {};
    const res = await fn(d, extra, all);

    const set = {};
    const ids = [];
    for (const it of d.items) {
      ids.push(it.id);
      const j = JSON.stringify(it);
      if (legacy || before.get(it.id) !== j) set[IT + it.id] = it;
    }
    const keep = new Set(ids);
    const drop = [...before.keys()].filter((id) => !keep.has(id)).map((id) => IT + id);
    if (legacy || ids.length !== before.size || ids.some((id, i) => id !== (all.order || [])[i])) set.order = ids;
    if (JSON.stringify(d.folders) !== foldersBefore || legacy) set.folders = d.folders;
    if (JSON.stringify(d.settings) !== settingsBefore) set.settings = d.settings;
    if (!quiet && all.syncMeta && all.syncMeta.ready) {
      const pairs = d.items.filter((it) => IT + it.id in set).map((it) => [before.has(it.id) ? JSON.parse(before.get(it.id)) : null, it]);
      for (const [id, j] of before) if (!keep.has(id)) pairs.push([JSON.parse(j), null]);
      if (pairs.length || set.folders) {
        set.syncDirty = noteChanges(all.syncDirty, pairs, JSON.parse(foldersBefore), d.folders, Date.now());
        if (d.settings.sync !== false) void syncSoon();
      }
    }
    Object.assign(set, extra);
    if (Object.keys(set).length) await area().set(set);
    // старый ключ и удалённые ссылки убираем только после того, как новое записалось
    if ("items" in all && (legacy || Array.isArray(all.order))) drop.push("items");
    if (drop.length) await area().remove(drop.filter((k) => k !== IT + "undefined"));
    return res;
  });
}

export const SYNC_ALARM = "tc-sync-soon";
/** Обмен с другим компьютером — не позже чем через ms (будильник, который сработает раньше, не отодвигаем). */
export async function syncSoon(ms = 60000) {
  try {
    const when = Date.now() + ms;
    const cur = await chrome.alarms.get(SYNC_ALARM);
    if (!cur || cur.scheduledTime > when) await chrome.alarms.create(SYNC_ALARM, { when });
  } catch (e) {
    /* обменяемся по получасовому будильнику */
  }
}

/** Добавить записи, склеивая дубли по nkey. Возвращает {added, merged}. */
export function addItems(newItems) {
  return update((d) => {
    const byKey = new Map(d.items.map((it) => [it.nkey, it]));
    let added = 0;
    let merged = 0;
    const fresh = [];
    for (const it of newItems) {
      const old = byKey.get(it.nkey);
      if (old) {
        merged++;
        // дубль: оставляем старую запись на её месте, дополняем пустые поля
        for (const k of ["description", "image", "favicon", "siteName"]) if (!old[k] && it[k]) old[k] = it[k];
        if (it.scrollY) old.scrollY = it.scrollY;
        continue;
      }
      byKey.set(it.nkey, it);
      fresh.push(it);
      added++;
    }
    d.items = fresh.concat(d.items);
    return { added, merged, ids: fresh.map((it) => it.id) };
  });
}

export function patchItems(ids, patch) {
  const set = new Set(ids);
  return update((d) => {
    for (const it of d.items) if (set.has(it.id)) Object.assign(it, typeof patch === "function" ? patch(it) : patch);
  });
}

/** Удалить; возвращает удалённые записи с их местами (для «Вернуть»). */
export function removeItems(ids) {
  const set = new Set(ids);
  return update((d) => {
    const removed = [];
    d.items.forEach((it, i) => set.has(it.id) && removed.push({ it, i }));
    d.items = d.items.filter((it) => !set.has(it.id));
    return removed;
  });
}

export function restoreItems(removed) {
  return update((d) => {
    const keys = new Set(d.items.map((it) => it.nkey));
    for (const { it, i } of removed.slice().sort((a, b) => a.i - b.i)) {
      if (keys.has(it.nkey)) continue;
      d.items.splice(Math.min(i, d.items.length), 0, it);
    }
  });
}

/** Настройки — отдельной записью (без чтения всего списка: щелчок «Плитки/Список» не тормозит). */
export function saveSettings(patch) {
  return navigator.locks.request("tc-store", async () => {
    const settings = (await area().get("settings")).settings || {};
    await area().set({ settings: { ...settings, ...patch } });
  });
}

export function addFolder(name) {
  return update((d) => {
    const f = { id: uid(), name: name.trim().slice(0, 60) };
    d.folders.push(f);
    return f;
  });
}

export function renameFolder(id, name) {
  return update((d) => {
    const f = d.folders.find((x) => x.id === id);
    if (f) f.name = name.trim().slice(0, 60);
  });
}

/** Папку удаляем, ссылки из неё остаются в списке (без папки). */
export function deleteFolder(id) {
  return update((d) => {
    d.folders = d.folders.filter((x) => x.id !== id);
    for (const it of d.items) if (it.folder === id) it.folder = null;
  });
}

/** Резервная копия и восстановление (слиянием, без потери текущих записей). */
export async function exportData() {
  const { items, folders } = await load();
  return { app: "tab-collector", version: 1, savedAt: new Date().toISOString(), items, folders };
}

export function importData(data) {
  return update((d) => {
    if (!data || !Array.isArray(data.items)) throw new Error("Это не копия списка вкладок");
    const keys = new Set(d.items.map((it) => it.nkey));
    const folderIds = new Set(d.folders.map((f) => f.id));
    for (const f of data.folders || []) {
      if (!f || typeof f.id !== "string" || !/^[\w-]{1,60}$/.test(f.id) || typeof f.name !== "string" || !f.name.trim() || folderIds.has(f.id)) continue;
      d.folders.push({ id: f.id, name: f.name.slice(0, 60) });
      folderIds.add(f.id);
    }
    const ids = new Set(d.items.map((it) => it.id));
    let added = 0;
    for (const raw of data.items) {
      // из файла берём только то, что можно собрать (веб-адреса, файлы с диска), и пересобираем запись по полям — чужой HTML не пройдёт
      if (!raw || typeof raw.url !== "string" || !collectable(raw.url)) continue;
      const key = normalizeUrl(raw.url);
      if (keys.has(key)) continue;
      const it = makeItem({ url: raw.url, title: String(raw.title || ""), favIconUrl: String(raw.favicon || "") }, {}, Number(raw.addedAt) || Date.now());
      for (const k of ["title", "meta", "description", "siteName", "sentCategory"]) if (typeof raw[k] === "string" && raw[k]) it[k] = raw[k].slice(0, k === "title" ? 300 : 600);
      // тип, найденный по og:type (статья, видео…), распознаванием по адресу не восстановить
      if (it.kind === "page" && typeof raw.kind === "string" && raw.kind !== "page" && KINDS[raw.kind]) Object.assign(it, kindMeta(raw.kind), { kindLocked: true });
      if (Number(raw.scrollY) > 0) it.scrollY = Math.round(Number(raw.scrollY));
      if (typeof raw.image === "string" && /^https:\/\//.test(raw.image)) it.image = raw.image;
      if (raw.sentAt) it.sentAt = Number(raw.sentAt) || null;
      if (["want", "doing", "done"].includes(raw.mark)) it.mark = raw.mark; // отметки «хочу / смотрю / готово»
      if (Number(raw.batch) > 0) it.batch = Number(raw.batch); // «По сборам» после восстановления — как было
      if (typeof raw.folder === "string" && folderIds.has(raw.folder)) it.folder = raw.folder;
      if (raw.enrich === "done") it.enrich = "done";
      if (typeof raw.id === "string" && /^[\w-]{4,40}$/.test(raw.id) && !ids.has(raw.id)) it.id = raw.id;
      ids.add(it.id);
      keys.add(key);
      d.items.push(it);
      added++;
    }
    return added;
  });
}
