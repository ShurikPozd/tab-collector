// Страница сборщика: «Открытые» (выбор вкладок по сайтам → собрать/усыпить)
// и «Собранные» (список с папками, поиском, открытием и отправкой в Telegram).

import { hydrateIcons, icon } from "./icons.js";
import { isItemKey, load, removeItems, restoreItems, patchItems, addFolder, renameFolder, deleteFolder, saveSettings } from "../core/store.js";
import { collectTabs, sleepTabs, closeTabs, removeTabs, untouchable, pageCheck } from "../core/collect.js";
import { findDuplicates } from "../core/dups.js";
import { plural } from "../core/format.js";
import { MARKS, MARK_ICON, MARK_NAV, markLabel } from "../core/marks.js";
import { recognize, siteOf, siteLabel, hostLabel, normalizeUrl, KINDS, SITE_NAMES, providerForSite, siteTitle } from "../core/url.js";
import { shotStamps } from "../core/shots.js";
import { cleanOrphans, migrateKeys } from "../core/store.js";
import { bindPeek, shotUrl, forgetShots, forgetShotKeys } from "./peek.js";
import { runEnrich, onEnrichState, retryFailed, needsRetry } from "./enricher.js";
import { openSend } from "./send.js";
import { openTriage, refreshTriage } from "./triage.js";
import { toSort } from "../core/triage.js";
import { openSettings, applyTheme, applyScale, scaleOf } from "./settings.js";
import { askName, confirmDlg, esc } from "./ui.js";

const EXT = chrome.runtime.getURL("");
const PANEL = new URLSearchParams(location.search).has("panel"); // открыто в боковой панели
const PAGE = 200;
// адрес сайта переносится по точкам, а не посреди слова
const dots = (s) => esc(s).replace(/\./g, ".<wbr>");
const $ = (id) => document.getElementById(id);

const st = {
  view: location.hash === "#library" ? "library" : "open",
  items: [],
  folders: [],
  settings: {},
  tabs: [],
  myTabId: null,
  fromTab: null,
  scope: "all",
  openSel: new Set(),
  openGroups: new Set(),
  shutGroups: new Set(), // свёрнутые там, где группы раскрыты сами
  libSel: new Set(),
  filter: { type: "all" },
  q: "",
  shown: PAGE,
  enrichLeft: 0,
  shotKeys: new Set(), // у каких ссылок есть снимок страницы
  layout: { open: "tiles", lib: "tiles" }, // плитками (галерея) или списком
  groupBy: "site", // «Собранные»: по сайтам, по сборам или без групп
  closedGroups: new Set(), // свёрнутые группы (запоминаются)
};

const GROUPS = ["site", "batch", "none"]; // по сайтам, по сборам, без групп
try {
  st.closedGroups = new Set(JSON.parse(localStorage.getItem("tc:closed-groups") || "[]"));
} catch (e) {
  /* по умолчанию всё раскрыто */
}
function saveClosed() {
  try {
    localStorage.setItem("tc:closed-groups", JSON.stringify([...st.closedGroups].slice(-300)));
  } catch (e) {
    /* не критично */
  }
}

/**
 * Разбить показанные ссылки на группы.
 * По сайтам — как в «Открытых»; если слева уже выбран один сайт — по типам (аниме, манга…).
 * По сборам — что собрано за один раз (одно время сбора; старые записи — по паузе больше 2 минут).
 */
function groupItems(items) {
  if (st.groupBy === "none") return null;
  const groups = new Map();
  const add = (key, it, make) => {
    if (!groups.has(key)) groups.set(key, { key, items: [], ...make() });
    groups.get(key).items.push(it);
  };
  if (st.groupBy === "batch") {
    // сбор помечен временем (batch) — по нему; у старых записей без пометки — по паузе больше 2 минут
    const sorted = items.slice().sort((a, b) => (b.batch || b.addedAt) - (a.batch || a.addedAt));
    let cur = null;
    for (const it of sorted) {
      if (it.batch) {
        add(`b:${it.batch}`, it, () => ({ kind: "batch", at: it.batch }));
        cur = null;
        continue;
      }
      if (!cur || cur.last - it.addedAt > 120000) cur = { key: `b:${it.addedAt}`, at: it.addedAt, last: it.addedAt };
      cur.last = it.addedAt;
      add(cur.key, it, () => ({ kind: "batch", at: cur.at }));
    }
    return [...groups.values()];
  }
  const byKind = st.filter.type === "site";
  // известный сайт определяется по адресу: форум Shikimori и каналы YouTube — в той же группе,
  // что аниме и видео, и группа не меняет имя, когда удалили последнюю распознанную ссылку
  for (const it of items) {
    if (byKind) add(`k:${it.kind}`, it, () => ({ kind: "kind", k: it.kind }));
    else {
      // известные сайты — одной группой под своим именем (Shikimori .one и .io, Википедия ru и en)
      const prov = providerForSite(it.site);
      add(prov ? `p:${prov}` : `s:${it.site}`, it, () => ({ kind: "site", site: it.site, sample: it, provider: prov }));
    }
  }
  return [...groups.values()].sort((a, b) => b.items.length - a.items.length);
}

/** Плавно раскрыть или свернуть группу. find — её элемент (список перерисовывается), paint — перерисовка. */
async function fold(find, opening, paint) {
  if (opening) paint();
  const box = find();
  const body = box && box.querySelector(".g-rows, .lg-cards");
  if (body && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const opt = { duration: 300, easing: "cubic-bezier(0.22, 1, 0.36, 1)", direction: opening ? "normal" : "reverse" };
    const chev = box.querySelector(".chev svg");
    for (const el of [body, chev]) el.getAnimations().forEach((a) => a.cancel()); // щелчок посреди движения: меряем полную высоту
    const cs = getComputedStyle(body);
    const h = body.offsetHeight;
    chev.animate({ transform: ["rotate(90deg)", "rotate(-90deg)"] }, opt);
    const a = body.animate({ height: ["0px", `${h}px`], paddingTop: ["0px", cs.paddingTop], paddingBottom: ["0px", cs.paddingBottom], overflow: ["clip", "clip"] }, opt);
    await a.finished.catch(() => {}); // щёлкнули ещё раз — прежнее движение отменено
  }
  if (!opening) paint();
}

function groupHead(g, visAll) {
  const ids = (visAll.get(g.key) || g.items).map((it) => it.id);
  const nSel = ids.filter((id) => st.libSel.has(id)).length;
  const closed = st.closedGroups.has(g.key);
  const count = (visAll.get(g.key) || g.items).length;
  let lead;
  let title;
  let sub = "";
  if (g.kind === "batch") {
    lead = `<span class="fav lg-ico">${icon("clock", 22)}</span>`;
    title = `Собрано ${dateText(g.at)}`;
    const sites = new Map();
    for (const it of visAll.get(g.key) || g.items) sites.set(it.site, (sites.get(it.site) || 0) + 1);
    sub = [...sites.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([site, n]) => `${hostLabel(site)} ${n}`)
      .join(" · ");
  } else if (g.kind === "kind") {
    const k = KINDS[g.k] || KINDS.page;
    lead = `<span class="fav lg-ico lg-emoji">${k.icon}</span>`;
    title = k.label;
  } else {
    const smp = g.sample;
    lead = `<span class="fav lg-ico">${favImg(smp.favicon, smp.url)}</span>`;
    title = g.provider ? SITE_NAMES[g.provider] : hostLabel(g.site);
    const kinds = new Map();
    for (const it of visAll.get(g.key) || g.items) if (it.kind !== "page") kinds.set(it.kindLabel, (kinds.get(it.kindLabel) || 0) + 1);
    sub = [...kinds.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([kl, n]) => `${kl.toLowerCase()} ${n}`)
      .join(" · ");
  }
  return `<div class="lg-head">
      <span class="chk lg-chk"><input type="checkbox" ${nSel && nSel === ids.length ? "checked" : ""} data-ind="${nSel > 0 && nSel < ids.length ? 1 : 0}" aria-label="Выбрать всю группу «${esc(title)}»" /><span class="box"></span></span>
      ${lead}
      <span class="lg-name"><span class="lg-title">${dots(title)}</span>${sub ? `<span class="lg-sub">${esc(sub)}</span>` : ""}</span>
      <span class="lg-count">${nSel ? `${nSel} из ${count}` : nLinks(count)}</span>
      <button type="button" class="chev" aria-expanded="${!closed}" aria-label="${closed ? "Развернуть" : "Свернуть"} группу «${esc(title)}»">${icon("chevron", 20)}</button>
    </div>`;
}

/** Переключатели «Плитки / Список» и классы списков. */
function applyLayout() {
  $("open-list").classList.toggle("tiles", st.layout.open === "tiles");
  $("lib-list").classList.toggle("tiles", st.layout.lib === "tiles");
}

/** Обновить, у каких ссылок есть снимок. Возвращает true, если что-то поменялось (новый, переснятый, удалённый). */
async function refreshShots() {
  let stamps;
  try {
    stamps = await shotStamps();
  } catch (e) {
    stamps = new Map();
  }
  const prev = st.shotStamps || new Map();
  const changed = [];
  for (const [k, ts] of stamps) if (prev.get(k) !== ts) changed.push(k);
  for (const k of prev.keys()) if (!stamps.has(k)) changed.push(k);
  st.shotStamps = stamps;
  const had = st.shotKeys;
  st.shotKeys = new Set(stamps.keys());
  if (!changed.length) return false;
  if (prev.size) forgetShotKeys(changed);
  // переснятые — просто подменить картинку там, где она уже показана (без перерисовки и мигания)
  const retaken = changed.filter((k) => had.has(k) && st.shotKeys.has(k));
  for (const k of retaken)
    document.querySelectorAll(`img[data-shot="${CSS.escape(k)}"]`).forEach(async (img) => {
      const u = await shotUrl(k);
      if (u) img.src = u;
    });
  // новый или удалённый снимок — перерисовка нужна, только если такая ссылка сейчас на экране
  const shown = new Set([...st.items.map((it) => it.nkey), ...st.tabs.map((t) => normalizeUrl(t.url))]);
  return changed.some((k) => !retaken.includes(k) && shown.has(k));
}

/** Подставить снимки страниц в миниатюры (после отрисовки). */
function fillShots(root) {
  root.querySelectorAll("img[data-shot]").forEach(async (img) => {
    const u = await shotUrl(img.dataset.shot);
    if (u) {
      img.src = u;
      return;
    }
    // снимок успели удалить — иконка сайта вместо пустой серой области
    const box = img.closest(".thumb, .r-thumb");
    if (!box) return;
    const page = img.dataset.page || "";
    box.classList.remove("shot");
    box.classList.add("icon");
    box.innerHTML = box.classList.contains("r-thumb")
      ? `<span class="fav fav-big">${favImg("", page)}</span>`
      : `<img class="favimg" src="${esc(page ? siteFav(page) : "")}" alt="" />`;
  });
}

/** Перерисовать, сохранив фокус: после щелчка по флажку с клавиатуры фокус не уходит в начало. */
function keepFocus(root, paint) {
  const a = document.activeElement;
  const host = a && root.contains(a) ? a.closest("[data-tab], [data-id], [data-site], [data-g], [data-f], .nav-pick") : null;
  const key =
    host &&
    (host.dataset.tab
      ? `[data-tab="${host.dataset.tab}"]`
      : host.dataset.id
        ? `[data-id="${CSS.escape(host.dataset.id)}"]`
        : host.dataset.site
          ? `[data-site="${CSS.escape(host.dataset.site)}"]`
          : host.dataset.g
            ? `[data-g="${CSS.escape(host.dataset.g)}"]`
          : host.dataset.f
            ? `[data-f="${CSS.escape(host.dataset.f)}"]`
            : host.classList.contains("nav-folders-btn")
              ? ".nav-folders-btn"
              : host.classList.contains("nav-marks-btn")
                ? ".nav-marks-btn"
                : ".nav-sites-btn");
  const role = a && (a.matches("input") ? "input" : a.matches("button.chev") ? "button.chev" : a.matches("a[data-open]") ? "a[data-open]" : a.matches("[data-go]") ? "[data-go]" : a.matches("[data-close]") ? "[data-close]" : a.matches("[data-act]") ? `[data-act="${a.dataset.act}"]` : "");
  // место карточки среди соседних: если её уберут из списка, фокус перейдёт на ту, что встала на её место
  const kind = host && (host.dataset.id ? "[data-id]" : host.dataset.tab ? "[data-tab]" : "");
  const pos = kind ? [...root.querySelectorAll(kind)].indexOf(host) : -1;
  paint();
  if (!key) return;
  let again = root.querySelector(key);
  let near = role;
  if (!again && pos >= 0) {
    const rest = root.querySelectorAll(kind);
    again = rest[Math.min(pos, rest.length - 1)] || null;
    // на соседней — флажок или ссылка, не та же кнопка: зажатый Enter на «Убрать» удалял бы подряд
    near = "input:not(:disabled), a[data-open], [data-go]";
  }
  const target = again && (near ? again.querySelector(near) || again : again);
  if (target && target.focus && !target.disabled && target.getClientRects().length) target.focus({ preventScroll: true });
  fixFocus();
}

