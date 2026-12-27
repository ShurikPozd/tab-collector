// Фон: значок открывает страницу сборщика (одну на все окна), меню значка —
// быстрые действия без страницы, восстановление прокрутки у открытых из списка ссылок.

import { collectTabs, sleepTabs, untouchable, grab } from "./core/collect.js";
import { isPrivate, siteOf, normalizeUrl, collectable } from "./core/url.js";
import { putShot, shrink, pruneShots } from "./core/shots.js";
import { migrateKeys, loadSettings, makeItem, addItems, load, patchItems } from "./core/store.js";
import { sendLinks, sendQuote } from "./core/bot.js";
import { QUOTE_MAX, readSelection, pickText, quoteBody, quoteDone } from "./core/quote.js";
import { showToast, shortUrl } from "./core/page-toast.js";
import { sendBackup, backupDue } from "./core/backup.js";
import { syncNow, scheduleSync, isSyncAlarm } from "./core/sync.js";

const APP = chrome.runtime.getURL("app/app.html");
const EXT = chrome.runtime.getURL("");

async function openApp(view, fromTab) {
  // вкладка, с которой открыли сборщик, — «текущая»: её не предлагаем собирать
  if (fromTab && fromTab.id != null) await chrome.storage.session.set({ fromTab: fromTab.id });
  const url = APP + (view ? `#${view}` : "");
  const [found] = await chrome.tabs.query({ url: APP + "*" });
  if (found) {
    await chrome.tabs.update(found.id, { active: true, ...(view ? { url } : {}) });
    await chrome.windows.update(found.windowId, { focused: true });
    return;
  }
  await chrome.tabs.create({ url, index: fromTab ? fromTab.index + 1 : undefined, windowId: fromTab && fromTab.windowId });
}

chrome.action.onClicked.addListener((tab) => openApp("", tab));

// ---------- Само перезагружается при новой версии (как «Сводка комментариев YouTube») ----------
// Расширение установлено из папки («распакованное»): когда в manifest.json на диске появляется
// другая версия (её поднимают при каждой правке), оно перезапускается само — не нужно жать
// «Обновить» на chrome://extensions. Для установленного из магазина ничего не делает.
async function devAutoReload() {
  try {
    const self = await chrome.management.getSelf();
    if (self.installType !== "development") return chrome.alarms.clear("dev-reload");
    // будильник — только у распакованного: у установленного из магазина фон зря не просыпается
    if (!(await chrome.alarms.get("dev-reload"))) chrome.alarms.create("dev-reload", { periodInMinutes: 0.5 });
    const disk = await (await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" })).json();
    if (!disk || !disk.version || disk.version === chrome.runtime.getManifest().version) return;
    // не посреди отправки в бота или сбора: иначе отправленное не отметится и уйдёт второй раз
    const { held } = await navigator.locks.query();
    if (held.some((l) => ["tc-send", "tc-collect", "tc-store", "tc-backup", "tc-sync"].includes(l.name))) return;
    chrome.runtime.reload();
  } catch (e) {
    /* файл в процессе записи — проверим в следующий раз */
  }
}
chrome.alarms.onAlarm.addListener((a) => a.name === "dev-reload" && void devAutoReload());
void devAutoReload();

// Значок открывает боковую панель (как у «Сводки комментариев YouTube») или вкладку — по настройке.
async function iconBehavior() {
  const { settings } = await chrome.storage.local.get("settings");
  const panel = !settings || settings.iconOpens !== "tab";
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: panel }).catch(() => {});
}
iconBehavior();
// меняется в настройках — оттуда приходит сообщение «icon-behavior» (без слежения за каждой записью)

