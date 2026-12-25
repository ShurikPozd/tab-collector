// Проверка вёрстки в настоящем Chrome без окна: панель и вкладка на разных ширинах и масштабах.
//   npm run test:width                      — Chrome этого компьютера
//   npm run test:width -- --ssh mac         — Chrome на другом компьютере (там свой шрифт): временная копия и профиль
//   … --shots папка [--at panel360,tab756] [--scale 1,1.3] [--theme light] [--dir старая-копия]
// Список пробный, секрета бота нет: ни в бота, ни в общий список ничего не уходит. Профиль пользователя не трогается.
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeItem } from "../core/store.js";

const arg = (n, d = "") => (process.argv.includes(`--${n}`) ? process.argv[process.argv.indexOf(`--${n}`) + 1] : d);
const ROOT = arg("dir") || join(dirname(fileURLToPath(import.meta.url)), "..");
const SSH = arg("ssh");
const SHOTS = arg("shots");
const THEME = arg("theme", "dark");
const PORT = Number(arg("port", "28795"));
const VIEWS = { panel320: [320, 800], panel360: [360, 800], panel400: [400, 800], panel480: [480, 800], tab360: [360, 800], tab500: [500, 860], tab700: [700, 860], tab756: [756, 860], tab1000: [1000, 860], tab1100: [1100, 860], tab1200: [1200, 860], tab1440: [1440, 900], tab1512: [1512, 860], tab1920: [1920, 1000] };
const at = arg("at") ? arg("at").split(",") : Object.keys(VIEWS);
const scales = arg("scale", "0.85,1,1.15,1.3,1.5").split(",").map(Number);
const PARTS = ["app", "core", "icons", "background.js", "config.js", "manifest.json"]; // без local-config.js: в нём секрет
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ Chrome здесь или на другом компьютере
const FLAGS = ["--headless=new", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging", "--no-first-run", "--no-default-browser-check", "--mute-audio", "--disable-sync", "--use-mock-keychain", "--window-size=1512,949", "--force-device-scale-factor=2", `--host-resolver-rules=MAP *.test 127.0.0.1:${PORT}`];
let base;
let proc;
let clean;
if (SSH) {
  const run = (cmd, opt = {}) => execFileSync("ssh", ["-o", "ConnectTimeout=10", SSH, cmd], { encoding: "utf8", ...opt }).trim();
  base = run("mktemp -d /tmp/tc-width.XXXXXX");
  if (!/^\/(private\/)?tmp\/tc-width\.\w+$/.test(base)) throw new Error(`странная папка: ${base}`);
  clean = () => run(`rm -rf ${base}`);
  run(`mkdir ${base}/ext && tar xf - -C ${base}/ext`, { input: execFileSync("tar", ["cf", "-", ...PARTS], { cwd: ROOT, maxBuffer: 1e8 }) });
  const chrome = `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ${FLAGS.map((f) => `'${f}'`).join(" ")} --user-data-dir=${base}/prof about:blank`;
  proc = spawn("ssh", ["-o", "ExitOnForwardFailure=yes", "-R", `${PORT}:127.0.0.1:${PORT}`, SSH, `exec ${chrome} 3<&0 4>&1 </dev/null >/dev/null 2>/dev/null`], { stdio: ["pipe", "pipe", "ignore"] });
} else {
  const bin = [process.env.CHROME, "C:/Program Files/Google/Chrome/Application/chrome.exe", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome"].find((p) => p && existsSync(p));
  if (!bin) {
    console.log("Chrome не найден — проверка ширины пропущена");
    process.exit(0);
  }
  base = mkdtempSync(join(tmpdir(), "tc-width-"));
  clean = () => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  for (const p of PARTS) cpSync(join(ROOT, p), join(base, "ext", p), { recursive: true, filter: (f) => !f.endsWith("local-config.js") });
  proc = spawn(bin, [...FLAGS, `--user-data-dir=${join(base, "prof")}`, "about:blank"], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
}
const [out, inp] = SSH ? [proc.stdin, proc.stdout] : [proc.stdio[3], proc.stdio[4]];
let id = 0;
let buf = Buffer.alloc(0);
const wait = new Map();
inp.on("data", (c) => {
  buf = Buffer.concat([buf, c]);
  for (let i; (i = buf.indexOf(0)) >= 0; ) {
    const m = JSON.parse(buf.subarray(0, i).toString("utf8"));
    buf = buf.subarray(i + 1);
    const w = wait.get(m.id);
    if (w) wait.delete(m.id), m.error ? w[1](new Error(JSON.stringify(m.error))) : w[0](m.result);
  }
});
const send = (method, params = {}, sessionId) =>
  new Promise((a, b) => {
    wait.set(++id, [a, b]);
    out.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
  });
const ev = async (s, expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, s);
  if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description || r.exceptionDetails.text).slice(0, 400));
  return r.result.value;
};
const attach = async (targetId) => (await send("Target.attachToTarget", { targetId, flatten: true })).sessionId;

