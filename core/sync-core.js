// Общий список на нескольких компьютерах — чистая логика без chrome.*, проверяется в node.
// Обмен с ботом — sync.js.
//
// Общее состояние (его хранит бот, и копия есть у каждого компьютера):
//   { v: 1,
//     items:   { адрес-ключ: { i, a, b, m, c, f, fm, k, km, st, sc } — ссылка | { o } — убрана },
//     ord:     [адрес-ключ…] — порядок списка,
//     folders: { id: { m, n } — папка | { o, to? } — удалена (to — слита с такой же папкой) } }
//   i / o — когда ссылка появилась / убрана; a, b — дата и сбор, как в списке;
//   c — сама запись (название, описание…), m — когда она менялась; f, fm — папка; k, km — отметка;
//   st, sc — когда и в какую папку бота отправлена. Всё в мс по часам компьютера.
//
// Номера (id) ссылок на компьютерах разные, поэтому ссылки узнаём по адресу-ключу (normalizeUrl).
// Сливаем поштучно и по частям: описание, папка и отметка побеждают каждая по своему времени —
// отметили на одном компьютере, переложили в папку на другом — останется и то и другое. «Убрана»
// хранится отметкой — иначе ссылка возвращалась бы с другого компьютера.

import { KINDS, normalizeUrl, recognize } from "./url.js";
import { MARKS } from "./marks.js";

const KEEP_GONE = 180 * 24 * 3600 * 1000; // отметки «убрана» — полгода
const FOLDER_ID = /^[\w-]{1,60}$/;
const num = (x) => Math.max(0, Math.floor(Number(x) || 0));
const str = (x, n) => (typeof x === "string" ? x.slice(0, n) : "");
const own = (o, k) => (o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
const obj = (x) => (x && typeof x === "object" && !Array.isArray(x) ? x : {});

export const emptyState = () => ({ v: 1, items: {}, ord: [], folders: {} });

/** Одинаковы ли значения (порядок ключей не важен). */
export function same(a, b) {
  const flat = (v) => (Array.isArray(v) ? v.map(flat) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, flat(v[k])])) : v);
  return JSON.stringify(flat(a)) === JSON.stringify(flat(b));
}

/** Файлы с диска на другом компьютере не откроются — такие ссылки остаются только здесь. */
export function syncable(url) {
  return typeof url === "string" && url.length <= 8000 && /^https?:\/\//i.test(url) && URL.canParse(url);
}

/** Сама запись — только проверенные поля. Значки «data:…» не пересылаем: они тяжёлые, а Chrome найдёт свой. */
function content(x) {
  return {
    url: x.url,
    title: str(x.title, 300),
    favicon: /^https?:/.test(x.favicon || "") ? str(x.favicon, 2048) : "",
    siteName: str(x.siteName, 200),
    kind: own(KINDS, x.kind) ? x.kind : "page",
    icon: str(x.icon, 16),
    kindLabel: str(x.kindLabel, 60),
    kindLocked: !!x.kindLocked,
    meta: str(x.meta, 600),
    description: str(x.description, 600),
    image: /^https:\/\//.test(x.image || "") ? str(x.image, 2048) : "",
    scrollY: num(x.scrollY),
    enrich: ["pending", "failed"].includes(x.enrich) ? x.enrich : "done",
  };
}
const markOf = (x) => (MARKS.includes(x) ? x : "");