function menus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "send-tab", title: "Отправить эту вкладку в Telegram", contexts: ["action"] });
    chrome.contextMenus.create({ id: "site", title: "Собрать вкладки этого сайта и закрыть", contexts: ["action"] });
    chrome.contextMenus.create({ id: "sleep", title: "Усыпить все вкладки окна, кроме текущей", contexts: ["action"] });
    chrome.contextMenus.create({ id: "library", title: "Открыть собранные ссылки во вкладке", contexts: ["action"] });
    chrome.contextMenus.create({ id: "panel", title: "Открыть в боковой панели", contexts: ["action"] });
    // правый щелчок по самой странице или по ссылке на ней. Несколько пунктов Chrome сам собирает
    // в подменю «Сборщик вкладок». В меню вкладок самого Chrome (по названию вкладки) расширения встраиваться не могут.
    const web = ["http://*/*", "https://*/*"];
    const page = (id, title) => chrome.contextMenus.create({ id, title, contexts: ["page"], documentUrlPatterns: web });
    const line = (id) => chrome.contextMenus.create({ id, type: "separator", contexts: ["page"], documentUrlPatterns: web });
    page("send-page", "Отправить страницу в Telegram");
    page("keep-page", "Сохранить в «Собранные» (вкладка останется)");
    page("collect-page", "Собрать эту вкладку и закрыть");
    line("sep-1");
    page("site-page", "Собрать вкладки этого сайта и закрыть");
    page("sleep-page", "Усыпить остальные вкладки окна");
    line("sep-2");
    page("panel-page", "Открыть сборщик в боковой панели");
    page("library-page", "Открыть собранные ссылки во вкладке");
    // по ссылке пункт один — тогда Chrome показывает его сразу в меню, а не в подменю
    chrome.contextMenus.create({ id: "send-link", title: "Отправить ссылку в Telegram", contexts: ["link"], targetUrlPatterns: web });
    // выделен текст — обычного меню страницы Chrome не показывает, пункт тоже один
    chrome.contextMenus.create({ id: "send-text", title: "Отправить текст в Telegram", contexts: ["selection"], documentUrlPatterns: web });
  });
}
chrome.runtime.onInstalled.addListener(menus);
chrome.runtime.onStartup.addListener(menus);
// старые снимки — сверх 3000 — убираем при запуске браузера и обновлении расширения
chrome.runtime.onInstalled.addListener(() => pruneShots().catch(() => {}));
chrome.runtime.onStartup.addListener(() => pruneShots().catch(() => {}));
chrome.runtime.onInstalled.addListener(() => migrateKeys().catch(() => {}));
chrome.runtime.onStartup.addListener(() => migrateKeys().catch(() => {}));

// у каждой вкладки — номер последнего значка: прежний таймер не стирает новый (например, «…» следующей отправки)
const badgeSeq = new Map();
async function badge(text, tabId, ms = 4000, color = "#6d5efc") {
  const seq = (badgeSeq.get(tabId) || 0) + 1;
  badgeSeq.set(tabId, seq);
  await chrome.action.setBadgeBackgroundColor({ color, tabId }).catch(() => {});
  await chrome.action.setBadgeText({ text, tabId }).catch(() => {});
  if (ms)
    setTimeout(() => {
      if (badgeSeq.get(tabId) !== seq) return;
      badgeSeq.delete(tabId);
      chrome.action.setBadgeText({ text: "", tabId }).catch(() => {});
    }, ms);
}

// ---------- Отправить вкладку (страницу, ссылку) в Telegram сразу, без страницы сборщика ----------
// Ссылка попадает и в «Собранные» — с отметкой «В Telegram»: видно, что и когда ушло.
// Ход — на значке: «…» пока идёт, «✓» — в чате бота, «!» — не получилось (с объяснением в плашке на странице).
function sendNote(text) {
  chrome.notifications
    .create({ type: "basic", iconUrl: "icons/icon128.png", title: "Сборщик вкладок", message: text, priority: 0 })
    .catch(() => {});
}

/**
 * Итог — плашкой на самой странице (core/page-toast.js). Ушли с вкладки — на той, что сейчас перед вами.
 * Страница не пускает (служебная, магазин расширений, не отвечает) — обычным уведомлением Chrome.
 */
async function pageNote(tabId, text, kind = "ok") {
  const show = (id, k) =>
    Promise.race([
      chrome.scripting.executeScript({ target: { tabId: id }, func: showToast, args: [text, k], injectImmediately: true }).then(
        (r) => !!(r && r[0] && r[0].result),
        () => false
      ),
      new Promise((r) => setTimeout(() => r(false), 1500)),
    ]);
  let where = tabId;
  if (kind !== "wait") {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t || !t.active) {
      if (t) void show(tabId, "hide"); // «Отправляю…» на прежней вкладке больше не нужна
      const [now] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
      where = now ? now.id : null;
    }
  }
  if (where != null && (await show(where, kind))) return;
  if (kind !== "wait") sendNote(text);
}

