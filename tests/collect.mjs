// Закрытие вкладок на подменённом chrome.tabs. Подмена ведёт себя как Chrome: remove([...]) закрывает
// по порядку и прерывается на первой несуществующей, а на странице с «Покинуть сайт?» не отвечает вовсе.
import assert from "node:assert/strict";

let tabs = [];
let onRemove = null;
const asks = new Set();
globalThis.chrome = {
  tabs: {
    query: async () => structuredClone(tabs),
    get: async (id) => tabs.find((t) => t.id === id) || Promise.reject(new Error("нет вкладки")),
    remove: async (ids) => {
      let hang = false;
      for (const id of [].concat(ids)) {
        if (onRemove) onRemove(id);
        if (!tabs.some((t) => t.id === id)) throw new Error(`No tab with id: ${id}`);
        if (asks.has(id)) hang = true;
        else tabs = tabs.filter((t) => t.id !== id);
      }
      if (hang) await new Promise(() => {});
    },
  },
  scripting: { executeScript: async ({ func }) => [{ frameId: 0, result: func.name === "readPage" ? (page ? func() : {}) : { draft: false, y: 7 } }] },
  storage: {
    local: {
      get: async (keys) => structuredClone(Object.fromEntries([].concat(keys).filter((k) => k in mem).map((k) => [k, mem[k]]))),
      set: async (o) => void Object.assign(mem, structuredClone(o)),
      remove: async (keys) => void [].concat(keys).forEach((k) => delete mem[k]),
    },
  },
};
const mem = {};
Object.defineProperty(globalThis, "navigator", { value: { locks: { request: async (_, fn) => fn() } }, configurable: true });
// страница, внутри которой выполняется readPage: метатеги, адрес сейчас и адрес, с которым она загрузилась
let page = null;
function setPage({ title, meta, now, loaded }) {
  page = true;
  globalThis.document = { title, querySelector: (s) => { const m = s.match(/="([^"]+)"/); return m && m[1] in meta ? { getAttribute: () => meta[m[1]] } : null; } };
  globalThis.location = Object.assign(new URL(now), {});
  globalThis.window = { scrollY: 5 };
  globalThis.performance.getEntriesByType = () => [{ name: loaded }];
}
const { removeTabs, closeTabs, collectTabs, grab } = await import("../core/collect.js");
const make = (n) => (tabs = Array.from({ length: n }, (_, i) => ({ id: i + 1, url: `https://s.ru/${i + 1}`, windowId: 1, index: i, active: false, status: "complete" })));

let ok = 0;
let fail = 0;
async function t(name, fn) {
  onRemove = null;
  page = null;
  asks.clear();
  try {
    await fn();
    ok++;
  } catch (e) {
    fail++;
    console.log(`FAIL ${name}\n  ${e.message}`);
  }
}

await t("обычное закрытие, больше одной пачки", async () => {
  const list = structuredClone(make(120));
  const r = await closeTabs(list);
  assert.equal(r.closed.length, 120);
  assert.equal(tabs.length, 0);
  assert.deepEqual(r.closed[1], { url: "https://s.ru/2", windowId: 1, index: 1, scrollY: 7 });
});
await t("одну закрыли сами посреди пачки — остальные закрываются и все попадают в «Вернуть»", async () => {
  const list = structuredClone(make(4));
  onRemove = (id) => {
    if (id === 1) tabs = tabs.filter((x) => x.id !== 3);
  };
  const r = await closeTabs(list);
  assert.equal(tabs.length, 0);
  assert.equal(r.closed.length, 4);
});
await t("«Покинуть сайт?» — не зависаем, остальные закрыты, эта названа", async () => {
  const list = structuredClone(make(5));
  asks.add(2);
  const from = Date.now();
  const r = await closeTabs(list);
  assert.ok(Date.now() - from < 5000);
  assert.equal(r.stuck, 1);
  assert.deepEqual(r.closed.map((x) => x.index), [0, 2, 3, 4]);
});
await t("закрывать нечего", async () => {
  make(1);
  assert.equal((await removeTabs([])).size, 0);
  assert.equal(tabs.length, 1);
});

await t("сбор: «Вернуть» знает прежние окна и места, оставленная открытой туда не попадает", async () => {
  const list = make(4);
  list[2].windowId = 2;
  list[2].index = 5;
  asks.add(4);
  const r = await collectTabs(structuredClone(list));
  assert.deepEqual(r.closed.map((x) => [x.url, x.windowId, x.index]), [["https://s.ru/1", 1, 0], ["https://s.ru/2", 1, 1], ["https://s.ru/3", 2, 5]]);
  assert.equal(r.items.length, 3);
  assert.equal(r.stuck, 1);
});
await t("переход внутри сайта: метатеги прошлой страницы не берём", async () => {
  const yt = (v) => `https://www.youtube.com/watch?v=${v}`;
  const meta = { "og:title": "Первое видео", "og:description": "про первое", "og:image": "https://x/1.jpg", "og:url": yt("AAAAAAAAAAA"), "og:site_name": "YouTube" };
  const read = (o) => (setPage({ meta, ...o }), grab({ id: 1, url: o.now, status: "complete" }));
  const second = await read({ title: "(3) Второе видео - YouTube", loaded: yt("AAAAAAAAAAA"), now: yt("BBBBBBBBBBB") });
  assert.deepEqual([second.title, second.description, second.image, second.siteName], ["(3) Второе видео - YouTube", "", "", "YouTube"]);
  // та же страница, только с перемоткой или якорем — метатеги её
  assert.equal((await read({ title: "Первое видео - YouTube", loaded: yt("AAAAAAAAAAA"), now: `${yt("AAAAAAAAAAA")}&t=90` })).description, "про первое");
  assert.equal((await read({ title: "Другое", loaded: "https://a.ru/1", now: "https://a.ru/1#top" })).title, "Первое видео");
  // сайт обновил метатеги при переходе — они годятся
  assert.equal((await read({ title: "Первое видео — Сайт", loaded: "https://a.ru/", now: "https://a.ru/v/1" })).description, "про первое");
});

console.log(`${ok} OK, ${fail} FAIL (закрытие вкладок)`);
process.exit(fail ? 1 : 0);