/** Чужое состояние — только то, что понимаем; негодное целиком — null. */
export function cleanState(s) {
  if (!s || typeof s !== "object" || s.v !== 1 || !s.items || typeof s.items !== "object" || Array.isArray(s.items)) return null;
  const out = emptyState();
  const now = new Map(); // ключ у бота → ключ по здешним правилам (версии расширения могут отличаться)
  for (const [k, r] of Object.entries(s.items)) {
    if (!r || typeof r !== "object") continue;
    let key = k;
    let rec = null;
    if (num(r.i) && syncable(r.c?.url)) {
      key = normalizeUrl(r.c.url);
      rec = { i: num(r.i), a: num(r.a), b: num(r.b), m: num(r.m), c: content(r.c), f: FOLDER_ID.test(r.f || "") ? r.f : "", fm: num(r.fm), k: markOf(r.k), km: num(r.km), st: num(r.st), sc: str(r.sc, 200) };
    } else if (num(r.o)) rec = { o: num(r.o) };
    if (!rec) continue;
    now.set(k, key);
    out.items[key] = mergeRec(rec, own(out.items, key));
  }
  const seen = new Set();
  const put = (key) => {
    if (seen.has(key) || !own(out.items, key)?.i) return;
    seen.add(key);
    out.ord.push(key);
  };
  for (const k of Array.isArray(s.ord) ? s.ord : []) if (now.has(k)) put(now.get(k));
  for (const key of Object.keys(out.items)) put(key);
  for (const [id, r] of Object.entries(obj(s.folders))) {
    if (!FOLDER_ID.test(id) || !r) continue;
    const name = str(r.n, 60).trim();
    if (num(r.m) && name) out.folders[id] = { m: num(r.m), n: name };
    else if (num(r.o)) out.folders[id] = { o: num(r.o), ...(FOLDER_ID.test(r.to || "") ? { to: r.to } : {}) };
  }
  return out;
}

/**
 * Что изменилось при записи в хранилище — в журнал: { e, m, f, k: { адрес-ключ: когда }, d: { id папки: когда } }.
 * e — появилась или убрана, m — запись, f — папка, k — отметка. pairs — [было | null, стало | null].
 */
export function noteChanges(dirty, pairs, was, is, now) {
  const d = { e: { ...dirty?.e }, m: { ...dirty?.m }, f: { ...dirty?.f }, k: { ...dirty?.k }, d: { ...dirty?.d } };
  for (const [a, b] of pairs) {
    const url = (b || a).url;
    if (!syncable(url)) continue;
    const key = normalizeUrl(url);
    if (!a || !b) d.e[key] = now;
    if (a && b && !same(content(a), content(b))) d.m[key] = now;
    if (a && b && (a.folder || "") !== (b.folder || "")) d.f[key] = now;
    if (a && b && markOf(a.mark) !== markOf(b.mark)) d.k[key] = now;
  }
  const before = new Map(was.map((f) => [f.id, f.name]));
  const after = new Map(is.map((f) => [f.id, f.name]));
  for (const id of new Set([...before.keys(), ...after.keys()])) if (before.get(id) !== after.get(id)) d.d[id] = now;
  return d;
}

/** Ссылки по ключам; то, что не пересылается (файлы с диска, лишняя копия), — под ключом «#id». */
function keyed(items) {
  const out = new Map();
  for (const it of items) {
    const key = syncable(it.url) ? normalizeUrl(it.url) : "";
    out.set(key && !out.has(key) ? key : `#${it.id}`, it);
  }
  return out;
}

/**
 * Состояние этого компьютера: прошлое общее (prev) + то, что с тех пор изменилось здесь.
 * prev = null — первый обмен: времена берём из самих записей, а не «сейчас».
 */