/**
 * Фокус потерялся (его кнопку выключили, спрятали или пересоздали — например, «В Telegram» после
 * отправки или «Закрыть дубли», когда дублей не осталось) — не роняем его в начало страницы,
 * а ставим на текущий список: следующий Tab пойдёт с него.
 */
let lastFocus = null;
document.addEventListener("focusin", (e) => {
  if (e.target !== document.body) lastFocus = e.target;
});
function fixFocus() {
  const a = document.activeElement;
  if (a && a !== document.body && !a.disabled && a.getClientRects().length) return;
  if (document.querySelector("dialog[open]") || !lastFocus) return;
  // фокус убрали сознательно (щелчок мышью по пустому месту) — не трогаем
  if (lastFocus.isConnected && !lastFocus.disabled && lastFocus.getClientRects().length) return;
  lastFocus = null;
  $(st.view === "library" ? "lib-list" : "open-list").focus({ preventScroll: true });
}
// окно закрылось и вернуло фокус на кнопку, которую тем временем выключили
document.addEventListener("close", () => setTimeout(fixFocus), true);

// ---------------------------------------------------------------- утилиты

// подсветка ищется в исходном тексте, а не в экранированном («amp» не найдётся внутри &amp;)
function hl(text, q) {
  const raw = String(text ?? "");
  if (!q) return esc(raw);
  const words = q.split(/\s+/).filter((w) => w.length > 1).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!words.length) return esc(raw);
  return raw
    .split(new RegExp(`(${words.join("|")})`, "gi"))
    .map((part, i) => (i % 2 ? `<mark>${esc(part)}</mark>` : esc(part)))
    .join("");
}