// открыт ли сборщик (вкладка или боковая панель) — тогда итог покажет он сам
async function appOpen() {
  try {
    const all = await chrome.runtime.getContexts({ contextTypes: ["TAB", "SIDE_PANEL"] });
    return all.some((c) => (c.documentUrl || "").startsWith(APP));
  } catch (e) {
    return false;
  }
}

// идёт ли сейчас другая отправка (из окна сборщика или предыдущая быстрая)
async function sendBusy() {
  try {
    return (await navigator.locks.query()).held.some((l) => l.name === "tc-send");
  } catch (e) {
    return false;
  }
}

// notify: false — когда спрашивает сборщик (он сам покажет итог); возвращает { ok, text, title, fatal }
// (fatal — не в самой ссылке дело: нет связи, секрета или бот просит подождать — следующие слать незачем)
async function sendToBot(tab, linkUrl, { notify = true } = {}) {
  if (!tab || tab.id == null) [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return { ok: false, text: "Нет текущей вкладки." };
  const say = (text, kind) => notify && pageNote(tab.id, text, kind);
  const url = linkUrl || tab.url || "";
  if (!/^https?:\/\//i.test(url)) {
    await badge("!", tab.id, 4000, "#d14343");
    const text = "Эту страницу не отправить: в бота уходят только веб-адреса (http и https).";
    say(text, "err");
    return { ok: false, text };
  }
  await badge("…", tab.id, 0);
  say("Отправляю в Telegram…", "wait"); // бот мог уснуть — ответ бывает и через минуту
  let ok = false;
  let text = "";
  let fatal = false;
  let title = tab.title || url;
  // пока бот просыпается, не даём фону уснуть: Chrome гасит его через 30 с без дел, и итог бы потерялся
  const keep = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), 20000);
  try {
    // страница — с её названием и описанием; ссылка — только адрес (название бот найдёт сам)
    const g = linkUrl ? {} : await grab(tab);
    const src = linkUrl ? { url: linkUrl, title: linkUrl } : { ...tab, url: g.url && /^https?:/.test(g.url) ? g.url : tab.url };
    const now = Date.now();
    const item = makeItem(src, g, now, now);
    await addItems([item]); // уже есть в списке — останется прежняя запись
    const first = (await load()).items.find((x) => x.nkey === item.nkey) || item;
    title = first.title || title;
    // по очереди с отправкой из сборщика — тот же замок; занят — говорим, что ждём
    const queued = await sendBusy();
    if (queued) say("Идёт другая отправка — эта ссылка уйдёт сразу после неё…", "wait");
    const res = await navigator.locks.request("tc-send", async () => {
      await badge("…", tab.id, 0); // значок прежней отправки мог её «…» сменить
      if (queued) say("Отправляю в Telegram…", "wait"); // очередь дошла
      // пока ждали очереди, запись могли отправить (из окна сборщика) или удалить — берём свежую
      let it = (await load()).items.find((x) => x.nkey === item.nkey);
      if (!it) {
        await addItems([item]);
        it = item;
      }
      if ((it.sentAt || null) !== (first.sentAt || null)) return { sentMeanwhile: true };
      const out = await sendLinks([it], "each", {
        onBatch: async (batch) => {
          const done = [...batch].filter(([, r]) => r.status === "saved" || r.status === "exists");
          const cat = new Map(done.map(([id, r]) => [id, r.category || ""]));
          if (done.length) await patchItems([...cat.keys()], (x) => ({ sentAt: Date.now(), sentCategory: cat.get(x.id) }));
        },
      });
      out.id = it.id;
      return out;
    });
    if (res.sentMeanwhile) {
      ok = true;
      text = "уже отправлена из сборщика";
    } else {
      const r = res.results.get(res.id);
      ok = !!r && (r.status === "saved" || r.status === "exists");
      if (ok) text = r.status === "exists" ? "уже была в архиве бота" : r.category ? `в папке «${r.category}»` : "";
      else if (!r && res.skipped) text = "адрес слишком длинный или с ошибкой — его не отправляли.";
      else text = res.error || (r && r.error) || "бот не принял ссылку.";
      fatal = !ok && !!res.error;
    }
  } catch (e) {
    text = "не получилось — попробуйте ещё раз.";
  } finally {
    clearInterval(keep);
  }
  const name = /^https?:\/\//i.test(title) ? shortUrl(title) : title; // у ссылки названия ещё нет — коротко адрес
  const short = name.length > 80 ? `${name.slice(0, 79)}…` : name;
  // из меню или с клавиатуры итог видно и без значка на панели (его могли спрятать в меню расширений)
  if (ok) say(`В Telegram: «${short}»${text ? ` — ${text}` : ""}`, "ok");
  // сборщик закрыли посреди отправки — ошибку всё равно покажем, а не потеряем
  else if (notify || !(await appOpen())) pageNote(tab.id, `Не отправлено: ${text}`, "err");
  await badge(ok ? "✓" : "!", tab.id, 4000, ok ? "#2e9d5b" : "#d14343");
  return { ok, text, title, fatal };
}