export function stamp(prev, { items, folders }, dirty, now) {
  const first = !prev;
  const old = prev || emptyState();
  const out = { v: 1, items: { ...old.items }, ord: [], folders: { ...old.folders } };
  const live = new Set();
  for (const f of folders) {
    const name = str(f.name, 60).trim();
    if (!FOLDER_ID.test(f.id || "") || !name) continue;
    live.add(f.id);
    const was = own(old.folders, f.id);
    const at = num(own(dirty?.d, f.id)) || now;
    out.folders[f.id] = was?.m && was.n === name ? was : { m: first ? 1 : Math.max(at, num(was?.m || was?.o) + 1), n: name };
  }
  for (const [id, r] of Object.entries(old.folders)) if (r.m && !live.has(id)) out.folders[id] = { o: Math.max(num(own(dirty?.d, id)) || now, r.m + 1) };

  const here = new Set();
  for (const [key, it] of keyed(items)) {
    if (key[0] === "#") continue;
    here.add(key);
    out.ord.push(key);
    const was = own(old.items, key);
    const c = content(it);
    const f = live.has(it.folder) ? it.folder : "";
    const k = markOf(it.mark);
    const added = num(it.addedAt);
    const rec = { i: 0, a: added, b: num(it.batch), m: 0, c, f, fm: 0, k, km: 0, st: num(it.sentAt), sc: str(it.sentCategory, 200) };
    const at = (part) => num(own(dirty?.[part], key));
    if (!was?.i) {
      rec.i = first ? added || 1 : Math.max(at("e") || now, num(was?.o) + 1);
      // первый обмен: ещё не уточнённая запись уступает уже уточнённой на другом компьютере
      rec.m = first ? (c.enrich === "done" ? rec.i : 1) : Math.max(at("m"), rec.i);
      if (f) rec.fm = Math.max(at("f"), rec.i);
      if (k) rec.km = Math.max(at("k"), rec.i);
    } else {
      rec.i = Math.max(was.i, at("e")); // убрали и добавили снова
      rec.m = same(c, was.c) ? was.m : Math.max(at("m") || now, was.m + 1);
      rec.fm = f === was.f ? was.fm : Math.max(at("f") || now, was.fm + 1);
      rec.km = k === was.k ? was.km : Math.max(at("k") || now, was.km + 1);
    }
    out.items[key] = rec;
  }
  for (const [key, r] of Object.entries(old.items)) if (r.i && !here.has(key)) out.items[key] = { o: Math.max(num(own(dirty?.e, key)) || now, r.i + 1) };
  return out;
}

/** Первый обмен ничего не удаляет: ссылка есть здесь, а там её когда-то убрали — остаётся. */
export function reviveFirst(mine, remote) {
  const out = { ...mine, items: { ...mine.items }, folders: { ...mine.folders } };
  for (const [key, r] of Object.entries(mine.items)) {
    const gone = num(own(remote.items, key)?.o);
    if (r.i && gone >= r.i) out.items[key] = { ...r, i: gone + 1 };
  }
  for (const [id, r] of Object.entries(mine.folders)) {
    const w = own(remote.folders, id);
    if (r.m && w && !w.to && num(w.o) >= r.m) out.folders[id] = { ...r, m: w.o + 1 };
  }
  return out;
}

const FILL = ["description", "image", "favicon", "siteName", "meta"];

function mergeRec(a, b) {
  if (!a || !b) return a || b;
  if (!a.i || !b.i) {
    const live = a.i ? a : b.i ? b : null;
    if (!live) return a.o > b.o ? a : b;
    const gone = live === a ? b : a;
    return live.i > gone.o ? live : gone;
  }
  // поровну — как в общем (b): иначе два компьютера без конца перебивали бы друг друга
  const [x, y] = a.m > b.m ? [a, b] : [b, a];
  const c = { ...x.c };
  for (const k of FILL) if (!c[k] && y.c[k]) c[k] = y.c[k];
  const f = a.fm > b.fm ? a : b;
  const k = a.km > b.km ? a : b;
  const s = a.st > b.st ? a : b;
  const d = a.a && a.a < b.a ? a : b; // дата в списке — та, что раньше
  return { i: Math.max(a.i, b.i), a: d.a, b: d.b, m: x.m, c, f: f.f, fm: f.fm, k: k.k, km: k.km, st: s.st, sc: s.sc };
}

// порядок main; чего в нём нет — сразу за тем, за чем оно стоит в other
function mergeOrder(main, other, live) {
  const inMain = new Set(main);
  const after = new Map();
  let anchor = null;
  for (const id of other) {
    if (inMain.has(id)) anchor = id;
    else if (live.has(id)) after.has(anchor) ? after.get(anchor).push(id) : after.set(anchor, [id]);
  }
  const out = after.get(null) || [];
  for (const id of main) {
    if (live.has(id)) out.push(id);
    for (const x of after.get(id) || []) out.push(x);
  }
  return out;
}