// ------------------------------------------------------------------ пробные данные: длинные названия, большие числа
const LONG = "Провожающая в последний путь Фрирен: очень длинное название, которое не помещается ни в одну строку даже на широком экране";
const server = createServer((q, r) => {
  const n = Number(/\d+/.exec(q.url)?.[0] || 0);
  r.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  r.end(`<title>${n % 3 ? `Страница ${n}` : `${LONG} ${n}`}</title><h1>${n}`);
}).listen(PORT, "127.0.0.1");
const HOSTS = ["shiki", "ochen-dlinnyy-poddomen.i-esche-odin.primer-sayta", "docs"];
const now = Date.now();
const COVER = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#4a3f7a"/><circle cx="320" cy="180" r="90" fill="#8b7cff"/></svg>')}`;
const items = Array.from({ length: Number(arg("items", 160)) }, (_, i) => {
  const url = i % 4 === 0 ? `https://shikimori.one/animes/${5000 + i}` : i % 4 === 1 ? `https://www.youtube.com/watch?v=abcdefgh${String(i).padStart(3, "0")}` : `https://${i % 8 === 2 ? "ochen-dlinnyy-poddomen.i-esche-odin.primer-sayta.example.com" : `site${i % 23}.example.com`}/statya/${i}`;
  const it = makeItem({ url, title: i % 5 ? `Запись ${i}` : `${LONG} ${i}` }, { description: i % 3 ? "Короткое описание." : `${LONG}. ${LONG}.` }, now - i * 3600e3, now - Math.floor(i / 30) * 864e5);
  return { ...it, image: i % 4 === 1 && i % 8 !== 5 ? COVER : "", enrich: "done", meta: i % 4 ? "" : "2023 · TV Сериал · 28 эпизодов · ★ 9.1", folder: i % 6 ? null : `f${i % 5}`, mark: ["want", "doing", "done", null, null][i % 5], sentAt: i % 7 ? null : now, sentCategory: i % 7 ? "" : "Аниме и всё, что с ним связано" };
});
const folders = ["Посмотреть зимой, когда будет время и настроение для этого", "Работа", "Рецепты", "Оченьдлинноеназваниебезпробеловвообщеникаких", "Кино"].map((name, i) => ({ id: `f${i}`, name }));