// Выделенный текст — отдельным сообщением со ссылкой на страницу. В «Собранные» не попадает: там только ссылки.
async function sendText(tab, info) {
  if (!tab || tab.id == null || tab.id < 0) [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return;
  const fail = async (text) => {
    pageNote(tab.id, `Не отправлено: ${text}`, "err");
    await badge("!", tab.id, 4000, "#d14343");
  };
  // выделение читаем сразу, пока его не сняли; страница не пускает (PDF) — берём то, что отдал Chrome
  const read = chrome.scripting
    .executeScript({ target: { tabId: tab.id, frameIds: [info.frameId || 0] }, func: readSelection, injectImmediately: true })
    .then((r) => (r && r[0] && r[0].result) || "", () => "");
  const text = pickText(await Promise.race([read, new Promise((r) => setTimeout(() => r(""), 1500))]), info.selectionText);
  if (!text) return fail("не вижу выделенного текста — выделите его ещё раз.");
  if (text.length > QUOTE_MAX) return fail(`слишком длинный текст — ${text.length.toLocaleString("ru-RU")} знаков, предел ${QUOTE_MAX.toLocaleString("ru-RU")}.`);
  await badge("…", tab.id, 0);
  pageNote(tab.id, "Отправляю текст в Telegram…", "wait");
  const keep = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), 20000); // не даём фону уснуть
  let res;
  try {
    const g = await grab(tab);
    const body = quoteBody(makeItem({ ...tab, url: g.url && /^https?:/.test(g.url) ? g.url : tab.url }, g), text);
    if (await sendBusy()) pageNote(tab.id, "Идёт другая отправка — текст уйдёт сразу после неё…", "wait");
    res = await navigator.locks.request("tc-send", async () => {
      await badge("…", tab.id, 0);
      return sendQuote(body);
    });
  } catch (e) {
    res = { error: "не получилось — попробуйте ещё раз." };
  } finally {
    clearInterval(keep);
  }
  if (res.error) return fail(res.error[0].toLowerCase() + res.error.slice(1));
  pageNote(tab.id, quoteDone(res.data), "ok");
  await badge("✓", tab.id, 4000, "#2e9d5b");
}

chrome.commands.onCommand.addListener((cmd, tab) => {
  if (cmd === "send-tab") sendToBot(tab);
});