function matches(q, ...fields) {
  if (!q) return true;
  const hay = fields.join(" ").toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

const nTabs = (n) => `${n} ${plural(n, "вкладка", "вкладки", "вкладок")}`;
const nTabsAcc = (n) => `${n} ${plural(n, "вкладку", "вкладки", "вкладок")}`;
const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const nLinks = (n) => `${n} ${plural(n, "ссылка", "ссылки", "ссылок")}`;
const nLinksAcc = (n) => `${n} ${plural(n, "ссылку", "ссылки", "ссылок")}`;
const nSites = (n) => `${n} ${plural(n, "сайте", "сайтах", "сайтах")}`;

/** Иконка сайта: своя у вкладки, иначе — из кэша Chrome; не загрузилась — значок «глобус». */
function favImg(url, pageUrl) {
  const src = url || (pageUrl && /^https?:/.test(pageUrl) ? siteFav(pageUrl) : "");
  if (src) return `<img class="fav-img" src="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`;
  return icon("globe", 18);
}

/** Иконка сайта через кэш Chrome (_favicon), если у записи своей нет. */
function siteFav(pageUrl) {
  const u = new URL(chrome.runtime.getURL("/_favicon/"));
  u.searchParams.set("pageUrl", pageUrl);
  u.searchParams.set("size", "32");
  return u.toString();
}

function dateText(ts) {
  const d = new Date(ts);
  const today = new Date();
  const same = d.toDateString() === today.toDateString();
  if (same) return `сегодня, ${d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`;
  return d.toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

let toastTimer = null;
// stay — для долгого действия: висит, пока его не сменит итог (на всякий случай — не дольше 15 минут)
export function toast(text, undo, { stay = false } = {}) {
  const el = $("toast");
  $("toast-text").textContent = text;
  const btn = $("toast-undo");
  btn.hidden = !undo;
  btn.onclick = undo
    ? async () => {
        btn.onclick = null; // второй раз не возвращаем
        hideToast();
        await undo();
      }
    : null;
  el.hidden = false;
  toastMs = stay ? 15 * 60000 : undo ? 8000 : 4000;
  if (!toastBound) {
    toastBound = true;
    // пока подсказка в фокусе (Tab до «Вернуть») или под мышью — не прячем; ушли — отсчёт заново
    const hold = () => clearTimeout(toastTimer);
    const resume = () => {
      if (el.matches(":hover") || el.contains(document.activeElement)) return;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(hideToast, toastMs);
    };
    el.addEventListener("focusin", (e) => {
      hold();
      if (e.relatedTarget && !el.contains(e.relatedTarget)) toastFrom = e.relatedTarget; // куда вернуть фокус
    });
    // Ctrl+Z — «Вернуть» без долгого пути Tab'ом через весь список (в полях ввода — их собственная отмена)
    document.addEventListener("keydown", (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.code !== "KeyZ") return;
      if (el.hidden || btn.hidden || !btn.onclick || document.querySelector("dialog[open]")) return;
      // в текстовых полях Ctrl+Z — их собственная отмена; флажки и кнопки не в счёт
      const a = document.activeElement;
      if (a.matches('textarea, select, input:not([type="checkbox"]):not([type="radio"]):not([type="button"])') || a.isContentEditable) return;
      e.preventDefault();
      btn.onclick();
    });
    el.addEventListener("mouseenter", hold);
    el.addEventListener("focusout", () => setTimeout(resume));
    el.addEventListener("mouseleave", resume);
  }
  clearTimeout(toastTimer);
  if (!el.contains(document.activeElement) && !el.matches(":hover")) toastTimer = setTimeout(hideToast, toastMs);
}
let toastMs = 4000;
let toastBound = false;
let toastFrom = null;
function hideToast() {
  const el = $("toast");
  clearTimeout(toastTimer);
  // фокус был на «Вернуть» — не роняем его в начало страницы, а возвращаем туда, откуда пришли
  const had = el.contains(document.activeElement);
  el.hidden = true;
  if (had) {
    const back = toastFrom && toastFrom.isConnected && !toastFrom.closest("[hidden]") ? toastFrom : $(st.view === "library" ? "lib-list" : "open-list");
    back.focus({ preventScroll: true });
  }
  toastFrom = null;
}

function progress(frac) {
  const p = $("progress");
  if (frac == null) {
    p.hidden = true;
    return;
  }
  p.hidden = false;
  p.firstElementChild.style.width = `${Math.round(frac * 100)}%`;
}

// ---------------------------------------------------------------- данные

async function reloadItems() {
  const d = await load();
  st.items = d.items;
  st.folders = d.folders;
  st.settings = d.settings;
  // действия — только над тем, что есть в разделе: ушедшие из него (удалены, отправлены, сменилась отметка) снимаем.
  // По прежнему разделу — до того, как опустевший сменится на «Все ссылки»
  const byId = new Map(st.items.map((it) => [it.id, it]));
  for (const id of st.libSel) if (!byId.has(id) || !inFilter(byId.get(id))) st.libSel.delete(id);
  if (st.filter.type === "folder" && !st.folders.some((f) => f.id === st.filter.id)) st.filter = { type: "all" };
  if (st.filter.type === "mark" && !st.items.some((it) => it.mark === st.filter.mark)) st.filter = { type: "all" };
}

async function reloadTabs() {
  const me = PANEL ? null : await chrome.tabs.getCurrent();
  st.myTabId = me && me.id;
  // во вкладке окно может смениться (вкладку перетащили); панель всегда в своём окне
  if (me) st.myWindowId = me.windowId;
  else if (st.myWindowId == null) st.myWindowId = (await chrome.windows.getCurrent()).id;
  const q = st.scope === "window" ? { windowId: st.myWindowId } : {};
  st.tabs = await chrome.tabs.query({ ...q, windowType: "normal" }); // попапы и окна приложений не трогаем
  if (st.fileOk == null) st.fileOk = await chrome.extension.isAllowedFileSchemeAccess().catch(() => false);
  // какие ссылки сейчас открыты во вкладках (для «● открыта» и перехода вместо дубля)
  const all = st.scope === "window" ? await chrome.tabs.query({}) : st.tabs;
  st.openKeys = new Set(all.filter((t) => t.url && !t.url.startsWith(EXT)).map((t) => normalizeUrl(t.url)));
  if (st.scope === "all") st.windows = new Set(st.tabs.map((t) => t.windowId)).size;
  // выбор держим только на тех, что ещё можно собрать (вкладка могла закрыться или стать текущей)
  const live = new Set(st.tabs.filter((t) => selectable(t)).map((t) => t.id));
  for (const id of st.openSel) if (!live.has(id)) st.openSel.delete(id);
}

// ---------------------------------------------------------------- «Открытые»

function tabState(t) {
  if (t.id === st.myTabId) return "self";
  const u = untouchable(t, EXT);
  if (u) return u;
  // файлы с диска: без «Доступа к URL файлов» расширение не сможет их потом открыть — не собираем
  if (/^file:/i.test(t.url) && !st.fileOk) return "system";
  // в панели «текущая» — та, что открыта рядом с панелью; во вкладке — с которой открыли сборщик
  if (PANEL ? t.active && t.windowId === st.myWindowId : t.id === st.fromTab) return "current";
  return "";
}

function openGroups() {
  const groups = new Map();
  for (const t of st.tabs) {
    const s = tabState(t);
    if (s && s !== "current") continue; // закреплённые/служебные/сам сборщик — не показываем
    if (!matches(st.q, t.title, t.url)) continue;
    const site = siteOf(t.url);
    if (!groups.has(site)) groups.set(site, []);
    groups.get(site).push(t);
  }
  return [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
}

/** Сайтов мало или идёт поиск — группы показаны раскрытыми. */
function autoOpened(groups = openGroups()) {
  return groups.length <= 3 || !!st.q;
}

function selectable(t) {
  return tabState(t) === "";
}

function renderOpen() {
  const groups = openGroups();
  const list = $("open-list");
  const total = groups.reduce((n, [, ts]) => n + ts.filter(selectable).length, 0);
  $("open-count").textContent = String(st.tabs.filter((t) => tabState(t) === "").length || "");
  $("open-empty").hidden = groups.length > 0;
  const autoOpen = autoOpened(groups);

  const html = groups
    .map(([site, tabs]) => {
      const pick = tabs.filter(selectable);
      const nSel = pick.filter((t) => st.openSel.has(t.id)).length;
      const kinds = new Map();
      for (const t of tabs) {
        const r = recognize(t.url);
        if (r.kind !== "page") kinds.set(r.kindLabel, (kinds.get(r.kindLabel) || 0) + 1);
      }
      const kindsText = [...kinds.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([k, n]) => `${k.toLowerCase()} ${n}`)
        .join(" · ");
      const isOpen = (autoOpen && !st.shutGroups.has(site)) || st.openGroups.has(site);
      const rows = isOpen
        ? tabs
            .map((t) => {
              const s = tabState(t);
              const r = recognize(t.url);
              const tags = [
                r.kind !== "page" ? `<span class="tag kind">${r.icon} ${esc(r.kindLabel)}</span>` : "",
                t.discarded ? `<span class="tag">${icon("sleep", 14)}усыплена</span>` : "",
                t.audible ? `<span class="tag">${icon("sound", 14)}звук</span>` : "",
                s === "current" ? `<span class="tag">текущая</span>` : "",
              ].join("");
              let path = t.url;
              try {
                const u = new URL(t.url);
                path = decodeURI(u.pathname + u.search);
              } catch (e) {
                /* как есть */
              }
              const key = normalizeUrl(t.url);
              // в плитках — снимок страницы (если вы на неё заходили) или крупная иконка сайта
              const thumb = st.shotKeys.has(key)
                ? `<span class="r-thumb shot"><img class="cover" data-shot="${esc(key)}" data-page="${esc(t.url)}" alt="" /></span>`
                : `<span class="r-thumb icon"><span class="fav fav-big">${favImg(t.favIconUrl, t.url)}</span></span>`;
              return `<label class="row${s ? " off" : ""}" data-tab="${t.id}">
                ${thumb}
                <span class="chk"><input type="checkbox" ${st.openSel.has(t.id) ? "checked" : ""} ${s ? "disabled" : ""} aria-label="Выбрать вкладку" /><span class="box"></span></span>
                <span class="fav">${favImg(t.favIconUrl, t.url)}</span>
                <span class="r-text"><span class="r-title">${hl(t.title || t.url, st.q)}</span><span class="r-url">${hl(path, st.q)}</span></span>
                <span class="tags">${tags}</span>
                <span class="r-acts">
                  <button type="button" class="icon-btn r-go" data-go title="Перейти к этой вкладке (или двойной щелчок)" aria-label="Перейти к вкладке ${esc(t.title || t.url)}">${icon("external", 18)}</button>
                  ${s ? "" : `<button type="button" class="icon-btn r-close" data-close${st.collecting ? ' aria-disabled="true"' : ""} title="Закрыть вкладку, не сохраняя в список (можно вернуть)" aria-label="Закрыть вкладку ${esc(t.title || t.url)}">${icon("close", 18)}</button>`}
                </span>
              </label>`;
            })
            .join("")
        : "";
      return `<section class="group${isOpen ? " open" : ""}" data-site="${esc(site)}">
        <div class="g-head">
          <span class="chk g-chk"><input type="checkbox" ${pick.length && nSel === pick.length ? "checked" : ""} ${pick.length ? "" : "disabled"} data-ind="${nSel > 0 && nSel < pick.length ? 1 : 0}" aria-label="Выбрать все вкладки ${esc(site)}" /><span class="box"></span></span>
          <span class="fav">${favImg((tabs.find((t) => t.favIconUrl) || {}).favIconUrl, tabs[0].url)}</span>
          <span class="g-name"><span class="g-title" title="${esc(hostLabel(site))}">${dots(hostLabel(site))}</span>${kindsText ? `<span class="g-kinds">${esc(kindsText)}</span>` : ""}</span>
          <span class="g-count">${nSel ? `${nSel} из ${pick.length}` : tabs.length}<span class="g-count-w"> ${nSel ? "" : plural(tabs.length, "вкладка", "вкладки", "вкладок")}</span></span>
          <button type="button" class="chev" aria-expanded="${isOpen}" aria-label="${isOpen ? "Свернуть" : "Показать"} вкладки ${esc(hostLabel(site))}">${icon("chevron", 20)}</button>
          ${isOpen ? "" : `<span class="g-list">${tabs
            .slice(0, 3)
            .map((t) => `<span>${esc(t.title || t.url)}</span>`)
            .join("")}${tabs.length > 3 ? `<span class="g-more">и ещё ${tabs.length - 3}</span>` : ""}</span>`}
        </div>
        <div class="g-rows">${rows}</div>
      </section>`;
    })
    .join("");
  if (html !== st.openHtml) {
    st.openHtml = html;
    keepFocus(list, () => (list.innerHTML = html));
    markMenu();
  }
  list.querySelectorAll('input[data-ind="1"]').forEach((i) => (i.indeterminate = true));
  fillShots(list);

  const sel = st.openSel.size;
  const all = $("open-all");
  all.checked = total > 0 && sel >= total;
  all.indeterminate = sel > 0 && sel < total;
  all.disabled = total === 0;
  $("open-summary").innerHTML = `${esc(nTabs(total))}${st.scope === "window" ? " в этом окне" : `<span class="s-more"> на ${esc(nSites(groups.length))}</span>`}`;
  $("open-summary").classList.toggle("keep", st.scope === "window"); // показаны не все вкладки — об этом видно всегда
  $("open-picked").innerHTML = `Выбрано <b>${sel}</b> из ${total}`;
  $("open-pick").hidden = !sel;
  // дубли: одна и та же страница открыта несколько раз
  const dups = findDuplicates(st.tabs.filter((t) => tabState(t) === ""), normalizeUrl);
  st.dups = dups.close;
  $("dups-btn").hidden = !dups.close.length;
  $("dups-label").textContent = `Закрыть дубли (${dups.close.length})`;
  $("dups-btn").disabled = !!st.collecting;
  $("collect-btn").disabled = !sel || !!st.collecting;
  $("sleep-btn").disabled = !sel || !!st.collecting;
  $("close-btn").disabled = !sel || !!st.collecting;
  fixFocus();
}

/** Перейти к открытой вкладке. В панели панель остаётся, во вкладке сборщика — переключаемся. */
async function goTab(tabId) {
  const r = await chrome.runtime.sendMessage({ type: "focus-tab", tabId }).catch(() => null);
  if (!r || !r.ok) toast("Эта вкладка уже закрыта");
}

function visibleSelectable() {
  return openGroups().flatMap(([, ts]) => ts.filter(selectable));
}

/**
 * Shift+щелчок — как в проводнике и почте: всем строкам от прошлой отмеченной (anchor) до этой —
 * то же состояние, что у прошлой (отмечали — отмечаются, снимали — снимаются). Выбор с тех пор сбросили
 * (усыпили, сменили раздел) — прошлая не отмечена, но и снимать нечего: отмечаем. order — строки по порядку на экране.
 * Прошлой нет на экране (свернули группу, сменился поиск) — false: тогда просто переключаем одну.
 */
function pickRange(sel, order, anchor, id) {
  const a = order.indexOf(anchor);
  const b = order.indexOf(id);
  if (anchor == null || a < 0 || b < 0) return false;
  const on = sel.has(anchor) || !sel.has(id);
  for (const x of order.slice(Math.min(a, b), Math.max(a, b) + 1)) on ? sel.add(x) : sel.delete(x);
  return true;
}

// ---------------------------------------------------------------- действия над вкладками
// Одни и те же — из кнопок над списком (выбранные), с кнопки на строке и из меню по правому щелчку.

/** Свежие вкладки по номерам — только те, что ещё можно трогать. */
function liveTabs(ids) {
  const want = new Set(ids);
  return st.tabs.filter((t) => want.has(t.id) && selectable(t));
}

/** Идёт сбор, закрытие или усыпление — второе не начинаем, но говорим об этом (пункты меню доступны всегда). */
function busyNow() {
  if (st.collecting) toast("Ещё идёт прошлое действие с вкладками — подождите пару секунд");
  return !!st.collecting;
}

async function collectNow(tabs) {
  if (!tabs.length || busyNow()) return;
  st.collecting = true;
  renderOpen();
  let res;
  try {
    res = await navigator.locks.request("tc-collect", () => collectTabs(tabs, { onProgress: (d, n) => progress(d / n) }));
  } catch (e) {
    toast("Не получилось собрать вкладки — они остались открытыми.");
    return;
  } finally {
    st.collecting = false;
    progress(null);
    renderOpen();
  }
  for (const t of tabs) st.openSel.delete(t.id);
  await reloadItems();
  await reloadTabs();
  render();
  const extra = [
    res.merged ? `${res.merged} уже были в списке` : "",
    res.kept ? `${res.kept} с недописанным текстом оставлены открытыми` : "",
    res.unchecked ? `${res.unchecked} не успели проверить — оставлены открытыми` : "",
    res.moved ? `${res.moved} — вы на них перешли или они сменили страницу, оставлены открытыми` : "",
    res.stuck ? `${res.stuck} ${plural(res.stuck, "просит", "просят", "просят")} подтвердить закрытие — оставлены открытыми` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const closed = res.closed.slice().sort((a, b) => a.windowId - b.windowId || a.index - b.index); // вкладки с черновиками не закрывались — их и не открываем
  toast(`Собрано: ${nTabs(tabs.length)}${extra ? ` (${extra})` : ""}`, async () => {
    // «Вернуть»: открыть закрытые вкладки обратно (усыплёнными, в прежних окнах, на месте прокрутки) и убрать добавленные записи
    const back = await chrome.runtime.sendMessage({ type: "open", items: closed, lazy: true, force: true, restore: true, windowId: st.myWindowId }).catch(() => null);
    // убираем из списка только то, что действительно снова открылось (файл с диска может не открыться)
    const reopened = new Set((back && back.opened) || []);
    const added = new Set(res.ids);
    // остальные добавленные вкладки оставались открытыми; какую-то с тех пор закрыли — её ссылку не трогаем
    const openNow = new Set((await chrome.tabs.query({}).catch(() => [])).map((t) => normalizeUrl(t.url || "")));
    const stayed = st.items.filter((it) => added.has(it.id) && !res.items.some((x) => x.id === it.id) && openNow.has(normalizeUrl(it.url)));
    await removeItems([...res.items.filter((it) => added.has(it.id) && reopened.has(it.url)), ...stayed].map((it) => it.id));
    await reloadItems();
    await reloadTabs();
    render();
  });
  runEnrich();
  if (tabs.length >= 20) chrome.runtime.sendMessage({ type: "backup-soon" }).catch(() => {});
}

async function sleepNow(tabs) {
  if (!tabs.length || busyNow()) return;
  st.collecting = true;
  renderOpen();
  let res;
  try {
    res = await sleepTabs(tabs, (d, n) => progress(d / n));
  } catch (e) {
    res = null;
  } finally {
    st.collecting = false;
    progress(null);
  }
  if (!res) {
    renderOpen();
    return toast("Не получилось усыпить вкладки");
  }
  for (const t of tabs) st.openSel.delete(t.id);
  await reloadTabs();
  renderOpen();
  const why = [
    res.drafts ? `${res.drafts} — с недописанным текстом` : "",
    res.audible ? `${res.audible} — со звуком` : "",
    res.unknown ? `${res.unknown} — не успели проверить` : "",
    tabs.some((t) => t.active) ? "активные — Chrome их не выгружает" : "",
  ].filter(Boolean);
  toast(`Усыплено: ${nTabs(res.n)}${why.length ? `. Не тронуты: ${why.join(", ")}` : ""}`);
}

/** Просто закрыть — без сохранения в список; «Вернуть» откроет их в прежних окнах на прежних местах. */
async function closeNow(tabs) {
  if (!tabs.length || busyNow()) return;
  st.collecting = true;
  renderOpen();
  let res;
  try {
    // тот же замок, что у сбора: вкладку не закроют дважды из двух окон сборщика
    res = await navigator.locks.request("tc-collect", () => closeTabs(tabs, (d, n) => tabs.length > 3 && progress(d / n)));
  } catch (e) {
    res = null;
  } finally {
    st.collecting = false;
    progress(null);
  }
  if (res) for (const t of tabs) st.openSel.delete(t.id); // не вышло — выбор оставляем
  await reloadTabs();
  renderOpen();
  if (!res) return toast("Не получилось закрыть вкладки");
  const kept = [
    res.drafts && `${res.drafts} с недописанным текстом`,
    res.unknown && `${res.unknown} не удалось проверить`,
    res.moved && `${res.moved} — вы на них перешли или они сменили страницу`,
    res.stuck && `${res.stuck} ${plural(res.stuck, "просит", "просят", "просят")} подтвердить закрытие`,
  ]
    .filter(Boolean)
    .join(", ");
  const closed = res.closed;
  if (!closed.length) return toast(kept ? `Не закрыто — оставлены открытыми: ${kept}` : "Эти вкладки уже закрыты");
  const name = closed.length === 1 && tabs.length === 1 ? `«${short(tabs[0].title || tabs[0].url, 60)}»` : "";
  toast(name ? `Закрыта ${name}` : `Закрыто: ${nTabs(closed.length)}${kept ? ` (оставлены открытыми: ${kept})` : ""}`, async () => {
    // force: такая же страница может быть открыта в другой вкладке — вернуть нужно именно закрытые,
    // в их окна и на их места (по порядку, чтобы номера мест не сбивались)
    const back = closed.slice().sort((a, b) => a.windowId - b.windowId || a.index - b.index);
    await chrome.runtime.sendMessage({ type: "open", items: back, lazy: true, force: true, restore: true, windowId: st.myWindowId }).catch(() => {});
  });
}

/** Отправить вкладки в Telegram (каждую — своей ссылкой, по очереди), итог — подсказкой. */
async function sendTabsNow(ids, btn) {
  if (btn) {
    if (btn.getAttribute("aria-busy") === "true") return;
    btn.setAttribute("aria-busy", "true"); // сразу: двойной щелчок не отправит дважды
  }
  try {
    const busy = await navigator.locks.query().then((q) => q.held.some((l) => l.name === "tc-send"), () => false);
    const what = btn ? "текущая вкладка" : ids.length === 1 ? "вкладка" : nTabs(ids.length);
    let said = "";
    // подсказку с «Вернуть» от другого действия ходом отправки не затираем
    const say = (text) => ($("toast").hidden || !said || $("toast-text").textContent === said) && toast((said = text), undefined, { stay: true });
    const slow = setTimeout(() => say(`Всё ещё отправляю ${btn ? "текущую вкладку" : ids.length === 1 ? "вкладку" : nTabsAcc(ids.length)}: если бот спал, он просыпается до минуты`), 12000);
    say(busy ? `Идёт другая отправка — ${what} уйдёт сразу после неё…` : `Отправляю ${btn ? "текущую вкладку" : ids.length === 1 ? "вкладку" : nTabsAcc(ids.length)} в Telegram…`);
    // итог ждёт, пока видно чужое «Вернуть»: иначе закрытое тем временем было бы уже не вернуть
    const finish = async (text) => {
      while (!$("toast").hidden && !$("toast-undo").hidden) await new Promise((r) => setTimeout(r, 300));
      toast(text);
    };
    const results = [];
    for (const tabId of ids) {
      if (results.length) say(`Отправляю в Telegram: ${results.length + 1} из ${ids.length}…`);
      results.push((await chrome.runtime.sendMessage({ type: "send-tab", tabId }).catch(() => null)) || { ok: false, text: "не получилось — попробуйте ещё раз." });
      clearTimeout(slow);
      if (results[results.length - 1].fatal) break; // нет связи или бот просит подождать — с остальными будет то же
    }
    if (ids.length === 1) {
      const r = results[0];
      const name = r.title ? `«${short(r.title, 60)}»` : "Вкладка";
      return void finish(r.ok ? `${name} — в Telegram${r.text ? `, ${r.text}` : ""}` : `Не отправлено: ${r.text}`);
    }
    const ok = results.filter((r) => r.ok).length;
    const bad = results.find((r) => !r.ok);
    void finish(ok === ids.length ? `В Telegram: ${nTabsAcc(ok)}` : `В Telegram: ${ok} из ${ids.length}. ${bad.fatal ? "Остановлено" : "Не отправлено"}: ${bad.text}`);
  } finally {
    if (btn) btn.removeAttribute("aria-busy");
    await reloadItems(); // отправленные появились в «Собранных» с отметкой «В Telegram»
    renderLib();
  }
}

// ---------------------------------------------------------------- меню по правому щелчку на вкладках
let tabMenu = null; // { ids, site } — над какими вкладками действуем (site — меню открыто с заголовка сайта)

/** Подсветить строки, над которыми открыто меню; список перерисовался — заново, и фокус вернётся на новую строку. */
function markMenu() {
  if ($("folder-menu").hidden || $("folder-menu").dataset.kind !== "tab" || !tabMenu) return;
  const list = $("open-list");
  const head = tabMenu.site && list.querySelector(`[data-site="${CSS.escape(tabMenu.site)}"] .g-head`);
  const rows = tabMenu.site ? [head] : [...list.querySelectorAll(".row")].filter((r) => tabMenu.ids.includes(Number(r.dataset.tab)));
  rows.forEach((x) => x && x.classList.add("menu-on"));
  if (menuOpener && !menuOpener.isConnected && rows[0]) menuOpener = rows[0].querySelector("input:not(:disabled), [data-go], .chev") || menuOpener;
}

function showTabMenu(e, ids, { opener, site } = {}) {
  closeMenu(); // прежнее меню (например, «Отметка») — закрыто как следует, с aria-expanded
  const menu = $("folder-menu");
  const tabs = ids.map((id) => st.tabs.find((t) => t.id === id)).filter(Boolean);
  if (!tabs.length) return;
  const can = tabs.filter(selectable);
  const many = tabs.length > 1;
  const n = (k) => (many ? `<span class="m-count">${k}</span>` : "");
  const allSel = can.length > 0 && can.every((t) => st.openSel.has(t.id));
  const web = tabs.filter((t) => /^https?:/i.test(t.url || ""));
  const sleepy = can.filter((t) => !t.discarded);
  const b = (act, ic, text, k, cls = "") => `<button type="button" data-tm="${act}"${cls ? ` class="${cls}"` : ""}>${icon(ic, 18)}<span class="m-label">${text}</span>${k == null ? "" : n(k)}</button>`;
  menu.dataset.kind = "tab";
  menu.innerHTML = [
    many ? "" : b("go", "external", "Перейти к вкладке"),
    web.length ? b("send", "send", "Отправить в Telegram", web.length) : "",
    can.length ? "<hr />" : "",
    can.length ? b("collect", "collect", "Собрать и закрыть", can.length) : "",
    can.length ? b("close", "close", "Закрыть, не сохраняя", can.length, "m-danger") : "",
    sleepy.length ? b("sleep", "sleep", "Усыпить", sleepy.length) : "",
    can.length ? "<hr />" : "",
    can.length ? b("select", allSel ? "minus" : "check", allSel ? (site ? "Снять выбор с вкладок сайта" : "Снять выбор") : site ? "Выбрать все вкладки сайта" : "Выбрать") : "",
  ]
    .join("")
    .replace(/^(<hr \/>)+|(<hr \/>)+$/g, "")
    .replace(/(<hr \/>){2,}/g, "<hr />");
  if (!menu.innerHTML.trim()) return;
  tabMenu = { ids: tabs.map((t) => t.id), site };
  // мышью — где щёлкнули; с клавиатуры (Shift+F10, клавиша меню) — под строкой
  const box = (opener.closest(".row, .g-head") || opener).getBoundingClientRect(); // строка, по которой щёлкнули
  const inside = e.clientX >= box.left && e.clientX <= box.right && e.clientY >= box.top && e.clientY <= box.bottom;
  placeMenu(opener, inside ? { x: e.clientX, y: e.clientY } : { x: box.left + 16, y: Math.min(box.bottom, box.top + 56) });
  markMenu();
}

async function runTabMenu(act) {
  const ids = tabMenu ? tabMenu.ids : [];
  closeMenu(true);
  const tabs = ids.map((id) => st.tabs.find((t) => t.id === id)).filter(Boolean);
  if (!tabs.length) return;
  if (act === "go") return goTab(tabs[0].id);
  if (act === "send") return sendTabsNow(tabs.filter((t) => /^https?:/i.test(t.url || "")).map((t) => t.id));
  if (act === "collect") return collectNow(liveTabs(ids));
  if (act === "close") return closeNow(liveTabs(ids));
  if (act === "sleep") return sleepNow(liveTabs(ids).filter((t) => !t.discarded));
  if (act === "select") {
    const can = liveTabs(ids);
    const allSel = can.every((t) => st.openSel.has(t.id));
    for (const t of can) allSel ? st.openSel.delete(t.id) : st.openSel.add(t.id);
    if (can.length === 1) st.openAnchor = can[0].id;
    renderOpen();
  }
}

function bindOpen() {
  $("open-list").addEventListener("click", (e) => {
    const head = e.target.closest(".g-head");
    if (head) {
      st.lastRowClick = null; // щелчок по заголовку сайта — второй щелчок по вкладке не «двойной»
      const group = head.parentElement;
      const site = group.dataset.site;
      if (e.target.closest(".g-chk")) {
        e.preventDefault();
        const tabs = openGroups().find(([s]) => s === site)?.[1].filter(selectable) || [];
        const allOn = tabs.every((t) => st.openSel.has(t.id));
        for (const t of tabs) allOn ? st.openSel.delete(t.id) : st.openSel.add(t.id);
      } else {
        // сайтов мало или идёт поиск — группы раскрыты сами, но свернуть можно и их
        const opening = !st.openGroups.has(site) && (!autoOpened() || st.shutGroups.has(site));
        st.openGroups[opening ? "add" : "delete"](site);
        st.shutGroups[opening ? "delete" : "add"](site);
        return void fold(() => $("open-list").querySelector(`[data-site="${CSS.escape(site)}"]`), opening, renderOpen);
      }
      renderOpen();
      return;
    }
    const go = e.target.closest("[data-go]");
    if (go) {
      e.preventDefault();
      return goTab(Number(go.closest(".row").dataset.tab));
    }
    const cl = e.target.closest("[data-close]");
    if (cl) {
      e.preventDefault();
      if (e.detail > 1) return; // двойной щелчок: первая закрылась, под мышью уже крестик соседней
      return closeNow(liveTabs([Number(cl.closest(".row").dataset.tab)]));
    }
    const row = e.target.closest(".row");
    if (!row) return;
    // Ctrl+щелчок — добавить или убрать одну, Shift+щелчок — диапазон от прошлой отмеченной
    if ((e.shiftKey || e.ctrlKey || e.metaKey) && !row.classList.contains("off")) {
      e.preventDefault();
      st.lastRowClick = null;
      const id = Number(row.dataset.tab);
      const order = [...$("open-list").querySelectorAll(".row:not(.off)")].map((r) => Number(r.dataset.tab));
      if (!(e.shiftKey && pickRange(st.openSel, order, st.openAnchor, id))) st.openSel.has(id) ? st.openSel.delete(id) : st.openSel.add(id);
      st.openAnchor = id;
      renderOpen();
      return;
    }
    // двойной щелчок — перейти к вкладке. Ловим по счётчику щелчков (e.detail): после первого
    // щелчка строка перерисовывается, и обычное событие dblclick до списка не доходит.
    // Переход — только если оба щелчка по одной строке и не по флажку; тройной — ничего.
    const id0 = Number(row.dataset.tab);
    const onChk = !!e.target.closest(".chk");
    if (e.detail > 2) {
      e.preventDefault();
      return;
    }
    const double = e.detail === 2 && !onChk && st.lastRowClick === id0;
    if (e.detail <= 1) st.lastRowClick = onChk ? null : id0;
    if (e.detail === 2 && !double) st.lastRowClick = null;
    if (!row.classList.contains("off")) {
      e.preventDefault();
      const id = Number(row.dataset.tab);
      // второй щелчок возвращает выбор как было — двойной щелчок выбор не меняет
      st.openSel.has(id) ? st.openSel.delete(id) : st.openSel.add(id);
      st.openAnchor = id;
      renderOpen();
    }
    if (double) goTab(Number(row.dataset.tab));
  });
  // Shift+щелчок не выделяет текст строк
  $("open-list").addEventListener("mousedown", (e) => {
    if (e.shiftKey && e.target.closest(".row, .g-head")) e.preventDefault();
  });
  // правый щелчок по вкладке — меню её действий; по выбранной (из нескольких) — над всеми выбранными;
  // по заголовку сайта — над всеми вкладками сайта
  $("open-list").addEventListener("contextmenu", (e) => {
    const row = e.target.closest(".row");
    const head = !row && e.target.closest(".g-head");
    if (!row && !head) return;
    e.preventDefault();
    if (row) {
      const id = Number(row.dataset.tab);
      const sel = st.openSel.has(id) && st.openSel.size > 1 ? liveTabs([...st.openSel]).map((t) => t.id) : [id];
      const opener = row.querySelector("input:not(:disabled), [data-go]");
      return showTabMenu(e, sel, { opener });
    }
    const site = head.parentElement.dataset.site;
    const tabs = (openGroups().find(([s]) => s === site) || [, []])[1];
    showTabMenu(e, tabs.map((t) => t.id), { opener: head.querySelector(".g-chk input:not(:disabled), .chev"), site });
  });
  $("open-all").addEventListener("change", (e) => {
    const tabs = visibleSelectable();
    if (e.target.checked) tabs.forEach((t) => st.openSel.add(t.id));
    else st.openSel.clear();
    renderOpen();
  });

  $("collect-btn").addEventListener("click", () => collectNow(liveTabs([...st.openSel])));
  $("close-btn").addEventListener("click", () => closeNow(liveTabs([...st.openSel])));

  $("dups-btn").addEventListener("click", async () => {
    const list = (st.dups || []).slice();
    if (!list.length || st.collecting) return;
    const pages = new Set(list.map((t) => normalizeUrl(t.url))).size;
    if (!(await confirmDlg(`Закрыть дубли: ${nTabsAcc(list.length)}?`, `Эти страницы (${pages}) открыты несколько раз — останется по одной копии: закреплённая, активная или та, где вы были последним. Вкладки с недописанным текстом не закроются.`, "Закрыть дубли"))) return;
    st.collecting = true;
    renderOpen();
    const closed = [];
    const closing = new Set(); // закрытые и закрываемые прямо сейчас (воркеры идут параллельно)
    let skipped = 0;
    let unknown = 0;
    let stuck = 0;
    try {
      // пока было открыто окно подтверждения, вкладки могли измениться — пересчитываем по свежему
      // списку, но закрываем только те, что были в подтверждённом числе
      const agreed = new Set(list.map((t) => t.id));
      await reloadTabs();
      const fresh = findDuplicates(st.tabs.filter((t) => tabState(t) === ""), normalizeUrl).close.filter((t) => agreed.has(t.id));
      const queue = fresh.slice();
      const worker = async () => {
        while (queue.length) {
          const t = queue.shift();
          // состояние — свежее: спящую копию могли разбудить и начать в ней писать
          const cur = await chrome.tabs.get(t.id).catch(() => null);
          if (!cur) continue;
          const { draft: d, y } = await pageCheck(cur);
          if (d !== "no") {
            d === "yes" ? skipped++ : unknown++; // недописанный текст или не успели проверить — не трогаем
            continue;
          }
          // пока проверяли, на вкладку могли перейти или открыть в ней другую страницу
          const now = await chrome.tabs.get(t.id).catch(() => null);
          if (!now || now.active || now.pinned || now.audible || now.url !== t.url) continue;
          // оставляемую копию могли закрыть, пока проверяли черновик, — тогда эту не трогаем.
          // Себя отмечаем ДО поиска копий: две копии не сочтут друг друга оставленными
          const key = normalizeUrl(t.url);
          closing.add(t.id);
          const twins = (await chrome.tabs.query({ windowType: "normal" }).catch(() => [])).filter((x) => !closing.has(x.id) && !x.incognito && normalizeUrl(x.url || "") === key);
          if (!twins.length) {
            closing.delete(t.id);
            continue;
          }
          if ((await removeTabs([t.id])).has(t.id)) closed.push({ url: t.url, windowId: now.windowId, index: t.index, scrollY: y });
          else stuck++; // страница спрашивает «Покинуть сайт?»
        }
      };
      await navigator.locks.request("tc-collect", () => Promise.all(Array.from({ length: Math.min(8, queue.length) }, worker)));
    } finally {
      st.collecting = false;
      await reloadTabs();
      renderOpen();
    }
    const kept = [skipped && `${skipped} с недописанным текстом`, unknown && `${unknown} не удалось проверить`, stuck && `${stuck} ${plural(stuck, "просит", "просят", "просят")} подтвердить закрытие`].filter(Boolean).join(", ");
    toast(`Закрыто дублей: ${closed.length}${kept ? ` (оставлены: ${kept})` : ""}`, closed.length ? async () => {
      // force: такая страница открыта (оставленная копия), но вернуть нужно именно закрытые копии
      // в прежние окна и на прежние места (по порядку, чтобы номера мест не сбивались)
      const back = closed.slice().sort((a, b) => a.windowId - b.windowId || a.index - b.index);
      await chrome.runtime.sendMessage({ type: "open", items: back, lazy: true, force: true, restore: true, windowId: st.myWindowId }).catch(() => {});
    } : undefined);
  });

  $("sleep-btn").addEventListener("click", () => sleepNow(liveTabs([...st.openSel])));
}

// ---------------------------------------------------------------- «Собранные»

function inFilter(it, f = st.filter) {
  if (f.type === "unsent") return !it.sentAt;
  if (f.type === "sent") return !!it.sentAt;
  if (f.type === "folder") return it.folder === f.id;
  if (f.type === "site") return it.site === f.site && (!f.kind || it.kind === f.kind);
  if (f.type === "mark") return it.mark === f.mark;
  return true;
}

function libVisible() {
  return st.items.filter((it) => inFilter(it) && matches(st.q, it.title, it.description, it.meta, it.url, it.siteName, it.kindLabel));
}

function navItem(f, label, count, lead = "", sub = false, extra = "") {
  const cur =
    st.filter.type === f.type &&
    (f.type !== "folder" || st.filter.id === f.id) &&
    (f.type !== "site" || (st.filter.site === f.site && (st.filter.kind || "") === (f.kind || ""))) &&
    (f.type !== "mark" || st.filter.mark === f.mark);
  return `<button type="button" class="nav-item${sub ? " sub" : ""}${extra ? " " + extra : ""}" aria-current="${cur}" title="${esc(label)}" aria-label="${esc(`${label}: ${count}`)}" data-f='${esc(JSON.stringify(f))}'>
    ${lead || "<span></span>"}<span class="n-label">${esc(label)}</span><span class="n-count">${count}</span></button>`;
}

function renderSide() {
  const items = st.items;
  const sent = items.filter((it) => it.sentAt).length;
  let h = "";
  h += navItem({ type: "all" }, "Все ссылки", items.length, `<span class="nav-emoji">${icon("list", 18)}</span>`, false, "nav-main");
  h += navItem({ type: "unsent" }, "Не отправлены", items.length - sent, `<span class="nav-emoji">${icon("inbox", 18)}</span>`, false, "nav-main");
  h += navItem({ type: "sent" }, "В Telegram", sent, `<span class="nav-emoji">${icon("send", 18)}</span>`, false, "nav-main");
  // узко: эти три — одной кнопкой с меню
  const main = { all: "Все", unsent: "Не отправлены", sent: "В Telegram" }[st.filter.type];
  const mainN = { all: items.length, unsent: items.length - sent, sent }[st.filter.type] ?? items.length;
  h += `<button type="button" class="nav-item nav-pick nav-all-btn${main ? " on" : ""}${st.filter.type === "all" ? " all" : ""}" aria-haspopup="menu" aria-current="${!!main}" title="Все ссылки, не отправленные, отправленные в Telegram" aria-label="${main ? `Показаны: ${main}, ${mainN}` : "Все ссылки"}" aria-expanded="false">
    <span class="n-label">${main || "Все"}</span><span class="n-num">${mainN}</span><span class="n-count">${icon("chevron", 14)}</span></button>`;
  // отметки — появляются, когда отмечена хоть одна ссылка
  const markCount = Object.fromEntries(MARKS.map((m) => [m, items.filter((it) => it.mark === m).length]));
  if (MARKS.some((m) => markCount[m])) {
    for (const m of MARKS) h += navItem({ type: "mark", mark: m }, MARK_NAV[m], markCount[m], `<span class="nav-emoji">${MARK_ICON[m]}</span>`, false, "nav-mark");
    const curMark = st.filter.type === "mark" ? st.filter.mark : "";
    h += `<button type="button" class="nav-item nav-pick nav-marks-btn${curMark ? " on" : ""}" aria-haspopup="menu" aria-current="${!!curMark}" title="${curMark ? MARK_NAV[curMark] : "Отметки"}" aria-label="${curMark ? `Отметка: ${MARK_NAV[curMark]}` : "Отметки"}" aria-expanded="false">
      <span class="nav-emoji">${icon("star", 18)}</span><span class="n-label">${curMark ? MARK_NAV[curMark] : "Отметки"}</span><span class="n-count">${icon("chevron", 14)}</span></button>`;
  }
  // узко: папки — одной кнопкой с меню (как сайты)
  const curFolder = st.filter.type === "folder" ? st.folders.find((f) => f.id === st.filter.id) : null;
  h += `<button type="button" class="nav-item nav-pick nav-folders-btn${curFolder ? " on" : ""}" aria-haspopup="menu" aria-current="${!!curFolder}" title="${curFolder ? esc(curFolder.name) : "Папки"}" aria-label="${curFolder ? esc(`Папка: ${curFolder.name}`) : "Папки"}" aria-expanded="false">
    <span class="nav-emoji">${icon("folder", 18)}</span><span class="n-label">${curFolder ? esc(curFolder.name) : "Папки"}</span><span class="n-count">${icon("chevron", 14)}</span></button>`;

  h += `<div class="side-h"><span>Папки</span><button type="button" class="icon-btn" id="folder-new" title="Новая папка" aria-label="Новая папка">${icon("plus", 18)}</button></div>`;
  if (!st.folders.length) h += `<p class="side-empty">Пока нет. Выберите ссылки и нажмите «В папку».</p>`;
  for (const f of st.folders) {
    h += navItem({ type: "folder", id: f.id }, f.name, items.filter((it) => it.folder === f.id).length, `<span class="nav-emoji">${icon("folder", 18)}</span>`, false, "nav-folder");
  }

  const sites = new Map();
  for (const it of items) {
    if (!sites.has(it.site)) sites.set(it.site, { n: 0, kinds: new Map(), sample: it });
    const s = sites.get(it.site);
    s.n++;
    s.kinds.set(it.kind, (s.kinds.get(it.kind) || 0) + 1);
    if (!s.sample.favicon && it.favicon) s.sample = it;
  }
  const siteList = [...sites.entries()].sort((a, b) => b[1].n - a[1].n);
  // известные сайты — по имени (Shikimori), остальные — по адресу: «Тестовый блог» на трёх хостах не сольётся
  const baseLabel = (site) => siteTitle(site); // как у заголовков групп
  const labelCount = new Map();
  for (const [site, s] of siteList) labelCount.set(baseLabel(site, s), (labelCount.get(baseLabel(site, s)) || 0) + 1);
  // две «Википедии» (ru и en) — с адресом, чтобы отличать
  // имя совпадает с адресом (hh.ru и spb.hh.ru) — адрес вместо «hh.ru · hh.ru»
  const labelOf = (site, s) => {
    const b = baseLabel(site, s);
    return labelCount.get(b) > 1 ? (b === site ? site : `${b} · ${site}`) : b;
  };
  st.siteList = siteList.map(([site, s]) => ({ site, label: labelOf(site, s), n: s.n, sample: s.sample }));
  // на узком экране сайты — не длинной лентой, а одной кнопкой с меню
  if (sites.size) {
    const curSite = st.filter.type === "site" ? st.siteList.find((x) => x.site === st.filter.site) : null;
    h += `<button type="button" class="nav-item nav-pick nav-sites-btn${curSite ? " on" : ""}" aria-haspopup="menu" aria-current="${!!curSite}" title="${curSite ? esc(curSite.label) : "Сайты"}" aria-label="${curSite ? esc(`Сайт: ${curSite.label}`) : "Сайты"}" aria-expanded="false">
      <span class="nav-emoji">${icon("globe", 18)}</span><span class="n-label">${curSite ? esc(curSite.label) : "Сайты"}</span><span class="n-count">${icon("chevron", 14)}</span></button>`;
    h += `<div class="side-h"><span>Сайты</span></div>`;
  }
  for (const [site, s] of siteList) {
    const lead = `<span class="fav">${favImg(s.sample.favicon, s.sample.url)}</span>`;
    h += navItem({ type: "site", site }, labelOf(site, s), s.n, lead, false, "nav-site");
    if (st.filter.type === "site" && st.filter.site === site && s.kinds.size > 1) {
      for (const [kind, n] of [...s.kinds.entries()].sort((a, b) => b[1] - a[1])) {
        const k = KINDS[kind] || KINDS.page;
        h += navItem({ type: "site", site, kind }, k.label, n, `<span class="nav-emoji">${k.icon}</span>`, true, "nav-site");
      }
    }
  }
  if (h !== st.sideHtml) {
    st.sideHtml = h;
    keepFocus($("side-nav"), () => ($("side-nav").innerHTML = h));
    fitRow($("side-nav"), 3);
    // меню «Папки»/«Сайты» открыто — его кнопка пересоздана: привязываем к новой
    const menu = $("folder-menu");
    if (!menu.hidden && ["main-pick", "folder-pick", "sites", "mark-pick"].includes(menu.dataset.kind)) {
      const btn = $("side-nav").querySelector({ "main-pick": ".nav-all-btn", sites: ".nav-sites-btn", "folder-pick": ".nav-folders-btn", "mark-pick": ".nav-marks-btn" }[menu.dataset.kind]);
      if (btn) {
        menuOpener = btn;
        btn.setAttribute("aria-expanded", "true");
      } else closeMenu();
    }
  }
}

function card(it) {
  const folder = it.folder && st.folders.find((f) => f.id === it.folder);
  const thumb = it.image
    ? `<span class="thumb${["anime", "manga", "ranobe", "character", "person"].includes(it.kind) ? " poster" : ""}"><img class="cover" src="${esc(it.image)}" alt="" loading="lazy" referrerpolicy="no-referrer" /></span>`
    : st.shotKeys.has(it.nkey)
      ? `<span class="thumb shot"><img class="cover" data-shot="${esc(it.nkey)}" data-page="${esc(it.url)}" alt="" /></span>`
      : `<span class="thumb icon"><img class="favimg" src="${esc(it.favicon || siteFav(it.url))}" alt="" loading="lazy" /></span>`;
  const foot = [
    `<span>${esc(dateText(it.addedAt))}</span>`,
    folder ? `<span class="c-folder">${icon("folder", 14)}<span>${esc(folder.name)}</span></span>` : "",
    it.sentAt ? `<span class="c-sent">✓ в Telegram${it.sentCategory ? ` · ${esc(it.sentCategory)}` : ""}</span>` : "",
    it.enrich === "pending" ? `<span class="c-pending">уточняю описание…</span>` : "",
    st.openKeys && st.openKeys.has(it.nkey) ? `<span class="c-open">● открыта</span>` : "",
  ].join("");
  return `<article class="card${st.libSel.has(it.id) ? " sel" : ""}" data-id="${esc(it.id)}">
    <label class="chk"><input type="checkbox" ${st.libSel.has(it.id) ? "checked" : ""} aria-label="Выбрать" /><span class="box"></span></label>
    ${thumb}
    <div class="c-body">
      <div class="c-kicker"><span class="tag kind">${esc(it.icon)} ${esc(it.kindLabel)}</span>${it.mark ? `<span class="tag mark mark-${esc(it.mark)}">${MARK_ICON[it.mark] || ""} ${esc(markLabel(it.mark, it.kind))}</span>` : ""}<span>${esc(siteLabel(it))}</span></div>
      <a class="c-title" href="${esc(it.url)}" data-open title="${st.openKeys && st.openKeys.has(it.nkey) ? "Перейти к открытой вкладке" : "Открыть"}">${hl(it.title || it.url, st.q)}</a>
      ${it.meta ? `<div class="c-meta">${hl(it.meta.replaceAll("★ ", "★\u00a0"), st.q)}</div>` : ""}
      ${it.description ? `<div class="c-desc">${hl(it.description, st.q)}</div>` : ""}
      <div class="c-foot">${foot}</div>
    </div>
    <div class="c-actions">
      <button type="button" class="icon-btn" data-act="open" title="${st.openKeys && st.openKeys.has(it.nkey) ? "Перейти к открытой вкладке" : "Открыть"}" aria-label="${st.openKeys && st.openKeys.has(it.nkey) ? "Перейти к открытой вкладке" : "Открыть"}">${icon("external", 18)}</button>
      <button type="button" class="icon-btn" data-act="mark" aria-haspopup="menu" title="Отметить: хочу, смотрю, готово" aria-label="Отметить">${icon("star", 18)}</button>
      <button type="button" class="icon-btn" data-act="del" title="Убрать из списка" aria-label="Убрать из списка">${icon("trash", 18)}</button>
    </div>
  </article>`;
}

function renderLib() {
  renderSide();
  const vis = libVisible();
  $("lib-count").textContent = String(st.items.length || "");
  // «По сборам» — показываем от новых сборов к старым (в списке порядок может быть другим после загрузки копии)
  const ordered = st.groupBy === "batch" ? vis.slice().sort((a, b) => (b.batch || b.addedAt) - (a.batch || a.addedAt)) : vis;
  const page = ordered.slice(0, st.shown);
  const groups = groupItems(page);
  $("lib-list").classList.toggle("grouped", !!groups);
  let libHtml;
  if (groups) {
    // для флажка группы и счётчика — все ссылки группы в разделе, а не только показанные
    const allGroups = groupItems(vis) || [];
    const full = new Map(allGroups.map((g) => [g.key, g.items]));
    // порядок групп — как у полного списка: «Показать ещё» не переставляет группы местами
    const rank = new Map(allGroups.map((g, i) => [g.key, i]));
    if (st.groupBy !== "batch") groups.sort((a, b) => (rank.get(a.key) ?? 1e9) - (rank.get(b.key) ?? 1e9));
    libHtml = groups
      .map((g) => {
        const closed = st.closedGroups.has(g.key);
        return `<section class="lgroup${closed ? " closed" : ""}" data-g="${esc(g.key)}">${groupHead(g, full)}${closed ? "" : `<div class="lg-cards">${g.items.map(card).join("")}</div>`}</section>`;
      })
      .join("");
  } else libHtml = page.map(card).join("");
  if (libHtml !== st.libHtml) {
    st.libHtml = libHtml;
    keepFocus($("lib-list"), () => ($("lib-list").innerHTML = libHtml));
    // меню «Отметить» у карточки открыто — её кнопка пересоздана: привязываем к новой
    if (!$("folder-menu").hidden && menuOpener && !menuOpener.isConnected && $("folder-menu").dataset.kind === "mark") {
      menuOpener = $("lib-list").querySelector(`[data-id="${CSS.escape(markTarget[0] || "")}"] [data-act="mark"]`);
      if (!menuOpener) closeMenu();
    }
  }
  $("lib-list").querySelectorAll('input[data-ind="1"]').forEach((i) => (i.indeterminate = true));
  fillShots($("lib-list"));
  const more = $("more-btn");
  more.hidden = vis.length <= st.shown;
  more.textContent = `Показать ещё ${nLinksAcc(Math.min(PAGE, vis.length - st.shown))}`;
  $("lib-empty").hidden = vis.length > 0;
  if (!vis.length && st.items.length) {
    $("lib-empty").querySelector(".empty-title").textContent = "Ничего не нашлось";
    $("lib-empty").querySelector(".empty-text").textContent = st.q ? "Попробуйте другие слова или другой раздел слева." : "В этом разделе пока нет ссылок.";
  } else {
    $("lib-empty").querySelector(".empty-title").textContent = "Список пуст";
    $("lib-empty").querySelector(".empty-text").textContent = "Соберите вкладки на вкладке «Открытые» — они появятся здесь.";
  }

  const visSel = vis.filter((it) => st.libSel.has(it.id)).length;
  const all = $("lib-all");
  all.checked = vis.length > 0 && visSel === vis.length;
  all.indeterminate = visSel > 0 && visSel < vis.length;
  all.disabled = !vis.length;
  const sel = st.libSel.size;
  $("lib-summary").textContent = nLinks(vis.length);
  $("lib-picked").innerHTML = `Выбрано <b>${sel}</b>`;
  $("lib-pick").hidden = !sel;
  $("folder-more").hidden = st.filter.type !== "folder";
  $("sort-btn").hidden = !toSort(vis).length;

  const line = $("enrich-line");
  const failed = st.items.filter(needsRetry).length;
  if (st.enrichLeft) {
    line.hidden = false;
    line.textContent = `Уточняю описания у сайтов: осталось ${st.enrichLeft}`;
  } else if (failed) {
    line.hidden = false;
    const h = `${esc(nLinks(failed))} без полного описания — сайт не ответил. <a href="#" id="retry-enrich">Попробовать ещё раз</a>`;
    if (line.innerHTML !== h) line.innerHTML = h; // ссылку в фокусе не пересоздаём
  } else line.hidden = true;
  fixFocus();
}

function selectedItems() {
  return st.items.filter((it) => st.libSel.has(it.id));
}

async function openItems(items) {
  if (items.length >= 20 && !(await confirmDlg(`Открыть ${nLinksAcc(items.length)}?`, "Откроются в новых вкладках справа; все, кроме первой, — усыплёнными, чтобы не грузить компьютер. Уже открытые не продублируются.", "Открыть"))) return;
  const r = await chrome.runtime.sendMessage({ type: "open", items: items.map((it) => ({ url: it.url, scrollY: it.scrollY || 0 })), lazy: true, windowId: st.myWindowId }).catch(() => null);
  if (r && items.length > 1 && r.switched) toast(`Открыто: ${r.n}. Уже были открыты: ${r.switched} — вторую копию не открывали`);
}

async function deleteItems(ids) {
  const removed = await removeItems(ids);
  ids.forEach((id) => st.libSel.delete(id));
  if (!removed.length) return; // повторный щелчок: прежнее «Вернуть» не затираем
  await reloadItems();
  renderLib();
  toast(`Убрано из списка: ${nLinksAcc(removed.length)}`, async () => {
    await restoreItems(removed);
    await reloadItems();
    renderLib();
  });
}

function closeMenu(refocus = false) {
  const menu = $("folder-menu");
  if (menu.hidden) return;
  menu.hidden = true;
  document.querySelectorAll(".menu-on").forEach((x) => x.classList.remove("menu-on"));
  if (menuOpener) {
    if (menuOpener.hasAttribute("aria-expanded")) menuOpener.setAttribute("aria-expanded", "false");
    if (refocus && menuOpener.isConnected) menuOpener.focus({ preventScroll: true });
  }
}

let menuOpener = null;
// at — точка правого щелчка: меню там, а не под кнопкой
function placeMenu(anchor, at) {
  const menu = $("folder-menu");
  menu.hidden = false;
  menuOpener = anchor;
  if (!at) anchor.setAttribute("aria-expanded", "true");
  if (!at) document.querySelectorAll(".menu-on").forEach((x) => x.classList.remove("menu-on"));
  menu.querySelectorAll("button").forEach((b) => b.setAttribute("role", b.hasAttribute("aria-checked") ? "menuitemradio" : "menuitem"));
  posMenu(anchor, at);
  menu.querySelector("button").focus({ preventScroll: true });
}

function posMenu(anchor, at) {
  const menu = $("folder-menu");
  const r = at ? { left: at.x, top: at.y, bottom: at.y } : anchor.getBoundingClientRect();
  const gap = at ? 2 : 6;
  const w = menu.offsetWidth;
  menu.style.maxHeight = "";
  // длинный список, который и так прокручивается, — ниже кнопки, а не поверх неё
  const under = innerHeight - 16 - r.bottom - gap;
  if (!at && menu.scrollHeight > menu.clientHeight + 1 && menu.offsetHeight > under && menu.offsetHeight > r.top - gap - 16 && under >= 240) menu.style.maxHeight = `${under}px`;
  const h = menu.offsetHeight;
  menu.style.left = `${Math.max(16, Math.min(r.left, innerWidth - w - 16))}px`;
  // под кнопкой, иначе над ней; не помещается ни там, ни там — у края окна, но целиком на экране
  const top = r.bottom + gap + h <= innerHeight - 16 ? r.bottom + gap : r.top - h - gap;
  menu.style.top = `${Math.max(16, Math.min(top, innerHeight - h - 16))}px`;
}

let markTarget = [];
function showMarkMenu(anchor, ids) {
  const menu = $("folder-menu");
  if (!menu.hidden && menu.dataset.kind === "mark" && menuOpener === anchor) return closeMenu(true);
  menu.dataset.kind = "mark";
  markTarget = ids;
  const kinds = new Set(ids.map((id) => (st.items.find((it) => it.id === id) || {}).kind));
  const k = kinds.size === 1 ? [...kinds][0] : ""; // у всех один тип — «Смотрю/Читаю», иначе — общие подписи
  const cur = ids.length === 1 ? (st.items.find((it) => it.id === ids[0]) || {}).mark : "";
  menu.innerHTML =
    MARKS.map((m) => `<button type="button" data-mark="${m}" aria-checked="${cur === m}">${MARK_ICON[m]}<span class="m-label">${esc(k ? markLabel(m, k) : MARK_NAV[m])}</span><span class="m-count">${cur === m ? icon("check", 16) : ""}</span></button>`).join("") +
    `<hr /><button type="button" data-mark="">${icon("close", 18)}<span class="m-label">Без отметки</span></button>`;
  placeMenu(anchor);
}

function showFolderMenu(anchor) {
  const menu = $("folder-menu");
  menu.dataset.kind = "folders";
  menu.innerHTML =
    st.folders.map((f) => `<button type="button" data-folder="${esc(f.id)}" title="${esc(f.name)}">${icon("folder", 18)}<span class="m-label">${esc(f.name)}</span></button>`).join("") +
    (st.folders.length ? "<hr />" : "") +
    `<button type="button" data-folder="">${icon("close", 18)}<span>Убрать из папки</span></button>
     <button type="button" data-folder="new">${icon("folderPlus", 18)}<span>Новая папка…</span></button>`;
  placeMenu(anchor);
}

async function renameCurrentFolder() {
  const folder = st.folders.find((x) => x.id === st.filter.id);
  if (!folder) return;
  const name = await askName("Переименовать папку", folder.name);
  if (name) {
    await renameFolder(folder.id, name);
    await reloadItems();
    renderLib();
  }
}

async function deleteCurrentFolder() {
  const folder = st.folders.find((x) => x.id === st.filter.id);
  if (!folder) return;
  if (await confirmDlg("Удалить папку?", `Папка «${folder.name}» исчезнет, ссылки из неё останутся в списке.`, "Удалить папку")) {
    await deleteFolder(folder.id);
    st.filter = { type: "all" };
    st.libSel.clear(); // раздел сменился — действия только над тем, что видно
    await reloadItems();
    renderLib();
  }
}

/** Меню под кнопкой: второй щелчок по ней же — закрыть. */
function toggleMenu(anchor, kind, html) {
  const menu = $("folder-menu");
  if (!menu.hidden && menu.dataset.kind === kind) return closeMenu(true);
  menu.dataset.kind = kind;
  menu.innerHTML = html();
  placeMenu(anchor);
}

const menuItem = (attr, ic, text, extra = "") => `<button type="button" ${attr}>${icon(ic, 18)}<span class="m-label">${text}</span>${extra}</button>`;
const menuRadio = (attr, ic, text, on) => menuItem(`${attr} aria-checked="${on}"`, ic, text, `<span class="m-count">${on ? icon("check", 16) : ""}</span>`);
// окно одно — выбирать не из чего
const scopeItems = () =>
  st.scope === "all" && st.windows < 2
    ? ""
    : `<hr />${menuRadio('data-scope-pick="all"', "layers", "Все окна", st.scope === "all")}${menuRadio('data-scope-pick="window"', "tabs", "Только это окно", st.scope === "window")}`;
const layoutItems = (view) =>
  menuRadio(`data-layout-pick="tiles" data-for="${view}"`, "grid", "Плитками", st.layout[view] === "tiles") + menuRadio(`data-layout-pick="list" data-for="${view}"`, "list", "Списком", st.layout[view] === "list");

function bindLib() {
  $("side-nav").addEventListener("click", async (e) => {
    const ab = e.target.closest(".nav-all-btn");
    if (ab) {
      e.stopPropagation();
      const sent = st.items.filter((it) => it.sentAt).length;
      const opt = (type, ic, text, n) => menuItem(`data-main-pick="${type}"`, ic, text, `<span class="m-count">${n}</span>`);
      return toggleMenu(ab, "main-pick", () => opt("all", "list", "Все ссылки", st.items.length) + opt("unsent", "inbox", "Не отправлены", st.items.length - sent) + opt("sent", "send", "В Telegram", sent));
    }
    const mb = e.target.closest(".nav-marks-btn");
    if (mb) {
      e.stopPropagation();
      const menu = $("folder-menu");
      if (!menu.hidden && menu.dataset.kind === "mark-pick") return closeMenu(true);
      menu.dataset.kind = "mark-pick";
      menu.innerHTML = MARKS.map((m) => `<button type="button" data-mark-filter="${m}">${MARK_ICON[m]}<span class="m-label">${MARK_NAV[m]}</span><span class="m-count">${st.items.filter((it) => it.mark === m).length}</span></button>`).join("");
      placeMenu(mb);
      return;
    }
    const fb = e.target.closest(".nav-folders-btn");
    if (fb) {
      e.stopPropagation();
      const menu = $("folder-menu");
      if (!menu.hidden && menu.dataset.kind === "folder-pick") return closeMenu();
      menu.dataset.kind = "folder-pick";
      menu.innerHTML =
        st.folders
          .map((f) => `<button type="button" data-folder-pick="${esc(f.id)}" title="${esc(f.name)}">${icon("folder", 18)}<span class="m-label">${esc(f.name)}</span><span class="m-count">${st.items.filter((it) => it.folder === f.id).length}</span></button>`)
          .join("") +
        (st.folders.length ? "<hr />" : "") +
        `<button type="button" data-folder-pick="new">${icon("folderPlus", 18)}<span class="m-label">Новая папка…</span></button>`;
      placeMenu(fb);
      return;
    }
    const sb = e.target.closest(".nav-sites-btn");
    if (sb) {
      e.stopPropagation();
      const menu = $("folder-menu");
      if (!menu.hidden && menu.dataset.kind === "sites") return closeMenu();
      menu.dataset.kind = "sites";
      menu.innerHTML =
        `<button type="button" data-site-pick="">${icon("list", 18)}<span>Все сайты</span></button><hr />` +
        st.siteList
          .map((x) => `<button type="button" data-site-pick="${esc(x.site)}" title="${esc(x.label)}"><span class="fav">${favImg(x.sample.favicon, x.sample.url)}</span><span class="m-label">${dots(x.label)}</span><span class="m-count">${x.n}</span></button>`)
          .join("");
      placeMenu(sb);
      return;
    }
    if (e.target.closest("#folder-new")) {
      const name = await askName("Новая папка");
      if (name) {
        const f = await addFolder(name);
        await reloadItems();
        st.filter = { type: "folder", id: f.id };
        st.shown = PAGE;
        st.libSel.clear();
        renderLib();
        const item = [...document.querySelectorAll(".nav-item[data-f]")].find((x) => JSON.parse(x.dataset.f).id === f.id);
        if (item) item.focus({ preventScroll: true });
      }
      return;
    }
    const b = e.target.closest(".nav-item");
    if (!b) return;
    st.filter = JSON.parse(b.dataset.f);
    st.shown = PAGE;
    st.libSel.clear(); // действия — только над тем, что видно
    renderLib();
  });
  $("folder-more").addEventListener("click", (e) => {
    e.stopPropagation();
    toggleMenu(e.currentTarget, "folder-do", () => menuItem('data-folder-do="rename"', "edit", "Переименовать папку") + menuItem('data-folder-do="delete" class="m-danger"', "trash", "Удалить папку"));
  });
  $("pick-more").addEventListener("click", (e) => {
    e.stopPropagation();
    toggleMenu(e.currentTarget, "pick-more", () => menuItem('data-pick-do="open-btn"', "external", "Открыть") + menuItem('data-pick-do="delete-btn" class="m-danger"', "trash", "Удалить"));
  });

  $("lib-list").addEventListener("click", async (e) => {
    const gh = e.target.closest(".lg-head");
    if (gh) {
      const key = gh.parentElement.dataset.g;
      if (e.target.closest(".lg-chk")) {
        e.preventDefault();
        const g = (groupItems(libVisible()) || []).find((x) => x.key === key);
        const list = g ? g.items : [...gh.parentElement.querySelectorAll(".card")].map((c) => st.items.find((it) => it.id === c.dataset.id)).filter(Boolean);
        if (!list.length) return;
        const allOn = list.every((it) => st.libSel.has(it.id));
        for (const it of list) allOn ? st.libSel.delete(it.id) : st.libSel.add(it.id);
      } else {
        const opening = st.closedGroups.has(key);
        opening ? st.closedGroups.delete(key) : st.closedGroups.add(key);
        saveClosed();
        return void fold(() => $("lib-list").querySelector(`[data-g="${CSS.escape(key)}"]`), opening, renderLib);
      }
      renderLib();
      return;
    }
    const c = e.target.closest(".card");
    if (!c) return;
    const id = c.dataset.id;
    const it = st.items.find((x) => x.id === id);
    if (!it) return; // карточку уже убрали (из другой страницы)
    if (e.target.closest("[data-open]")) {
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1) return; // как обычная ссылка
      e.preventDefault();
      return openItems([it]);
    }
    const act = e.target.closest("[data-act]");
    if (act) {
      if (act.dataset.act === "open") return openItems([it]);
      if (act.dataset.act === "del") return deleteItems([id]);
      if (act.dataset.act === "mark") {
        e.stopPropagation();
        return showMarkMenu(act, [id]);
      }
    }
    if (e.target.closest(".chk") || e.target === c || e.target.closest(".c-body") && !e.target.closest("a")) {
      if (e.target.closest(".chk")) e.preventDefault();
      // Shift+щелчок — диапазон от прошлой отмеченной, как в «Открытых»
      const order = [...$("lib-list").querySelectorAll(".card")].map((x) => x.dataset.id);
      if (!(e.shiftKey && pickRange(st.libSel, order, st.libAnchor, id))) st.libSel.has(id) ? st.libSel.delete(id) : st.libSel.add(id);
      st.libAnchor = id;
      renderLib();
    }
  });
  $("lib-list").addEventListener("mousedown", (e) => {
    if (e.shiftKey && e.target.closest(".card") && !e.target.closest("a, input")) e.preventDefault(); // без выделения текста
  });
  $("lib-all").addEventListener("change", (e) => {
    const vis = libVisible();
    if (e.target.checked) vis.forEach((it) => st.libSel.add(it.id));
    else vis.forEach((it) => st.libSel.delete(it.id));
    renderLib();
  });
  $("more-btn").addEventListener("click", () => {
    const was = $("lib-list").querySelectorAll("[data-id]").length;
    st.shown += PAGE;
    renderLib();
    if (document.activeElement === $("more-btn")) return;
    const first = $("lib-list").querySelectorAll("[data-id]")[was];
    const f = first && first.querySelector("input:not(:disabled), a[data-open]");
    if (f) f.focus();
  });
  $("open-btn").addEventListener("click", () => openItems(selectedItems()));
  $("delete-btn").addEventListener("click", () => deleteItems([...st.libSel]));
  $("lib-view-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    const opt = (v, ic, text) => menuRadio(`data-group-pick="${v}"`, ic, text, st.groupBy === v);
    toggleMenu(e.currentTarget, "lib-view", () => layoutItems("lib") + "<hr />" + opt("site", "globe", "По сайтам") + opt("batch", "clock", "По сборам — что собрано за раз") + opt("none", "minus", "Без групп"));
  });
  $("sort-btn").addEventListener("click", () => {
    hideToast(); // под окном её всё равно не нажать
    openTriage(toSort(libVisible()), {
      items: () => st.items,
      folders: () => st.folders,
      reload: reloadItems,
      open: (it) => openItems([it]),
      shot: (it) => st.shotKeys.has(it.nkey),
      fav: (it) => `<img class="favimg" src="${esc(it.favicon || siteFav(it.url))}" alt="" />`,
      when: dateText,
      isOpen: (it) => !!st.openKeys && st.openKeys.has(it.nkey),
      closed: async (n, undo) => {
        await reloadItems();
        renderLib();
        if (n)
          toast(`Удалено при разборе: ${nLinksAcc(n)}`, async () => {
            await undo();
            await reloadItems();
            renderLib();
          });
      },
    });
  });
  $("mark-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    showMarkMenu(e.currentTarget, [...st.libSel]);
  });
  $("folder-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    const menu = $("folder-menu");
    menu.hidden || menu.dataset.kind !== "folders" ? showFolderMenu(e.currentTarget) : closeMenu();
  });
  // меню с клавиатуры: стрелки вверх/вниз, Esc — закрыть и вернуться к кнопке
  $("folder-menu").addEventListener("keydown", (e) => {
    const btns = [...$("folder-menu").querySelectorAll("button")];
    const i = btns.indexOf(document.activeElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = i < 0 ? (e.key === "ArrowDown" ? 0 : btns.length - 1) : (i + (e.key === "ArrowDown" ? 1 : -1) + btns.length) % btns.length;
      btns[next].focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
    } else if (e.key === "Tab") {
      closeMenu(true); // меню закрывается, фокус — на его кнопку, дальше Tab идёт от неё
    }
  });
  $("folder-menu").addEventListener("click", async (e) => {
    const tm = e.target.closest("[data-tm]");
    if (tm) return runTabMenu(tm.dataset.tm);
    const fp = e.target.closest("[data-folder-pick]");
    if (fp) {
      closeMenu(true);
      let id = fp.dataset.folderPick;
      if (id === "new") {
        const name = await askName("Новая папка");
        if (!name) return;
        id = (await addFolder(name)).id;
        await reloadItems();
      }
      st.filter = { type: "folder", id };
      st.shown = PAGE;
      st.libSel.clear();
      renderLib();
      return;
    }
    const mk = e.target.closest("[data-mark]");
    if (mk) {
      closeMenu(true);
      const mark = mk.dataset.mark || null;
      const ids = markTarget.slice();
      await patchItems(ids, { mark });
      await reloadItems();
      renderLib();
      if (ids.length > 1) toast(mark ? `Отмечено «${MARK_NAV[mark]}»: ${nLinksAcc(ids.length)}` : `Отметка снята: ${nLinksAcc(ids.length)}`);
      return;
    }
    const mf = e.target.closest("[data-mark-filter]");
    if (mf) {
      closeMenu(true);
      st.filter = { type: "mark", mark: mf.dataset.markFilter };
      st.shown = PAGE;
      st.libSel.clear();
      renderLib();
      return;
    }
    const mp = e.target.closest("[data-main-pick]");
    if (mp) {
      closeMenu(true);
      st.filter = { type: mp.dataset.mainPick };
      st.shown = PAGE;
      st.libSel.clear();
      renderLib();
      return;
    }
    const lp = e.target.closest("[data-layout-pick]");
    if (lp) {
      closeMenu(true);
      const view = lp.dataset.for;
      st.layout[view] = lp.dataset.layoutPick;
      applyLayout();
      render();
      await saveSettings({ [view === "open" ? "layoutOpen" : "layoutLib"]: st.layout[view] });
      return;
    }
    const sp = e.target.closest("[data-scope-pick]");
    if (sp) {
      closeMenu(true);
      st.scope = sp.dataset.scopePick;
      await reloadTabs();
      renderOpen();
      return;
    }
    const fd = e.target.closest("[data-folder-do]");
    if (fd) {
      closeMenu(true);
      return fd.dataset.folderDo === "rename" ? renameCurrentFolder() : deleteCurrentFolder();
    }
    const pd = e.target.closest("[data-pick-do]");
    if (pd) {
      closeMenu(true);
      return $(pd.dataset.pickDo).click(); // та же кнопка, что видна на широком экране
    }
    const gp = e.target.closest("[data-group-pick]");
    if (gp) {
      closeMenu(true);
      st.groupBy = gp.dataset.groupPick;
      st.libHtml = "";
      renderLib();
      await saveSettings({ groupBy: st.groupBy });
      return;
    }
    const pick = e.target.closest("[data-site-pick]");
    if (pick) {
      closeMenu(true);
      st.filter = pick.dataset.sitePick ? { type: "site", site: pick.dataset.sitePick } : { type: "all" };
      st.shown = PAGE;
      st.libSel.clear();
      renderLib();
      return;
    }
    const b = e.target.closest("[data-folder]");
    if (!b) return;
    closeMenu(true);
    let fid = b.dataset.folder || null;
    if (fid === "new") {
      const name = await askName("Новая папка");
      if (!name) return;
      fid = (await addFolder(name)).id;
    }
    const ids = [...st.libSel];
    await patchItems(ids, { folder: fid });
    await reloadItems();
    renderLib();
    const f = st.folders.find((x) => x.id === fid);
    toast(f ? `В папку «${f.name}»: ${nLinksAcc(ids.length)}` : `Убрано из папки: ${nLinksAcc(ids.length)}`);
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#folder-menu")) closeMenu();
  });
  // правый щелчок мимо вкладок, прокрутка списка, смена размера окна — меню вкладки закрывается
  document.addEventListener("contextmenu", (e) => {
    if (!e.defaultPrevented && !e.target.closest("#folder-menu")) closeMenu();
  });
  addEventListener("resize", () => closeMenu());
  document.addEventListener(
    "scroll",
    (e) => {
      const menu = $("folder-menu");
      if (menu.hidden || (e.target.closest && e.target.closest("#folder-menu"))) return;
      // меню под кнопкой едет вместе с ней; кнопка ушла с экрана — закрывается
      const r = menu.dataset.kind !== "tab" && menuOpener && menuOpener.isConnected && menuOpener.getBoundingClientRect();
      if (r && r.bottom > 0 && r.top < innerHeight) posMenu(menuOpener);
      else closeMenu();
    },
    true
  );
  $("send-btn").addEventListener("click", () =>
    openSend(selectedItems(), async (sentIds) => {
      for (const id of sentIds || []) st.libSel.delete(id); // повторная «В Telegram» — только недошедшие
      await reloadItems();
      renderLib();
    })
  );
  $("enrich-line").addEventListener("click", (e) => {
    if (e.target.id === "retry-enrich") {
      e.preventDefault();
      retryFailed(st.items.filter(needsRetry).map((it) => it.id)).catch(() => {});
    }
  });
}

