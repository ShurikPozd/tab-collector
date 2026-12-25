// Общий список: настоящие store.js и sync.js, «компьютеры» — отдельные хранилища в памяти,
// бот — подмена fetch по контракту /api/ext-sync (have/base, 409, поле app в ответах).
import assert from "node:assert/strict";

let pc = null; // чьё хранилище сейчас видит chrome.storage
let clock = Date.UTC(2026, 11, 22);
Date.now = () => ++clock;
const newPc = (name) => ({ name, mem: { settings: { token: "t", baseUrl: "https://bot.test" } }, writes: 0, alarms: {} });
const SOON = "tc-sync-soon";
const events = [];
globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => structuredClone(keys == null ? pc.mem : Object.fromEntries([].concat(keys).filter((k) => k in pc.mem).map((k) => [k, pc.mem[k]]))),
      set: async (o) => (pc.writes++, void Object.assign(pc.mem, structuredClone(o))),
      remove: async (keys) => void [].concat(keys).forEach((k) => delete pc.mem[k]),
    },
  },
  alarms: {
    get: async (n) => pc.alarms[n],
    create: async (n, o) => void (pc.alarms[n] = { name: n, scheduledTime: o.when }),
    clear: async (n) => delete pc.alarms[n],
  },
  runtime: { getURL: (x) => `ext://${x}`, getManifest: () => ({ version: "1" }), getPlatformInfo: async () => ({}) },
};
const chains = new Map();
Object.defineProperty(globalThis, "navigator", {
  value: {
    locks: {
      request: (name, a, b) => {
        const fn = b || a;
        const run = (chains.get(name) || Promise.resolve()).then(() => fn({}), () => fn({}));
        chains.set(name, run.catch(() => {}));
        return run;
      },
    },
  },
  configurable: true,
});

const bot = { rev: "", data: "", n: 0, old: false, down: false, race: null, backups: 0 };
const json = (status, d) => new Response(JSON.stringify(d), { status });
globalThis.fetch = async (url, init = {}) => {
  if (url.startsWith("ext://")) return json(404, {});
  if (bot.down) throw new TypeError("Failed to fetch");
  const u = new URL(url);
  if (u.pathname === "/api/backup") return bot.backups++, events.push("копия"), json(200, { ok: true });
  const app = bot.old ? {} : { app: u.searchParams.get("app") };
  if (!u.searchParams.has("base")) {
    events.push("чтение");
    if (bot.old) return json(200, { ok: true, rev: "yt", state: Buffer.from("youtube").toString("base64") });
    return json(200, { ok: true, ...app, rev: bot.rev, ...(bot.rev && bot.rev !== u.searchParams.get("have") ? { state: bot.data } : {}) });
  }
  events.push("запись");
  if (bot.race) {
    const f = bot.race;
    bot.race = null;
    await f();
  }
  if (u.searchParams.get("base") !== bot.rev) return json(409, { error: "x", ...app, rev: bot.rev, ...(bot.rev ? { state: bot.data } : {}) });
  bot.data = Buffer.from(init.body).toString("base64");
  bot.rev = `r${++bot.n}`;
  return json(200, { ok: true, ...app, rev: bot.rev });
};

const S = await import("../core/store.js");
const { syncNow } = await import("../core/sync.js");
const { cleanState } = await import("../core/sync-core.js");

const on = async (p, fn) => {
  pc = p;
  return fn();
};
const sync = (p) => on(p, () => syncNow());
const add = (p, ...urls) => on(p, () => S.addItems(urls.map((u) => S.makeItem({ url: u.startsWith("file") ? u : `https://s.ru/${u}`, title: u }, { description: `о ${u}` }))));
const list = (p) => on(p, S.load);
const find = async (p, u) => (await list(p)).items.find((x) => x.url === (u.startsWith("file") ? u : `https://s.ru/${u}`));
const patch = async (p, u, x) => {
  const it = await find(p, u);
  return on(p, () => S.patchItems([it.id], x));
};
const del = async (p, ...us) => {
  const ids = await Promise.all(us.map(async (u) => (await find(p, u)).id));
  return on(p, () => S.removeItems(ids));
};
// что видно в списке: порядок, папка по имени, отметка, отправка, описание — без своих номеров
const view = async (p, all = false) => {
  const d = await list(p);
  const name = new Map(d.folders.map((f) => [f.id, f.name]));
  return d.items.filter((x) => all || !x.url.startsWith("file")).map((x) => [x.url.replace("https://s.ru/", ""), x.folder ? name.get(x.folder) || "?" : "", x.mark || "", x.sentAt || 0, x.description, x.addedAt].join("|"));
};
const urls = async (p) => (await view(p, true)).map((x) => x.split("|")[0]).join();
const reset = () => {
  Object.assign(bot, { rev: "", data: "", old: false, down: false, race: null, backups: 0 });
  events.length = 0;
  return [newPc("ПК"), newPc("Mac")];
};