// ------------------------------------------------------------------ что проверяем (выполняется на странице)
function audit() {
  const bad = new Set();
  const name = (e) => `${e.id ? `#${e.id}` : e.className && typeof e.className === "string" ? `.${e.className.trim().split(/\s+/).join(".")}` : e.tagName.toLowerCase()} «${(e.innerText || e.value || e.title || "").trim().replace(/\s+/g, " ").slice(0, 40)}»`;
  const W = innerWidth;
  const H = innerHeight;
  if (document.scrollingElement.scrollWidth > W + 1) bad.add(`страница шире окна на ${document.scrollingElement.scrollWidth - W}px`);
  const dlg = [...document.querySelectorAll("dialog[open]")].pop();
  const root = dlg || document.body;
  const seen = (e) => {
    const r = e.getBoundingClientRect();
    return r.width > 2 && r.height > 2 && e.checkVisibility({ visibilityProperty: true });
  };
  const cs = (e) => getComputedStyle(e);
  const all = [...root.querySelectorAll("*")].filter((e) => !(e instanceof SVGElement) && seen(e));
  const CTRL = "button, a, input:not([type=checkbox]):not([type=radio]), label.mode, .box, .badge, .tag, .g-count, .lg-count";
  const cuts = (e) => {
    // ближайший предок, который обрезает по ширине
    for (let p = e.parentElement; p && p !== document.documentElement; p = p.parentElement) if (cs(p).overflowX !== "visible") return p;
    return null;
  };
  for (const e of all) {
    const r = e.getBoundingClientRect();
    const own = [...e.childNodes].filter((n) => n.nodeType === 3 && n.data.trim());
    if (!own.length && !e.matches(CTRL)) continue;
    const box = cuts(e);
    const b = box && box !== document.body ? box.getBoundingClientRect() : { left: 0, right: W };
    if (r.right > b.right + 1 || r.left < b.left - 1) bad.add(`за край на ${Math.round(Math.max(r.right - b.right, b.left - r.left))}px: ${name(e)}`);
    const ctl = !e.matches(".n-count") && e.closest("button, .tag, .badge, h2, h3, .seg, .g-count, .lg-count, .empty-title");
    for (const n of own) {
      const range = document.createRange();
      range.selectNodeContents(n);
      const t = range.getBoundingClientRect();
      const ell = cs(e).textOverflow === "ellipsis" || cs(e).webkitLineClamp !== "none";
      if (ctl && !ell && t.width) {
        const c = ctl.getBoundingClientRect();
        if (t.right > c.right + 1 || t.left < c.left - 1 || t.bottom > c.bottom + 2 || t.top < c.top - 2) bad.add(`текст вылез из ${name(ctl)}`);
      }
      // подпись кнопки с многоточием: не помещается то, что писали мы (названия папок и сайтов — могут)
      if (ell && e.scrollWidth > e.clientWidth + 1 && e.closest(".menu [data-tm], .menu [data-mark], .menu [data-group-pick], .menu [data-mark-filter], .tri-acts")) bad.add(`подпись обрезана: ${name(e)}`);
      // обычное слово разорвано по буквам
      for (const m of n.data.matchAll(/[^\s\-–—/.…·]+/g)) {
        if (m[0].length < 2 || m[0].length > 15 || /https?:/.test(n.data)) continue;
        range.setStart(n, m.index);
        range.setEnd(n, m.index + m[0].length);
        const tops = new Set([...range.getClientRects()].filter((x) => x.width > 0.5).map((x) => Math.round(x.top)));
        // шире половины окна и всё равно не поместилось — тут уже ничего не сделать
        const whole = [...range.getClientRects()].reduce((s, x) => s + x.width, 0);
        if (tops.size > 1 && (whole < e.clientWidth || e.clientWidth < W * 0.4)) bad.add(`слово разорвано «${m[0]}»: ${name(e)}`);
      }
    }
    if (e.matches("input") && e.placeholder && !e.value) {
      const s = document.createElement("span");
      s.textContent = e.placeholder;
      s.style.cssText = `position:fixed;visibility:hidden;white-space:nowrap;padding:0;font:${cs(e).font};letter-spacing:${cs(e).letterSpacing}`;
      e.parentElement.append(s);
      const w = s.getBoundingClientRect().width;
      s.remove();
      if (w > e.clientWidth - parseFloat(cs(e).paddingLeft) - parseFloat(cs(e).paddingRight) + 0.5) bad.add(`подсказка обрезана: ${e.id}`);
    }
    if (e.matches(".icon-btn") && r.width < r.height - 1) bad.add(`кнопка сплюснута: ${name(e)}`);
    if (e.matches("button, input") && Math.min(r.width, r.height) < 24) bad.add(`слишком мелко ${Math.round(r.width)}×${Math.round(r.height)}: ${name(e)}`);
  }
  // соседи не должны накрывать друг друга
  for (const box of root.querySelectorAll(".top, .bar, .pick, .side-nav, .dlg-body, .menu, .g-head, .row, .card, .lg-head, .toast, .empty")) {
    if (!seen(box)) continue;
    const xs = [...box.querySelectorAll(`${CTRL}, .summary, .label, .v-label, h2, h3, p, .field-label, .g-name, .lg-name, .r-text, .m-label, .m-count, .n-count, .c-kicker, .c-title, .c-meta, .c-foot`)].filter(seen).map((e) => [e, e.getBoundingClientRect()]);
    for (let i = 0; i < xs.length; i++)
      for (let j = i + 1; j < xs.length; j++) {
        const [a, p] = xs[i];
        const [b, q] = xs[j];
        if (a.contains(b) || b.contains(a) || (box.matches(".side-nav") && (a.matches(".n-count") || b.matches(".n-count")))) continue;
        if (a.closest(".dlg-head, .dlg-foot") !== b.closest(".dlg-head, .dlg-foot")) continue; // прилипшие края окна: под ними содержимое проезжает
        if (Math.min(p.right, q.right) - Math.max(p.left, q.left) > 2 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 2) bad.add(`накрывают друг друга: ${name(a)} и ${name(b)}`);
      }
  }
  // кнопки не вылезают из своей полосы
  for (const box of root.querySelectorAll(".pick, .bar, .side-nav")) {
    if (!seen(box)) continue;
    const q = box.getBoundingClientRect();
    for (const e of box.querySelectorAll("button, .summary")) {
      const p = e.getBoundingClientRect();
      if (seen(e) && (p.right > q.right + 1 || p.left < q.left - 1)) bad.add(`вылезло из полосы: ${name(e)}`);
    }
  }
  // одинокая кнопка на своей строке полосы (слева пусто) — раскладка не сошлась
  const ob = root.querySelector("#view-open .bar");
  if (ob && seen(ob)) {
    const kids = [...ob.children].filter(seen).map((e) => e.getBoundingClientRect());
    for (const p of kids) if (!kids.some((o) => o !== p && o.top < p.bottom && o.bottom > p.top) && p.left > ob.getBoundingClientRect().left + 40) bad.add("одинокая кнопка справа в полосе «Открытых»");
  }
  // короткая подпись фильтра не режется («Все», а не «В…»)
  for (const e of root.querySelectorAll(".nav-pick .n-label")) if (seen(e) && e.textContent.length < 9 && e.scrollWidth > e.clientWidth + 1) bad.add(`подпись фильтра обрезана: ${name(e)}`);
  // значок сайта — ровно посередине своей полосы, картинка — во всю полосу
  for (const i of root.querySelectorAll(".tiles .thumb img, .tiles .r-thumb img")) {
    if (!seen(i)) continue;
    const [p, q] = [i.getBoundingClientRect(), i.closest(".thumb, .r-thumb").getBoundingClientRect()];
    if (Math.abs(p.left + p.right - q.left - q.right) > 3) bad.add(`картинка карточки не по центру: ${i.className}`);
  }
  // флажок, значок и кнопки карточки без картинки — на одной линии
  for (const t of [...root.querySelectorAll(".cards.tiles .thumb.icon")].filter(seen).slice(0, 6)) {
    const mid = [...t.parentElement.querySelectorAll(":scope > .chk .box, .thumb img, .c-actions button")].filter(seen).map((e) => e.getBoundingClientRect()).map((p) => (p.top + p.bottom) / 2);
    if (Math.max(...mid) - Math.min(...mid) > 1.6) bad.add(`карточка без картинки: не на одной линии (${(Math.max(...mid) - Math.min(...mid)).toFixed(1)}px)`);
  }
  // значок сайта на карточке не заходит под её кнопки
  for (const i of root.querySelectorAll(".card .thumb img.favimg")) {
    const p = i.getBoundingClientRect();
    if (seen(i) && [...i.closest(".card").querySelectorAll("button")].filter((x) => seen(x) && cs(x.parentElement).opacity !== "0" && cs(x).opacity !== "0").some((x) => {
      const q = x.getBoundingClientRect();
      return Math.min(p.right, q.right) - Math.max(p.left, q.left) > 2 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 2;
    })) bad.add("значок сайта под кнопками карточки");
  }
  for (const e of [...document.querySelectorAll(".menu:not([hidden]), .toast:not([hidden])"), ...(dlg ? [dlg] : [])]) {
    const r = e.getBoundingClientRect();
    if (r.left < 0 || r.top < 0 || r.right > W + 0.5 || r.bottom > H + 0.5) bad.add(`не помещается в окно: ${name(e)} ${[r.left, r.top, r.right, r.bottom].map(Math.round)}`);
    if (e.scrollWidth > e.clientWidth + 1) bad.add(`прокрутка вбок внутри: ${name(e)}`);
  }
  // прокрутка в прокрутке: прокручиваемое окно, а в нём ещё одна прокрутка
  const rolls = (e) => /auto|scroll/.test(cs(e).overflowY) && e.scrollHeight > e.clientHeight + 1;
  if (dlg) for (const e of dlg.querySelectorAll("*")) if (seen(e) && rolls(e)) bad.add(`прокрутка внутри окна: ${name(e)}`);
  if (W >= 1000) for (const p of root.querySelectorAll(".field-hint, .mode-text")) if (seen(p) && p.getBoundingClientRect().height / parseFloat(cs(p).lineHeight) > 3.5) bad.add(`пояснение длиннее трёх строк: ${name(p)}`);
  const [tst, pck] = [document.querySelector(".toast"), [...document.querySelectorAll(".pick")].find(seen)];
  if (seen(tst) && pck && tst.getBoundingClientRect().bottom > pck.getBoundingClientRect().top) bad.add("уведомление закрывает полосу действий");
  // под рукой при прокрутке: фильтры и кнопки для выбранного на экране, а списку остаётся место
  if (scrollY > 700 && !dlg) {
    const pick = [...document.querySelectorAll(".pick")].find(seen);
    const inView = (e) => e.getBoundingClientRect().top > -1 && e.getBoundingClientRect().bottom < H + 1;
    if ([...document.querySelectorAll(".chk .box")].some((b) => seen(b) && b.previousElementSibling.checked) && !(pick && inView(pick))) bad.add("при прокрутке пропали кнопки для выбранного");
    const side = document.querySelector(".side");
    if (seen(side) && !(pick && cs(side).position === "static") && !inView(side.querySelector(".nav-item[aria-current=true]") || side)) bad.add("при прокрутке пропали фильтры");
    const stuck = Math.max(...[...document.querySelectorAll(".top, .bar, .side-nav:has(.nav-pick:not([hidden]))")].filter((e) => seen(e) && (W < 1000 || !e.matches(".side-nav"))).map((e) => e.getBoundingClientRect().bottom), 0) + (pick ? pick.offsetHeight + 10 : 0);
    if (stuck > H * 0.45) bad.add(`прилипшие шапка и кнопки занимают ${Math.round((stuck / H) * 100)}% высоты`);
  }
  return [...bad];
}