// Сохранить страницу в «Собранные» без отправки, вкладка остаётся. Итог — на значке и плашкой.
async function keepToList(tab) {
  try {
    const res = await navigator.locks.request("tc-collect", () => collectTabs([tab], { close: false }));
    const fresh = res.added > 0;
    await badge(fresh ? "+" : "✓", tab.id, 3000, "#2e9d5b");
    pageNote(tab.id, fresh ? `Сохранено в «Собранные»: «${(tab.title || shortUrl(tab.url)).slice(0, 80)}»` : "Уже есть в «Собранных»", "ok");
  } catch (e) {
    await badge("!", tab.id, 4000, "#d14343");
    pageNote(tab.id, "Не получилось сохранить — попробуйте ещё раз.", "err");
  }
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  // пункты меню страницы — те же действия, что в меню значка
  const id = { "site-page": "site", "sleep-page": "sleep", "panel-page": "panel", "library-page": "library" }[info.menuItemId] || info.menuItemId;
  if (id === "send-tab" || id === "send-page") return sendToBot(tab);
  if (id === "send-link") return sendToBot(tab, info.linkUrl);
  if (id === "send-text") return sendText(tab, info);
  if (id === "keep-page") return keepToList(tab);
  if (id === "library") return openApp("library", tab);
  if (id === "panel") return chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  if (id === "collect-page") {
    if (untouchable(tab, EXT)) {
      pageNote(tab.id, tab.pinned ? "Закреплённые вкладки не собираются — открепите её или сохраните без закрытия." : "Эту страницу не собрать.", "err");
      return badge("!", tab.id, 4000, "#d14343");
    }
    const res = await navigator.locks.request("tc-collect", () => collectTabs([tab])).catch(() => null);
    // вкладка с недописанным текстом сохраняется, но остаётся открытой — говорим почему
    if (res && !res.items.length)
      pageNote(
        tab.id,
        `Сохранено в «Собранные», но вкладка оставлена открытой: ${
          res.unchecked ? "не успели проверить, нет ли в ней недописанного текста." : res.moved ? "пока собирали, она сменила страницу." : res.stuck ? "страница просит подтвердить закрытие." : "в ней недописанный текст."
        }`,
        "err"
      );
    else if (!res) pageNote(tab.id, "Не получилось собрать вкладку — она осталась открытой.", "err");
    return;
  }
  const all = await chrome.tabs.query({ windowId: tab.windowId, windowType: "normal" });
  if (id === "sleep") {
    const res = await sleepTabs(all.filter((t) => t.id !== tab.id && !untouchable(t, EXT)));
    return badge(String(res.n), tab.id);
  }
  if (id === "site") {
    const site = siteOf(tab.url);
    const fileOk = await chrome.extension.isAllowedFileSchemeAccess().catch(() => false);
    const pick = all.filter((t) => t.id !== tab.id && !untouchable(t, EXT) && siteOf(t.url) === site && (fileOk || !/^file:/i.test(t.url)));
    if (!pick.length) return badge("0", tab.id);
    const res = await navigator.locks.request("tc-collect", () => collectTabs(pick));
    return badge(String(res.items.length), tab.id); // сколько вкладок закрыто (оставленные открытыми не в счёт)
  }
});

// Открыть ссылки из списка; у тех, что были прокручены, — вернуть место прокрутки.
// Нужная прокрутка хранится в chrome.storage.session: усыплённая вкладка грузится, когда вы
// на неё перейдёте (через минуты), а фон к тому времени успевает уснуть и потерять память.
// у каждой вкладки свой ключ — записи для разных вкладок не затирают друг друга
const SK = (id) => `scroll:${id}`;
const LAZY = (id) => `lazy:${id}`; // вкладка вот-вот уснёт: прокрутку применим, когда её разбудят

async function rememberScroll(tabId, y) {
  await chrome.storage.session.set({ [SK(tabId)]: y });
}

async function takeScroll(tabId) {
  const k = SK(tabId);
  const y = (await chrome.storage.session.get(k))[k];
  if (!y) return 0;
  await chrome.storage.session.remove(k);
  return y;
}