let ok = 0;
let fail = 0;
async function t(name, fn) {
  try {
    await fn(...reset());
    ok++;
  } catch (e) {
    fail++;
    console.log(`FAIL ${name}\n  ${e.stack.split("\n").slice(0, 6).join("\n  ")}`);
  }
}

await t("первый обмен складывает списки, ничего не удаляет; до него — копия", async (A, B) => {
  await add(A, "a", "общая");
  await add(B, "b", "общая");
  await patch(A, "общая", { mark: "want" });
  const before = (await find(B, "общая")).id;
  assert.deepEqual(await sync(A), { ok: true });
  assert.deepEqual(events, ["чтение", "копия", "запись"]);
  await sync(B);
  await sync(A);
  assert.deepEqual(await view(A), await view(B));
  assert.equal((await list(A)).items.length, 3);
  assert.equal((await find(B, "общая")).mark, "want");
  assert.equal((await find(B, "общая")).id, before); // свои номера не меняются
  assert.equal(bot.backups, 2);
});
await t("удалённое исчезает и там и не возвращается; собрали снова — появляется", async (A, B) => {
  await add(A, "a", "b", "c");
  await sync(A);
  await sync(B);
  await del(B, "b");
  await sync(B);
  await sync(A);
  assert.equal(await urls(A), "a,c");
  await sync(B);
  await sync(A);
  assert.equal(await urls(B), "a,c");
  await add(A, "b");
  await sync(A);
  await sync(B);
  assert.equal(await urls(B), "b,a,c");
});
await t("«Вернуть» после того, как удаление уже ушло на другой компьютер", async (A, B) => {
  await add(A, "a", "b", "c");
  await sync(A);
  await sync(B);
  const removed = await del(A, "b");
  await sync(A);
  await sync(B);
  await on(A, () => S.restoreItems(removed));
  await sync(A);
  await sync(B);
  assert.equal(await urls(A), "a,b,c");
  assert.equal(await urls(B), "a,b,c");
});
await t("одновременная правка разного — остаётся всё, одного — побеждает поздняя", async (A, B) => {
  await add(A, "a");
  await sync(A);
  await sync(B);
  const f = await on(B, () => S.addFolder("Зима"));
  await patch(A, "a", { mark: "doing", sentAt: 777, sentCategory: "Кино" });
  await patch(B, "a", { folder: f.id });
  await patch(A, "a", { title: "раньше" });
  await patch(B, "a", { title: "позже" });
  await sync(B); // позже изменил, а обменялся раньше
  await sync(A);
  await sync(B);
  assert.deepEqual(await view(A), await view(B));
  const it = await find(A, "a");
  assert.deepEqual([it.title, it.mark, it.sentAt, it.sentCategory, (await list(A)).folders[0].name], ["позже", "doing", 777, "Кино", "Зима"]);
  assert.equal(it.folder, f.id);
});
await t("повтор без изменений — один запрос, хранилище не переписывается и бот не получает лишнего", async (A, B) => {
  await add(A, "a", "b");
  await sync(A);
  await sync(B);
  await sync(A);
  for (const p of [A, B, A, B]) {
    events.length = 0;
    const was = JSON.stringify(await list(p));
    await sync(p);
    assert.deepEqual(events, ["чтение"]);
    assert.equal(JSON.stringify(await list(p)), was);
  }
});
await t("пустой список на одной стороне: новый компьютер получает всё, а не стирает", async (A, B) => {
  await sync(B);
  assert.equal(bot.backups, 0);
  await add(A, "a", "b");
  await sync(A);
  await sync(B);
  assert.equal(await urls(B), "a,b");
  // хранилище Chrome потерялось (ключей нет вовсе) — список возвращается, а не удаляется везде
  for (const k of Object.keys(B.mem)) if (k === "order" || k.startsWith("it:")) delete B.mem[k];
  await sync(B);
  await sync(A);
  assert.equal(await urls(B), "a,b");
  assert.equal(await urls(A), "a,b");
  delete B.mem[`it:${(await find(B, "a")).id}`]; // пропала одна запись
  await sync(B);
  await sync(A);
  assert.equal(await urls(B), "a,b");
  assert.equal(await urls(A), "a,b");
  // а вот удалили всё сами — удалится и там
  await del(A, "a", "b");
  await sync(A);
  await sync(B);
  assert.equal(await urls(B), "");
});
await t("другой компьютер записал посреди обмена (409) — слили и повторили", async (A, B) => {
  await add(A, "a");
  await sync(A);
  await sync(B);
  await add(A, "x");
  await add(B, "y");
  bot.race = async () => {
    // пока шла запись с ПК, у бота уже список с Mac
    const st = cleanState(JSON.parse(await new Response(new Blob([Buffer.from(bot.data, "base64")]).stream().pipeThrough(new DecompressionStream("gzip"))).text()));
    const y = { ...structuredClone(st.items["s.ru/a"]), i: clock };
    y.c = { ...y.c, url: "https://s.ru/y", title: "y" };
    st.items["s.ru/y"] = y;
    st.ord.unshift("s.ru/y");
    bot.data = Buffer.from(await new Response(new Blob([JSON.stringify(st)]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer()).toString("base64");
    bot.rev = "mac";
  };
  assert.deepEqual(await sync(A), { ok: true });
  assert.equal((await urls(A)).split(",").sort().join(), "a,x,y");
  await sync(B);
  await sync(A);
  assert.deepEqual(await view(A), await view(B));
});
await t("бот перезапустился и вернулся к старому или пустому состоянию — ничего не пропало и не воскресло", async (A, B) => {
  await add(A, "a", "b");
  await sync(A);
  await sync(B);
  const old = { rev: bot.rev, data: bot.data };
  await del(B, "a");
  await add(B, "c");
  await sync(B);
  await sync(A);
  for (const back of [old, { rev: "", data: "" }]) {
    Object.assign(bot, back); // откат замечен при чтении
    await sync(A);
    await sync(B);
    assert.equal(await urls(A), "c,b");
    assert.equal(await urls(B), "c,b");
    await add(A, back.rev ? "d" : "e");
    bot.race = async () => void Object.assign(bot, back); // откат посреди обмена: 409, при пустом rev — без state
    assert.deepEqual(await sync(A), { ok: true });
    await sync(B);
    assert.equal(await urls(B), await urls(A));
    assert.equal((await list(B)).items.length, 3);
    await del(A, back.rev ? "d" : "e");
    await sync(A);
    await sync(B);
  }
});
await t("старый бот или нет связи — список не тронут, записи нет, ошибка понятная", async (A) => {
  await add(A, "a");
  const was = JSON.stringify(await list(A));
  bot.old = true;
  assert.match((await sync(A)).err, /пока не умеет/);
  assert.deepEqual(events, ["чтение"]);
  assert.match(A.mem.syncMeta.err, /пока не умеет/);
  assert.ok(!A.mem.syncMeta.ready);
  bot.old = false;
  bot.down = true;
  assert.match((await sync(A)).err, /нет связи/);
  assert.equal(JSON.stringify(await list(A)), was);
  bot.down = false;
  assert.deepEqual(await sync(A), { ok: true });
  assert.equal(A.mem.syncMeta.err, "");
});
await t("повтор назначен ещё до ответа бота (фон могут остановить), после удачи снят, после ошибки остаётся", async (A) => {
  await add(A, "a");
  let during = null;
  bot.race = async () => void (during = A.alarms[SOON]?.scheduledTime - clock);
  assert.deepEqual(await sync(A), { ok: true });
  assert.ok(during > 9 * 60000 && during <= 10 * 60000, `${during}`);
  assert.equal(A.alarms[SOON], undefined);
  bot.down = true;
  await sync(A);
  assert.ok(A.alarms[SOON]);
  bot.down = false;
  delete A.alarms[SOON];
  await add(A, "b");
  bot.race = () => add(A, "c"); // правка посреди обмена: её будильник (через минуту) снимать нельзя
  delete A.alarms[SOON];
  assert.deepEqual(await sync(A), { ok: true });
  assert.ok(A.alarms[SOON].scheduledTime - clock <= 60000);
  await sync(A);
  assert.equal((await list(A)).items.length, 3);
});
await t("правки при выключенном обмене помнят своё время: более поздняя с другого компьютера побеждает", async (A, B) => {
  await add(A, "a");
  await sync(A);
  await sync(B);
  await on(A, () => S.saveSettings({ sync: false }));
  delete A.alarms[SOON];
  await patch(A, "a", { mark: "want" });
  assert.equal(A.alarms[SOON], undefined);
  await patch(B, "a", { mark: "done" });
  await sync(B);
  await on(A, () => S.saveSettings({ sync: true }));
  await sync(A);
  await sync(B);
  assert.equal((await find(A, "a")).mark, "done");
  assert.equal((await find(B, "a")).mark, "done");
});
await t("выключено или нет секрета — к боту не ходим", async (A, B) => {
  A.mem.settings.sync = false;
  delete B.mem.settings.token;
  assert.deepEqual(await sync(A), { skip: "off" });
  assert.deepEqual(await sync(B), { skip: "setup" });
  assert.equal(events.length, 0);
});
await t("секрет и настройки в общее не попадают, файлы с диска остаются на месте только здесь", async (A, B) => {
  A.mem.settings.token = "СЕКРЕТ";
  await add(A, "a", "file:///C:/книга.pdf", "b");
  await sync(A);
  await sync(B);
  const text = await new Response(new Blob([Buffer.from(bot.data, "base64")]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  assert.ok(!/СЕКРЕТ|bot\.test|книга/.test(text));
  assert.equal(await urls(B), "a,b");
  await add(B, "c");
  await sync(B);
  await sync(A);
  assert.equal(await urls(A), "c,a,file:///C:/книга.pdf,b");
});
await t("папки: одно имя на двух компьютерах — одна папка; переименование и удаление доходят", async (A, B) => {
  await add(A, "a");
  await add(B, "b");
  const fa = await on(A, () => S.addFolder("Кино"));
  const fb = await on(B, () => S.addFolder("кино"));
  await patch(A, "a", { folder: fa.id });
  await patch(B, "b", { folder: fb.id });
  for (const p of [A, B, A, B]) await sync(p);
  assert.equal((await list(A)).folders.length, 1);
  assert.deepEqual((await list(A)).folders, (await list(B)).folders);
  const id = (await list(A)).folders[0].id;
  assert.ok((await list(B)).items.every((x) => x.folder === id));
  await on(B, () => S.renameFolder(id, "Сериалы"));
  await sync(B);
  await sync(A);
  assert.equal((await list(A)).folders[0].name, "Сериалы");
  await on(A, () => S.deleteFolder(id));
  await sync(A);
  await sync(B);
  assert.equal((await list(B)).folders.length, 0);
  assert.deepEqual((await list(B)).items.map((x) => x.folder), [null, null]);
});
await t("негодное состояние от бота: чужие поля и опасные адреса не проходят", async () => {
  assert.equal(cleanState({ v: 1, q: {} }), null);
  assert.equal(cleanState({ v: 2, items: {} }), null);
  const s = cleanState({ v: 1, items: { x: { i: 5, c: { url: "javascript:alert(1)" } }, y: { i: 5, k: "<b>", f: '"><i>', c: { url: "https://s.ru/y", kind: "зло", image: "javascript:1", title: 7 } }, z: null }, ord: ["x", "y", "нет", "y"], folders: { "<i>": { m: 1, n: "x" } } });
  assert.deepEqual(s.ord, ["s.ru/y"]);
  assert.deepEqual(s.folders, {});
  const r = s.items["s.ru/y"];
  assert.deepEqual([r.k, r.f, r.c.kind, r.c.image, r.c.title], ["", "", "page", "", ""]);
});
await t("случайные правки на трёх компьютерах сходятся к одному списку и затихают", async () => {
  let seed = 7;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), (seed >> 8) % n);
  for (let round = 0; round < 25; round++) {
    reset();
    const all = [newPc("1"), newPc("2"), newPc("3")];
    for (let step = 0; step < 60; step++) {
      const p = all[rnd(3)];
      const d = await list(p);
      const it = d.items[rnd(Math.max(1, d.items.length))];
      const act = rnd(9);
      if (act < 3) await add(p, `p${rnd(12)}`);
      else if (act === 3 && it) await on(p, () => S.removeItems([it.id]));
      else if (act === 4 && it) await on(p, () => S.patchItems([it.id], { mark: ["want", "doing", "done", null][rnd(4)] }));
      else if (act === 5 && it) await on(p, () => S.patchItems([it.id], { folder: d.folders.length ? d.folders[rnd(d.folders.length)].id : null }));
      else if (act === 6) d.folders.length < 3 ? await on(p, () => S.addFolder(`f${rnd(3)}`)) : await on(p, () => S.deleteFolder(d.folders[0].id));
      else await sync(p);
    }
    for (let i = 0; i < 3; i++) for (const p of all) assert.deepEqual(await sync(p), { ok: true });
    const views = [await view(all[0]), await view(all[1]), await view(all[2])];
    assert.deepEqual(views[1], views[0], `раунд ${round}`);
    assert.deepEqual(views[2], views[0], `раунд ${round}`);
    assert.ok(!views[0].some((x) => x.includes("|?|")));
    events.length = 0;
    for (const p of all) await sync(p);
    assert.deepEqual(events, ["чтение", "чтение", "чтение"]);
  }
});

await t("«Оставить» из разбора: обмен не стирает и на другой компьютер не шлёт", async (A, B) => {
  await add(A, "a");
  await sync(A);
  await sync(B);
  await patch(A, "a", { keptAt: 5 });
  await patch(B, "a", { mark: "want" });
  await sync(B);
  await sync(A);
  await sync(B);
  const [a, b] = [await find(A, "a"), await find(B, "a")];
  assert.deepEqual([a.keptAt, a.mark], [5, "want"]);
  assert.equal(b.keptAt, undefined);
});

console.log(`${ok} OK, ${fail} FAIL (общий список)`);
process.exit(fail ? 1 : 0);