function mergeFolders(a, b) {
  const out = {};
  for (const id of new Set([...Object.keys(b), ...Object.keys(a)])) {
    const x = own(a, id);
    const y = own(b, id);
    if (!x || !y) out[id] = x || y;
    else if (x.m && y.m) out[id] = x.m > y.m ? x : y;
    else if (!x.m && !y.m) out[id] = x.to && !y.to ? x : y.to && !x.to ? y : x.o > y.o ? x : y;
    else {
      const [l, g] = x.m ? [x, y] : [y, x];
      out[id] = l.m > g.o ? l : g;
    }
  }
  // папку с одним именем завели на обоих компьютерах до обмена — это одна папка
  const name = (r) => r.n.trim().toLowerCase();
  const mine = new Map();
  for (const [id, r] of Object.entries(a)) if (r.m && !own(b, id)) mine.set(name(r), id);
  for (const [id, r] of Object.entries(b)) {
    const twin = r.m && !own(a, id) ? mine.get(name(r)) : null;
    if (!twin) continue;
    mine.delete(name(r));
    const [keep, drop] = twin < id ? [twin, id] : [id, twin];
    out[drop] = { o: out[drop].m + 1, to: keep };
  }
  return out;
}

/** Слить своё состояние (a) с общим (b). */
export function merge(a, b) {
  const out = emptyState();
  out.folders = mergeFolders(a.folders, b.folders);
  const live = new Set();
  for (const key of new Set([...Object.keys(b.items), ...Object.keys(a.items)])) {
    const r = mergeRec(own(a.items, key), own(b.items, key));
    if (r.i) {
      live.add(key);
      let f = r.f;
      for (let n = 0; n < 10 && own(out.folders, f)?.to; n++) f = out.folders[f].to;
      if (!own(out.folders, f)?.m) f = ""; // папку удалили — ссылка остаётся без папки
      out.items[key] = f === r.f ? r : { ...r, f };
    } else out.items[key] = r;
  }
  out.ord = mergeOrder(b.ord, a.ord, live);
  return out;
}

/** Старые отметки «убрана» больше не нужны: все компьютеры о них давно знают. */
export function prune(s, now) {
  const fresh = (o) => Object.fromEntries(Object.entries(o).filter(([, r]) => !(r.o && r.o < now - KEEP_GONE)));
  return { ...s, items: fresh(s.items), folders: fresh(s.folders) };
}

/** Список и папки, какими они должны стать здесь. Свои номера ссылок и файлы с диска остаются как были. */
export function applyState(s, { items, folders }, uid) {
  const mine = keyed(items);
  const live = new Set([...s.ord, ...[...mine.keys()].filter((k) => k[0] === "#")]);
  const known = new Set(folders.map((f) => f.id));
  const nextFolders = [
    ...folders.filter((f) => own(s.folders, f.id)?.m).map((f) => (s.folders[f.id].n === f.name ? f : { ...f, name: s.folders[f.id].n })),
    ...Object.keys(s.folders).filter((id) => s.folders[id].m && !known.has(id)).sort().map((id) => ({ id, name: s.folders[id].n })),
  ];
  const nextItems = mergeOrder(s.ord, [...mine.keys()], live).map((key) => {
    const cur = mine.get(key);
    if (key[0] === "#") return cur;
    const r = s.items[key];
    const c = r.c;
    const next = { ...(cur || { id: uid() }), ...c, favicon: c.favicon || cur?.favicon || "", image: c.image || cur?.image || "" };
    if (!cur || cur.url !== c.url) {
      const w = recognize(c.url);
      Object.assign(next, { nkey: key, site: w.site, provider: w.provider, ref: w.ref });
    }
    Object.assign(next, { folder: r.f || null, addedAt: r.a || r.i, batch: r.b || null, sentAt: r.st || null, sentCategory: r.sc });
    if (r.k || next.mark) next.mark = r.k || null;
    return next;
  });
  return { items: nextItems, folders: nextFolders };
}