// ---------------------------------------------------------------- общее

// подсказка в поиске — под ширину поля, без обрезания на полуслове
function placeholder() {
  const q = $("q");
  const w = q.clientWidth;
  const pen = (placeholder.pen ||= document.createElement("canvas").getContext("2d"));
  pen.font = getComputedStyle(q).font;
  const fits = (s) => pen.measureText(s).width * 1.03 <= w;
  const full = st.view === "open" ? "Поиск по открытым вкладкам" : "Поиск по названию, сайту, описанию";
  const mid = st.view === "open" ? "Поиск по вкладкам" : "Поиск по ссылкам";
  q.placeholder = fits(full) ? full : fits(mid) ? mid : "Поиск";
}

// ряд кнопок (разделы в шапке, фильтры в узкой панели): убираем лишнее по шагам, пока не поместится на самом деле
// (ширина подписей зависит от шрифта системы, масштаба и чисел). Что убирает каждая ступень — в app.css, [data-fit]
function fitRow(row, last) {
  for (let n = 0; n <= last; n++) {
    row.dataset.fit = n;
    if (row.scrollWidth <= row.clientWidth) break;
  }
}

function render() {
  for (const v of ["open", "library"]) {
    $(`view-${v}`).hidden = st.view !== v;
    const tab = document.querySelector(`[data-view="${v}"]`);
    tab.setAttribute("aria-selected", String(st.view === v));
    tab.tabIndex = st.view === v ? 0 : -1;
  }
  placeholder();
  renderOpen();
  renderLib();
}