const HELP = `
  window.$ = (s) => document.querySelector(s);
  window.nap = (ms = 35) => new Promise((r) => setTimeout(r, ms));
  window.view = async (v, layout) => { $('#tab-' + v).click(); await nap(); $(v === "open" ? "#open-view-btn" : "#lib-view-btn").click(); $('[data-layout-pick="' + layout + '"]').click(); await nap(); scrollTo(0, 0); };
  window.pick = async (on) => { const a = $('#view-library:not([hidden])') ? $('#lib-all') : $('#open-all'); if (a.checked || a.indeterminate) { a.click(); await nap(20); if (a.checked) a.click(); } if (on) a.click(); await nap(); };
  window.ctx = (e) => { const r = e.getBoundingClientRect(); e.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.right - 30, clientY: r.top + 12 })); };
  window.shut = async () => { document.querySelectorAll("dialog[open]").forEach((d) => d.close()); document.body.click(); $("#toast").hidden = true; await nap(20); };
`;
// [название, что сделать на странице]
const STATES = [
  ["open-tiles", `await view("open", "tiles"); await pick(false)`],
  ["open-tiles-menu", `ctx($(".g-head"))`],
  ["open-tiles-group", `const g = $(".group:not(.open) .chev"); if (g) g.click(); await nap(); await pick(true)`],
  ["open-list", `await view("open", "list")`],
  ["open-menu-view", `const s = $("#scope"); if (s) s.hidden = false; else $("#open-view-btn").click()`],
  ["do-one-window", `const n = () => parseInt($("#open-summary").textContent); const wait = async (f, why) => { for (let i = 0; i < 80 && !f(); i++) await nap(25); if (!f()) throw Error(why); }; await shut(); const was = n(); const w = await chrome.windows.create({ url: "http://docs.test/500", focused: false }); await wait(() => n() === was + 1, "вкладка второго окна не появилась"); $("#open-view-btn").click(); if (!$('[data-scope-pick="window"]')) throw Error("нет выбора окна"); $('[data-scope-pick="window"]').click(); await wait(() => $("#open-summary").textContent.includes("в этом окне") && n() === was, "«Только это окно» не сработало"); $("#open-view-btn").click(); $('[data-scope-pick="all"]').click(); await wait(() => n() === was + 1, "«Все окна» не сработало"); $("#open-view-btn").click(); window.w2 = w.id`],
  ["do-one-window-end", `await chrome.windows.remove(window.w2); await nap(300); $("#open-view-btn").click(); if ($("[data-scope-pick]")) throw Error("окно одно, а выбор окна остался")`],
  ["open-list-menu", `await pick(false); const r = [...document.querySelectorAll(".row:not(.off)")].pop(); r.scrollIntoView({ block: "center" }); await nap(150); ctx(r)`],
  ["open-toast", `const m = await import("./app.js"); m.toast("Закрыто: 12 вкладок (оставлены открытыми: с недописанным текстом — 3, закреплённые — 2)", () => {}, { stay: true })`],
  // свернуть и развернуть группу: с движением, но итог верный — и когда щёлкнули дважды подряд
  ["do-fold", `$("#toast").hidden = true; const g = () => $(".group"); const c = () => g().querySelector(".chev").click(); if (!g().classList.contains("open")) { c(); await nap(400); } if (!$(".group.open .row")) throw Error("группа не раскрылась"); c(); await nap(400); if (g().classList.contains("open")) throw Error("группа не свернулась"); c(); await nap(100); c(); await nap(60); c(); await nap(450); if (!g().classList.contains("open") || g().querySelector(".g-rows").offsetHeight < 60) throw Error("после быстрых щелчков группа не раскрыта")`],
  ["open-none", `const q = $("#q"); q.value = "йцукен"; q.dispatchEvent(new Event("input", { bubbles: true })); await nap(300)`],
  ["lib-tiles", `const q = $("#q"); q.value = ""; q.dispatchEvent(new Event("input", { bubbles: true })); await nap(300); $("#tab-library").click(); await nap(); $(".side-nav .nav-main").click(); await view("library", "tiles"); await pick(false)`],
  ["lib-tiles-sel", `await pick(true)`],
  ["lib-scrolled", `scrollTo(0, 1500); await nap()`],
  ["lib-menu-view", `$("#lib-view-btn").click()`],
  ["lib-menu-mark", `$("#mark-btn").click()`],
  ["lib-menu-folder", `$("#folder-btn").click()`],
  ["lib-menu-card", `const b = document.querySelectorAll('.card [data-act="mark"]')[1]; b.scrollIntoView({ block: "center" }); await nap(); b.click()`],
  ["lib-menu-more", `const b = $("#pick-more"); if (b.offsetWidth) b.click()`],
  ["lib-menu-main", `const b = $(".nav-all-btn"); if (b.offsetWidth) b.click()`],
  ["lib-menu-marks", `const b = $(".nav-marks-btn"); if (b.offsetWidth) b.click()`],
  ["lib-menu-folders", `const b = $(".nav-folders-btn"); if (b.offsetWidth) b.click()`],
  ["lib-menu-sites", `const b = $(".nav-sites-btn"); if (b.offsetWidth) { b.click(); const [p, q] = [b.getBoundingClientRect(), $("#folder-menu").getBoundingClientRect()]; if (innerHeight - p.bottom > 270 && q.top < p.bottom) throw Error("список сайтов лёг поверх своей кнопки"); }`],
  // действия, а не только вид: что лежит за «Ещё» и на полосе — работает
  ["do-delete-undo", `scrollTo(0, 0); await pick(false); const n = () => Number($("#lib-count").textContent); const was = n(); $(".card .chk input").click(); await nap(60); const b = $("#pick-more"); if (b.offsetWidth) { b.click(); $('[data-pick-do="delete-btn"]').click(); } else $("#delete-btn").click(); for (let i = 0; i < 40 && n() !== was - 1; i++) await nap(25); if (n() !== was - 1) throw Error("не удалилось"); if (!$("#lib-pick").hidden) throw Error("полоса осталась без выбранного"); $("#toast-undo").click(); for (let i = 0; i < 40 && n() !== was; i++) await nap(25); if (n() !== was) throw Error("«Вернуть» не вернуло")`],
  ["do-toast-over-pick", `await pick(true); const m = await import("./app.js"); m.toast("Убрано из списка: 1 ссылку", () => {}, { stay: true }); await nap(80)`],
  ["do-unpick", `$("#lib-pick [data-unpick]").click(); await nap(); if (!$("#lib-pick").hidden || $(".card .chk input:checked")) throw Error("выбор не снялся")`],
  ["do-fold-lib", `const g = () => $(".lgroup"); if (g()) { const c = () => g().querySelector(".chev").click(); if (g().classList.contains("closed")) { c(); await nap(400); } const h = g().offsetHeight; c(); await nap(400); if (!g().classList.contains("closed")) throw Error("группа не свернулась"); c(); await nap(450); if (g().classList.contains("closed") || Math.abs(g().offsetHeight - h) > 1) throw Error("группа не раскрылась как была"); }`],
  // данные обновились: открытое меню и набранное на месте; Esc — сначала меню, потом поиск
  ["do-live", `const q = $("#q"); q.value = "запись"; q.dispatchEvent(new Event("input", { bubbles: true })); await nap(60); const m = $("#folder-menu"); const act = () => document.querySelectorAll('.card [data-act="mark"]')[1]; act().click(); await nap(); const was = scrollY; const k = Object.keys(await chrome.storage.local.get()).filter((x) => x.startsWith("it:"))[1]; const it = (await chrome.storage.local.get(k))[k]; await chrome.storage.local.set({ [k]: { ...it, description: "обновлено " + Math.random() } }); await nap(420); if (m.hidden) throw Error("обновление закрыло меню"); if (!m.contains(document.activeElement)) throw Error("обновление увело фокус из меню"); if (q.value !== "запись" || Math.abs(scrollY - was) > 1) throw Error("обновление сбило поиск или прокрутку"); const esc = (e) => e.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); esc(document.activeElement); if (!m.hidden || q.value !== "запись") throw Error("Esc закрыл не меню"); if (document.activeElement !== act()) throw Error("после Esc фокус не на кнопке меню"); q.focus(); esc(q); await nap(60); if (q.value) throw Error("второй Esc не очистил поиск")`],
  // щелчок мимо окна закрывает его, но не теряет вписанное; Enter сохраняет
  ["do-outside", `$("#settings-btn").click(); await nap(200); const d = $("#settings-dlg"); const hit = (x, y) => ["mousedown", "mouseup", "click"].forEach((t) => d.dispatchEvent(new MouseEvent(t, { bubbles: true, clientX: x, clientY: y }))); const r = d.getBoundingClientRect(); hit(r.left + 5, r.top + 5); if (!d.open) throw Error("щелчок внутри закрыл окно"); const u = $("#set-url"); const url = u.value; u.value = "https://proba.test"; hit(2, 2); if (!d.open) throw Error("щелчок мимо потерял вписанный адрес"); u.value = url; hit(2, 2); if (d.open) throw Error("щелчок мимо не закрыл окно")`],
  // разбор по одной: карточка, решения клавишами и кнопками, возврат, итог
  ["tri", `$(".side-nav .nav-main").click(); await nap(); $("#sort-btn").click(); await nap(120); if (!$("#tri-dlg").open || !$(".tri-title")) throw Error("разбор не открылся")`],
  ["tri-plain", `const q = $("#q"); q.value = "Запись 2"; q.dispatchEvent(new Event("input", { bubbles: true })); await nap(80); $("#sort-btn").click(); await nap(120); if (!$(".tri-title")) throw Error("разбор найденного не открылся")`],
  ["tri-end", `$("#sort-btn").click(); await nap(80); $('[data-tri="tg"]').click(); await nap(200); $('[data-tri="leave"]').click(); await nap(80); if ($("#tri-send").hidden) throw Error("нет кнопки отправки отложенного"); const q = $("#q"); q.value = ""; q.dispatchEvent(new Event("input", { bubbles: true })); await nap(60)`],
  ["do-tri", `const all = async () => Object.values(await chrome.storage.local.get()).filter((x) => x && x.nkey); const n = async () => (await all()).length; const key = async (k, o = {}) => { document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...o })); await nap(170); }; const title = () => ($(".tri-title") || {}).textContent; const was = await n(); $("#sort-btn").click(); await nap(80); const t1 = title(); await key("ArrowLeft"); if ((await n()) !== was - 1 || title() === t1) throw Error("← не удалила"); const t2 = title(); await key("ArrowRight"); if (title() === t2 || (await all()).filter((x) => x.keptAt).length !== 1) throw Error("→ не оставила"); await key("ArrowRight", { repeat: true }); if ((await all()).filter((x) => x.keptAt).length !== 1) throw Error("зажатая клавиша решает подряд"); await key("z", { code: "KeyZ", ctrlKey: true }); if (title() !== t2 || (await all()).some((x) => x.keptAt)) throw Error("Ctrl+Z не вернула оставленное"); await key("z", { code: "KeyZ", ctrlKey: true }); if ((await n()) !== was || title() !== t1) throw Error("Ctrl+Z не вернула удалённое"); for (let i = 0; i < 9 && $('[data-tri="tg"]').getAttribute("aria-disabled") === "true"; i++) await key("ArrowRight"); await key("ArrowUp"); if (!/для Telegram 1/.test($("#tri-done").textContent)) throw Error("↑ не отложила в Telegram"); $("#tri-dlg").dispatchEvent(new Event("cancel", { cancelable: true })); await nap(80); if (!$("#tri-dlg").open || $("#tri-send").hidden) throw Error("Esc потерял отложенное для Telegram"); const d = await chrome.storage.local.get(); await chrome.storage.local.set(Object.fromEntries(Object.entries(d).filter(([, x]) => x && x.keptAt).map(([k, x]) => [k, { ...x, keptAt: null }])))`],
  // отложенное для Telegram: отправленное из другого окна второй раз не уходит, остальное — одной отправкой (бот поддельный)
  ["do-tri-send", `const old = await chrome.storage.local.get(); const real = window.fetch; const asked = []; try { await chrome.storage.local.set({ settings: { ...old.settings, token: "test", baseUrl: "http://127.0.0.1:9" } }); window.fetch = async (u, o) => { const b = JSON.parse(o.body); asked.push(...b.items.map((x) => x.url)); return new Response(JSON.stringify({ ok: true, status: "saved", parts: 1, category: "Проба", results: b.items.map(() => ({ status: "saved", category: "Проба" })) }), { status: 200 }); }; const recs = async () => Object.entries(await chrome.storage.local.get()).filter(([, x]) => x && x.nkey); $("#sort-btn").click(); await nap(80); const put = []; for (let i = 0; i < 40 && put.length < 3; i++) { const can = $('[data-tri="tg"]').getAttribute("aria-disabled") !== "true"; if (can) put.push($(".tri-url").textContent); $(can ? '[data-tri="tg"]' : '[data-tri="keep"]').click(); await nap(170); } if (put.length < 3) throw Error("нечего отложить"); const [k0, r0] = (await recs()).find(([, x]) => x.url === put[0]); await chrome.storage.local.set({ [k0]: { ...r0, sentAt: Date.now() } }); await nap(400); $('[data-tri="leave"]').click(); await nap(80); if (!/2 ссылки/.test($("#tri-send").textContent)) throw Error("отправленное в другом окне не убрано: " + $("#tri-send").textContent); $("#tri-send").click(); await nap(80); $("#send-go").click(); for (let i = 0; i < 30 && !/Готово/.test($("#send-status").textContent); i++) await nap(100); await nap(300); if (asked.slice().sort().join() !== put.slice(1).sort().join()) throw Error("ушло не то: " + asked.join(" ")); const sent = (await recs()).filter(([, x]) => put.slice(1).includes(x.url)); if (!sent.every(([, x]) => x.sentAt && x.keptAt)) throw Error("отправленное не отмечено"); $("#send-dlg").close(); await nap(80); if (!$("#tri-dlg").open || !$("#tri-send").hidden) throw Error("после отправки кнопка отправки осталась"); $('[data-tri="close"]').click(); } finally { window.fetch = real; await chrome.storage.local.set(old); await nap(300); }`],
  ["do-unsent", `const b = $(".nav-all-btn"); if (b.offsetWidth) { b.click(); $('[data-main-pick="unsent"]').click(); } else document.querySelectorAll(".side-nav .nav-main")[1].click(); await nap(60); if ($(".card .c-sent") || !$(".card")) throw Error("фильтр «Не отправлены» не сработал")`],
  ["do-all", `$(".side-nav .nav-main").click(); await nap()`],
  ["lib-list", `scrollTo(0, 0); await view("library", "list")`],
  ["lib-folder", `const b = $(".nav-folders-btn"); if (b.offsetWidth) { b.click(); await nap(); $('[data-folder-pick="f0"]').click(); } else $(".nav-folder").click(); await nap(); await pick(true)`],
  ["lib-menu-folder-do", `$("#folder-more").click()`],
  ["dlg-name", `$("#folder-more").click(); $('[data-folder-do="rename"]').click()`],
  ["dlg-confirm", `import("./ui.js").then((u) => u.confirmDlg("Удалить папку «Посмотреть зимой, когда будет время и настроение для этого»?", "Ссылки из неё останутся в списке. Папка исчезнет и на других компьютерах.", "Удалить папку"))`],
  ["dlg-send", `$("#send-btn").click()`],
  ["dlg-send-list", `$("#send-btn").click(); await nap(); $('[name="mode"][value="list"]').click()`],
  ["settings", `$("#settings-btn").click()`],
  ["settings-err", `const { syncMeta: m = {} } = await chrome.storage.local.get("syncMeta"); await chrome.storage.local.set({ syncMeta: { ...m, at: 1766400000000, err: "бот пока не умеет хранить общий список" } }); const { settings: s } = await chrome.storage.local.get("settings"); await chrome.storage.local.set({ settings: { ...s, token: "" } }); $("#settings-btn").click(); await nap(200); document.querySelectorAll(".set-more").forEach((d) => (d.open = true)); await nap(150); $("#sync-status").textContent = "Последний обмен: 22 сентября в 17:24. Сейчас не получилось: бот пока не умеет хранить общий список. Повторю сам."; $("#backup-save").scrollIntoView({ block: "end" })`],
];