// усыпить только что открытую вкладку, когда у неё уже есть настоящий адрес (иначе проснётся пустой)
function discardWhenReady(tabId) {
  const done = () => chrome.tabs.onUpdated.removeListener(on);
  const real = (u) => u && u !== "about:blank";
  let fired = false;
  const on = async (id, change, tab) => {
    if (fired || id !== tabId || !(real(change.url) || real(tab.url))) return;
    fired = true;
    done();
    await chrome.tabs.discard(tabId).catch(() => {});
    await chrome.storage.session.remove(LAZY(tabId)); // теперь прокрутку можно применить при пробуждении
  };
  chrome.tabs.onUpdated.addListener(on);
  // быстрая страница (из кэша) могла получить адрес ещё до того, как мы начали слушать
  chrome.tabs.get(tabId).then((t) => on(tabId, {}, t), () => done());
  setTimeout(() => {
    done();
    chrome.storage.session.remove(LAZY(tabId));
  }, 15000);
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg && msg.type === "send-tab") {
    // то же, что пункт меню «Отправить эту вкладку в Telegram»
    chrome.tabs
      .get(msg.tabId)
      .then((t) => sendToBot(t, undefined, { notify: false }))
      .then(reply, () => reply({ ok: false, text: "этой вкладки уже нет." }));
    return true;
  }
  if (msg && msg.type === "backup-now") {
    sendBackup({ manual: true }).then(reply, () => reply({ ok: false, text: "Копия не отправлена." }));
    return true;
  }
  if (msg && msg.type === "backup-soon") {
    // после крупного сбора — копия, если последняя была давно (больше часа назад)
    backupDue(3600 * 1000).then((due) => due && sendBackup()).catch(() => {});
    return false;
  }
  if (msg && msg.type === "sync-now") {
    // общий список: gap — сборщик открыли (не чаще раза в минуту), без него — включили в настройках
    syncNow(msg.gap).then(reply);
    return true;
  }
  if (msg && msg.type === "schedule") {
    schedule().then(() => reply({ ok: true }));
    return true;
  }
  if (msg && msg.type === "icon-behavior") {
    iconBehavior().then(() => reply({ ok: true }));
    return true;
  }
  if (msg && msg.type === "open-app") {
    (async () => {
      try {
        const [active] = await chrome.tabs.query({ active: true, windowId: msg.windowId });
        await chrome.storage.session.set({ fromTab: active ? active.id : null });
        await openApp(msg.view === "library" ? "library" : "", active || { windowId: msg.windowId });
        reply({ ok: true });
      } catch (e) {
        reply({ ok: false });
      }
    })();
    return true;
  }
  if (msg && msg.type === "focus-tab") {
    focusTab(msg.tabId).then((ok) => reply({ ok }));
    return true;
  }
  if (msg && msg.type === "open") {
    (async () => {
      let n = 0;
      let switched = 0;
      const opened = []; // какие адреса реально открылись (или уже были открыты)
      // какие из ссылок уже открыты во вкладках: их не дублируем
      const openByKey = new Map();
      for (const t of await chrome.tabs.query({})) if (t.url && !t.url.startsWith(EXT)) openByKey.set(normalizeUrl(t.url), t);
      // справа от активной вкладки: из вкладки сборщика — от неё, из боковой панели — от открытой рядом
      let base = sender.tab;
      if (!base && msg.windowId != null) [base] = await chrome.tabs.query({ active: true, windowId: msg.windowId });
      let index = base ? base.index + 1 : undefined;
      const newWin = new Map(); // закрытое окно → открытое вместо него
      for (const it of msg.items) {
        if (!/^(https?|file|ftp):/i.test(it.url || "")) continue; // javascript:, chrome:// и т.п. не открываем
        // force — «Вернуть» после «Закрыть дубли»: открыть копию, хоть такая страница и открыта
        const already = msg.force ? null : openByKey.get(normalizeUrl(it.url));
        if (already) {
          // одна ссылка — переключаемся на её вкладку; из нескольких — просто не открываем вторую копию
          if (msg.items.length === 1 && !msg.restore) await focusTab(already.id);
          switched++;
          opened.push(it.url);
          continue;
        }
        try {
          const active = msg.items.length === 1 && !msg.restore; // «Вернуть» — фоном, как вкладка и была
          // своё окно и место («Вернуть» после «Закрыть» и «Закрыть дубли»)
          let t = null;
          let fresh = false; // первая вкладка нового окна — она в нём активная, усыплять её нельзя
          if (Number.isInteger(it.windowId)) {
            const windowId = newWin.get(it.windowId) || it.windowId;
            t = await chrome.tabs.create({ url: it.url, active, windowId, index: Number.isInteger(it.index) && it.index >= 0 ? it.index : undefined }).catch(() => null);
            // окно закрылось вместе с последней вкладкой — открываем такое же заново; не вышло — рядом, как обычно
            if (!t && !(await chrome.windows.get(windowId).catch(() => null))) {
              const w = await chrome.windows.create({ url: it.url, focused: false }).catch(() => null);
              if (w && w.tabs && w.tabs[0]) {
                newWin.set(it.windowId, w.id);
                t = w.tabs[0];
                fresh = true;
              }
            }
          }
          if (!t) t = await chrome.tabs.create({ url: it.url, active, windowId: base && base.windowId, index: index === undefined ? undefined : index++ });
          // все, кроме первой, — усыплёнными: загрузятся, когда вы на них перейдёте
          const lazy = msg.lazy && msg.items.length > 1 && n >= 1 && !fresh;
          if (lazy) await chrome.storage.session.set({ [LAZY(t.id)]: true });
          if (it.scrollY > 0) {
            await rememberScroll(t.id, it.scrollY);
            // быстрая страница могла загрузиться, пока запоминали, — тогда прокручиваем сразу
            const now = await chrome.tabs.get(t.id).catch(() => null);
            if (!lazy && now && now.status === "complete") applyScroll(t.id);
          }
          if (lazy) discardWhenReady(t.id);
          n++;
          opened.push(it.url);
        } catch (e) {
          /* одна негодная ссылка не мешает открыть остальные */
        }
      }
      reply({ ok: true, n, switched, opened });
    })();
    return true;
  }
});