let tabsTimer = null;
let shotsTimer = null;
let shotsSince = 0;
function onTabsChanged() {
  clearTimeout(tabsTimer);
  tabsTimer = setTimeout(async () => {
    await reloadTabs();
    renderOpen();
    if (st.view === "library") renderLib(); // «● открыта» у собранных (скрытый раздел нарисуется при переходе)
  }, 250);
  // фон снимает страницу ~через секунду после перехода — тогда и обновим миниатюры (и в панели)
  // откладываем, но не дольше ~6 с: вкладка с мигающим заголовком не должна мешать обновлению снимков
  if (shotsTimer && Date.now() - shotsSince > 6000) return;
  clearTimeout(shotsTimer);
  if (!shotsTimer) shotsSince = Date.now();
  shotsTimer = setTimeout(async () => {
    shotsTimer = null;
    if (await refreshShots()) {
      st.openHtml = st.libHtml = "";
      renderOpen();
      renderLib();
    }
  }, 2500);
}

// заголовок, иконка, звук, загрузка — важно; остальное (миллион событий при загрузке) — нет
const TAB_KEYS = ["url", "title", "favIconUrl", "discarded", "audible", "pinned", "status"];
function onTabUpdated(id, change) {
  if (TAB_KEYS.some((k) => k in change) && (!("status" in change) || change.status === "complete" || Object.keys(change).length > 1)) onTabsChanged();
}

