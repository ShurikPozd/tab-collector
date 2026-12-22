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
  scripting: { executeScript: async () => [{ frameId: 0, result: { draft: false, y: 7 } }] },
};
const { removeTabs, closeTabs } = await import("../core/collect.js");
const make = (n) => (tabs = Array.from({ length: n }, (_, i) => ({ id: i + 1, url: `https://s.ru/${i + 1}`, windowId: 1, index: i, active: false, status: "complete" })));

let ok = 0;
let fail = 0;
async function t(name, fn) {
  onRemove = null;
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

console.log(`${ok} OK, ${fail} FAIL (закрытие вкладок)`);
process.exit(fail ? 1 : 0);