/** Перейти к вкладке: сделать её активной и поднять её окно. */
async function focusTab(tabId) {
  try {
    const t = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
    return true;
  } catch (e) {
    return false;
  }
}

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === "complete") applyScroll(tabId);
});

async function applyScroll(tabId) {
  // вкладку сейчас усыпят — прокрутку не тратим, применим, когда вы на неё перейдёте
  if ((await chrome.storage.session.get(LAZY(tabId)))[LAZY(tabId)]) return;
  const y = await takeScroll(tabId);
  if (!y) return;
  chrome.scripting
    .executeScript({
      target: { tabId },
      func: (y) => {
        const go = () => window.scrollTo({ top: y, behavior: "instant" });
        go();
        setTimeout(go, 600); // страницы, которые дорисовываются после загрузки
      },
      args: [y],
    })
    .catch(() => {});
}
chrome.tabs.onRemoved.addListener((id) => chrome.storage.session.remove([SK(id), LAZY(id)]).catch(() => {}));

// ---------------------------------------------------------------- снимки для предпросмотра
// Когда вы переходите на вкладку (или она догрузилась на экране), снимаем видимую часть
// и уменьшаем до 640 px. Спящие и фоновые вкладки снять нельзя — только то, что на экране.
let shotTimer = null;
let lastShot = 0;

async function shotsOn() {
  const { settings } = await chrome.storage.local.get("settings");
  return !settings || settings.shots !== false;
}

function scheduleShot(tabId) {
  clearTimeout(shotTimer);
  // даём странице дорисоваться; не чаще ~1 снимка в секунду (лимит Chrome — 2 в секунду)
  shotTimer = setTimeout(() => takeShot(tabId), Math.max(900, 1100 - (Date.now() - lastShot)));
}

async function takeShot(tabId) {
  try {
    if (!(await shotsOn())) return;
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active || tab.incognito || tab.status !== "complete" || !collectable(tab.url) || tab.url.startsWith(EXT)) return;
    const win = await chrome.windows.get(tab.windowId);
    if (win.state === "minimized") return;
    if (isPrivate(tab.url)) return;
    // страница с полем пароля (вход, оплата) — тоже не снимаем
    // поле пароля (вход, оплата) — в любом кадре страницы, в том числе во встроенных окнах оплаты
    const probes = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => !!document.querySelector('input[type="password"], #tab-collector-toast'), injectImmediately: true }).catch(() => null);
    // и пока на странице наша плашка — она попала бы на снимок
    if (!probes || probes.some((p) => p && p.result)) return;
    lastShot = Date.now();
    const data = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 80 });
    // пока снимали, вкладку могли переключить — проверяем, что сняли ту же страницу
    const again = await chrome.tabs.get(tabId);
    if (!again.active || again.url !== tab.url) return;
    await putShot(normalizeUrl(tab.url), await shrink(data));
    // фон засыпает и счётчики в памяти теряются — чистим случайно, в среднем раз в 50 снимков
    if (Math.random() < 0.02) pruneShots().catch(() => {});
  } catch (e) {
    /* вкладку закрыли, окно скрыто или страницу снимать нельзя */
  }
}