let itemsTimer = null;
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== "local" || !(ch.folders || Object.keys(ch).some(isItemKey))) return;
  clearTimeout(itemsTimer);
  itemsTimer = setTimeout(async () => {
    await reloadItems();
    renderLib();
    refreshTriage();
    // ссылки, добавленные меню значка или из копии, тоже уточняем
    if (st.items.some((it) => it.enrich === "pending")) runEnrich();
  }, 150);
});

// значок нажали с другой вкладки, когда сборщик уже открыт: «текущая» — новая
chrome.storage.session.onChanged.addListener(async (ch) => {
  if (!ch.fromTab) return;
  st.fromTab = ch.fromTab.newValue ?? null;
  if (st.fromTab != null) st.openSel.delete(st.fromTab);
  renderOpen();
});

async function init() {
  hydrateIcons();
  // на Mac клавиши — их знаками
  if (/Mac/.test(navigator.platform)) for (const el of document.querySelectorAll("[title]")) el.title = el.title.replace("Alt+Shift+", "⌥⇧").replace("Shift+щелчок", "⇧ и щелчок").replace("Ctrl+Z", "⌘Z");
  if (/Mac/.test(navigator.platform)) $("tri-undo").querySelector("kbd").textContent = "⌘Z";
  new ResizeObserver(() => document.documentElement.style.setProperty("--top-h", `${document.querySelector(".top").offsetHeight}px`)).observe(
    document.querySelector(".top")
  );
  const views = document.querySelector(".views");
  const fit = new ResizeObserver(() => fitRow(views, 3));
  [views, ...views.querySelectorAll(".badge")].forEach((el) => fit.observe(el));
  new ResizeObserver(() => fitRow($("side-nav"), 3)).observe($("side-nav"));
  new ResizeObserver(placeholder).observe($("q")); // поле сужается и без перерисовки: окно, числа в разделах
  // уведомление — над полосой действий, а не поверх неё
  const picks = [$("open-pick"), $("lib-pick")];
  const pickH = new ResizeObserver(() => document.documentElement.style.setProperty("--pick-h", `${Math.max(...picks.map((x) => x.offsetHeight))}px`));
  picks.forEach((x) => pickH.observe(x));
  try {
    st.fromTab = (await chrome.storage.session.get("fromTab")).fromTab ?? null;
  } catch (e) {
    /* нет — не страшно */
  }
  await migrateKeys().catch(() => {}); // раз за версию правил; обычно — одно чтение настроек
  await reloadItems();
  applyTheme(st.settings.theme || "auto");
  applyScale(scaleOf(st.settings));
  await reloadTabs();
  await refreshShots();

  const showView = (v) => {
    st.view = v;
    history.replaceState(null, "", st.view === "library" ? "#library" : "#");
    render();
  };
  document.querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => showView(b.dataset.view)));
  // как у обычных вкладок: ← → (и Home/End) переключают раздел и переносят на него фокус
  document.querySelector('[role="tablist"]').addEventListener("keydown", (e) => {
    const tabs = [...document.querySelectorAll("[data-view]")];
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const next = tabs[(to + tabs.length) % tabs.length];
    showView(next.dataset.view);
    next.focus();
  });
  window.addEventListener("hashchange", () => {
    st.view = location.hash === "#library" ? "library" : "open";
    render();
  });
  const q = $("q");
  q.addEventListener("input", () => {
    st.q = q.value.trim();
    st.shown = PAGE;
    st.libSel.clear();
    st.openSel.clear(); // «Собрать» — только то, что видно
    st.shutGroups.clear(); // найденное не прячется в свёрнутой группе
    renderOpen();
    renderLib();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && !/INPUT|TEXTAREA/.test(document.activeElement.tagName) && !document.querySelector("dialog[open]")) {
      e.preventDefault();
      closeMenu();
      q.focus();
    } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.code === "KeyA") {
      // Ctrl+A вне полей ввода — «Выбрать все» в текущем разделе
      const a = document.activeElement;
      if (a.matches('textarea, select, input:not([type="checkbox"]):not([type="radio"]):not([type="button"])') || a.isContentEditable || document.querySelector("dialog[open]")) return;
      const all = $(st.view === "library" ? "lib-all" : "open-all");
      e.preventDefault();
      if (all.disabled || all.checked) return;
      all.checked = true;
      all.dispatchEvent(new Event("change"));
    } else if (e.key === "Escape") {
      if (!$("folder-menu").hidden) return closeMenu(true); // сначала меню, потом поиск
      if (document.activeElement === q && q.value) {
        q.value = "";
        q.dispatchEvent(new Event("input"));
      }
    }
  });
  // текущую вкладку — сразу в Telegram (в панели — активная вкладка окна, во вкладке — «текущая», с которой открыли)
  $("send-now").addEventListener("click", async () => {
    const b = $("send-now");
    if (b.getAttribute("aria-busy") === "true") return;
    b.setAttribute("aria-busy", "true"); // сразу: двойной щелчок не отправит дважды
    const tabId = PANEL ? ((await chrome.tabs.query({ active: true, windowId: st.myWindowId }).catch(() => []))[0] || {}).id : st.fromTab;
    b.removeAttribute("aria-busy");
    if (tabId == null) return toast("Нет текущей вкладки: откройте сборщик с той страницы, которую хотите отправить");
    await sendTabsNow([tabId], b);
  });
  // панель ↔ вкладка
  $("to-tab").addEventListener("click", async () => {
    const r = await chrome.runtime.sendMessage({ type: "open-app", view: st.view, windowId: st.myWindowId }).catch(() => null);
    if (r && r.ok) window.close(); // боковую панель закрываем — сборщик теперь во вкладке
    else toast("Не получилось открыть вкладку сборщика");
  });
  $("to-panel").addEventListener("click", async () => {
    // открыть панель можно только в ответ на щелчок — делаем это сразу, без ожиданий
    chrome.sidePanel.open({ windowId: st.myWindowId }).then(
      // вкладку сборщика закрываем через API: window.close() во вкладке с историей не сработает
      () => setTimeout(() => (st.myTabId != null ? chrome.tabs.remove(st.myTabId) : window.close()), 300),
      () => toast("Не получилось открыть боковую панель")
    );
  });
  $("settings-btn").addEventListener("click", () =>
    openSettings(async () => {
      await reloadItems();
      renderLib();
    })
  );

  bindOpen();
  bindLib();
  st.layout = { open: st.settings.layoutOpen || "tiles", lib: st.settings.layoutLib || "tiles" };
  st.groupBy = GROUPS.includes(st.settings.groupBy) ? st.settings.groupBy : "site";
  applyLayout();
  $("open-view-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    toggleMenu(e.currentTarget, "open-view", () => layoutItems("open") + scopeItems() + '<hr /><p class="m-note">Не трогаются: закреплённые вкладки, служебные страницы Chrome и вкладка сборщика.</p>');
  });
  document.querySelectorAll("[data-unpick]").forEach((b) =>
    b.addEventListener("click", () => {
      (st.view === "library" ? st.libSel : st.openSel).clear();
      render();
    })
  );
  // иконка сайта не загрузилась — значок «глобус» вместо пустого квадрата
  document.addEventListener(
    "error",
    (e) => {
      const img = e.target;
      if (img.tagName === "IMG" && (img.classList.contains("fav-img") || img.classList.contains("favimg"))) img.replaceWith(document.createRange().createContextualFragment(icon("globe", 18)));
    },
    true
  );
  bindPeek($("lib-list"), ".card", (c) => {
    const it = st.items.find((x) => x.id === c.dataset.id);
    if (!it) return null;
    const folder = it.folder && st.folders.find((f) => f.id === it.folder);
    return {
      ...it,
      site: siteLabel(it),
      shotKey: st.shotKeys.has(it.nkey) ? it.nkey : "",
      foot: [esc(dateText(it.addedAt)), folder ? esc(`папка «${folder.name}»`) : "", it.sentAt ? `<span class="c-sent">✓ в Telegram${it.sentCategory ? ` · ${esc(it.sentCategory)}` : ""}</span>` : ""]
        .filter(Boolean)
        .join(" · "),
    };
  });
  bindPeek($("open-list"), ".row", (row) => {
    const t = st.tabs.find((x) => x.id === Number(row.dataset.tab));
    if (!t) return null;
    const r = recognize(t.url);
    const key = normalizeUrl(t.url);
    const saved = st.items.find((it) => it.nkey === key); // уже собиралась — у неё есть описание
    return {
      title: (saved && saved.title) || t.title,
      url: t.url,
      kind: saved ? saved.kind : r.kind,
      kindLabel: saved ? saved.kindLabel : r.kind !== "page" ? r.kindLabel : "",
      icon: saved ? saved.icon : r.icon,
      site: r.site,
      meta: saved ? saved.meta : "",
      description: saved ? saved.description : "",
      image: saved ? saved.image : "",
      shotKey: st.shotKeys.has(key) ? key : "",
      foot: [t.discarded ? "усыплена" : "", saved ? "уже есть в «Собранных»" : "", "двойной щелчок — перейти"].filter(Boolean).join(" · "),
    };
  });
  // вернулись на страницу сборщика — могли появиться новые снимки
  document.addEventListener("visibilitychange", async () => {
    if (document.hidden) return;
    if (await refreshShots()) {
      st.openHtml = st.libHtml = "";
      renderOpen();
      renderLib();
    }
    // вернулись на страницу — продолжить уточнение описаний, если его бросили в фоне
    if (st.items.some((it) => it.enrich === "pending")) runEnrich();
  });
  window.addEventListener("resize", placeholder);

  for (const ev of ["onCreated", "onRemoved", "onMoved", "onAttached", "onDetached", "onReplaced", "onActivated"]) chrome.tabs[ev].addListener(onTabsChanged);
  chrome.tabs.onUpdated.addListener(onTabUpdated);
  onEnrichState((left) => {
    st.enrichLeft = left;
    const line = $("enrich-line");
    if (left && !line.hidden) line.textContent = `Уточняю описания у сайтов: осталось ${left}`;
    else renderLib();
  });
  render();
  // уборка недостёртых записей — после отрисовки, чтобы панель открывалась сразу
  setTimeout(() => cleanOrphans().catch(() => {}), 1500);
  runEnrich();
  // забрать, что изменилось на другом компьютере: список обновится сам, когда запись придёт
  const pull = () => chrome.runtime.sendMessage({ type: "sync-now", gap: 60000 }).catch(() => {});
  document.addEventListener("visibilitychange", () => document.hidden || pull());
  pull();
  setInterval(() => {
    if (!document.hidden && st.items.some((it) => it.enrich === "pending")) runEnrich();
  }, 30000);
}

init();