let failed = 0;
let checks = 0;
const guard = setTimeout(() => (console.log("слишком долго"), finish(2)), Number(arg("limit", "170")) * 1000);
let over = false;
async function finish(code) {
  if (over) return;
  over = true;
  clearTimeout(guard);
  await Promise.race([send("Browser.close").catch(() => {}), sleep(1500)]);
  proc.kill();
  server.close();
  await sleep(300);
  try {
    clean();
  } catch (e) {
    console.log(`временная папка осталась: ${base}`);
  }
  process.exit(code);
}

try {
  const { id: ext } = await send("Extensions.loadUnpacked", { path: SSH ? `${base}/ext` : join(base, "ext") });
  let sw;
  for (let i = 0; i < 40 && !sw; i++) await sleep(150), (sw = (await send("Target.getTargets")).targetInfos.find((t) => t.type === "service_worker" && t.url.includes(ext)));
  const W = await attach(sw.targetId);
  for (let i = 0; i < 40 && !(await ev(W, `typeof chrome === "object" && !!chrome.storage && !!chrome.tabs`)); i++) await sleep(150);
  const seed = { folders, order: items.map((x) => x.id), settings: { autoBackup: false, keysVersion: 99, sync: false }, ...Object.fromEntries(items.map((x) => [`it:${x.id}`, x])) };
  // под замком хранилища: иначе установка расширения, начатая раньше, могла записать поверх пустой список
  await ev(W, `navigator.locks.request("tc-store", () => chrome.storage.local.set(${JSON.stringify(seed)})).then(() => 1)`);
  const urls = Array.from({ length: Number(arg("tabs", 14)) }, (_, i) => `http://${HOSTS[i % 3]}.test/${i === 13 ? 1 : i}`);
  await ev(W, `Promise.all(${JSON.stringify(urls)}.map((url, i) => chrome.tabs.create({ url, active: false, pinned: i === 12 }))).then(() => 1)`);
  await sleep(1200);
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  const found = new Map(); // что сломано → где
  for (const kind of ["panel", "tab"]) {
    const list = at.filter((v) => v.startsWith(kind));
    if (!list.length) continue;
    const { targetId } = await send("Target.createTarget", { url: `chrome-extension://${ext}/app/app.html${kind === "panel" ? "?panel" : ""}` });
    const S = await attach(targetId);
    await sleep(1200);
    await ev(S, HELP);
    for (const v of list) {
      await send("Emulation.setDeviceMetricsOverride", { width: VIEWS[v][0], height: VIEWS[v][1], deviceScaleFactor: SSH ? 2 : 1, mobile: false }, S);
      for (const z of scales) {
        // окно настроек при открытии применяет сохранённое — поэтому и в хранилище тоже
        await ev(S, `chrome.storage.local.get("settings").then(({ settings }) => chrome.storage.local.set({ settings: { ...settings, scalePanel: ${z}, scaleTab: ${z}, theme: ${JSON.stringify(THEME)} } })).then(() => import("./settings.js")).then((m) => { m.applyTheme(${JSON.stringify(THEME)}); m.applyScale(${z}); return nap(120); })`);
        for (const [state, act] of STATES) {
          const bad = await ev(S, `(async () => { await shut(); ${act}; await nap(60); return (${audit})(); })()`).catch((e) => [`не открылось: ${e.message}`]);
          checks++;
          for (const b of bad) {
            // одно и то же у десятка похожих записей — одна поломка
            const key = b.replace(/\d+/g, "N");
            const f = found.get(key) || { b, where: new Set() };
            found.set(key, f);
            f.where.add(`${v}×${z}/${state}`);
          }
          if (SHOTS) writeFileSync(join(SHOTS, `${v}-${z}-${state}.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" }, S)).data, "base64"));
        }
      }
    }
    await send("Target.closeTarget", { targetId });
  }
  for (const { b, where } of found.values()) console.log(`FAIL ${b}\n     ${where.size} раз: ${[...where].slice(0, 4).join(", ")}${where.size > 4 ? "…" : ""}`);
  failed = found.size;
  console.log(`${checks} экранов, поломок: ${failed} (${SSH ? `Chrome на ${SSH}` : "Chrome здесь"})`);
} catch (e) {
  console.log(`FAIL проверка ширины не прошла: ${e.stack}`);
  failed = 1;
}
await finish(failed ? 1 : 0);