chrome.tabs.onActivated.addListener(({ tabId }) => scheduleShot(tabId));
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status === "complete" && tab.active) scheduleShot(tabId);
});

// ---------------------------------------------------------------- автоусыпление и автокопия
// Раз в 15 минут: вкладки, к которым вы не возвращались дольше заданного (Настройки), усыпляются —
// кроме закреплённых, активных, со звуком и с недописанным текстом. Раз в сутки — копия списка в бота.
async function schedule() {
  const st = await loadSettings();
  if (st.autoSleepHours > 0) {
    if (!(await chrome.alarms.get("tc-autosleep"))) chrome.alarms.create("tc-autosleep", { periodInMinutes: 15 });
  } else await chrome.alarms.clear("tc-autosleep");
  if (st.autoBackup !== false) {
    if (!(await chrome.alarms.get("tc-backup"))) chrome.alarms.create("tc-backup", { periodInMinutes: 60, delayInMinutes: 5 });
  } else await chrome.alarms.clear("tc-backup");
  await scheduleSync(st.sync !== false);
}
chrome.runtime.onInstalled.addListener(() => schedule().catch(() => {}));
chrome.runtime.onStartup.addListener(() => schedule().catch(() => {}));
chrome.runtime.onStartup.addListener(() => void syncNow());
schedule().catch(() => {}); // и при каждом пробуждении фона (выключили и включили расширение — будильники вернутся)

// мессенджеры, созвоны, почта: в фоне ждут сообщений и звонков — их не усыпляем
const KEEP_AWAKE = /(^|\.)(web\.telegram\.org|web\.whatsapp\.com|discord\.com|app\.slack\.com|meet\.google\.com|zoom\.us|teams\.microsoft\.com|teams\.live\.com|vk\.com|web\.max\.ru|mail\.google\.com|mail\.yandex\.ru|e\.mail\.ru|outlook\.live\.com|outlook\.office\.com)$/i;

// когда вы ушли с вкладки: lastAccessed у Chrome — время, когда на неё пришли
async function noteLeave(windowId, newTabId) {
  const k = `act:${windowId}`;
  const prev = (await chrome.storage.session.get(k))[k];
  const set = { [k]: newTabId };
  if (prev != null && prev !== newTabId) set[`left:${prev}`] = Date.now();
  await chrome.storage.session.set(set);
}
// по очереди: при быстром Ctrl+Tab вызовы читали бы одно и то же «прошлое» и теряли время ухода
let leaveChain = Promise.resolve();
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  leaveChain = leaveChain.then(() => noteLeave(windowId, tabId)).catch(() => {});
});
chrome.tabs.onRemoved.addListener((id) => chrome.storage.session.remove(`left:${id}`).catch(() => {}));

async function autoSleep() {
  const st = await loadSettings();
  const hours = Number(st.autoSleepHours) || 0;
  if (hours <= 0) return;
  const old = Date.now() - hours * 3600 * 1000;
  const all = await chrome.tabs.query({ windowType: "normal" });
  const left = await chrome.storage.session.get(all.map((t) => `left:${t.id}`));
  const tabs = all.filter((t) => {
    if (t.active || t.discarded || t.pinned || t.audible || untouchable(t, EXT)) return false;
    let host = "";
    try {
      host = new URL(t.url).hostname;
    } catch (e) {
      /* пусто */
    }
    if (KEEP_AWAKE.test(host)) return false;
    const last = Math.max(t.lastAccessed || 0, left[`left:${t.id}`] || 0);
    return last > 0 && last < old;
  });
  if (tabs.length) await sleepTabs(tabs); // проверит черновики сама
}

chrome.alarms.onAlarm.addListener((a) => {
  if (isSyncAlarm(a.name)) void syncNow();
  if (a.name === "tc-autosleep") autoSleep().catch(() => {});
  // будильник раз в час, а копия — раз в сутки (если компьютер спал, догоним при пробуждении)
  if (a.name === "tc-backup") backupDue().then((due) => due && sendBackup()).catch(() => {});
});
