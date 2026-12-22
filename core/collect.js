// Сбор вкладок: прочитать со страниц название/описание/прокрутку, сохранить в список,
// закрыть. «Усыпить» — выгрузить из памяти (chrome.tabs.discard), вкладка остаётся.
// Используется и страницей расширения, и фоном (пункт меню значка).

import { makeItem, addItems } from "./store.js";
import { collectable } from "./url.js";

// выполняется ВНУТРИ вкладки — только то, что есть на самой странице
function readPage() {
  const pick = (...sels) => {
    for (const s of sels) {
      const el = document.querySelector(s);
      const v = el && (el.getAttribute("content") || "").trim();
      if (v) return v;
    }
    return "";
  };
  // YouTube и многие другие переходят между страницами без перезагрузки, а метатеги оставляют от первой:
  // второе видео сохранилось бы с названием и описанием первого. Адрес с загрузки сменился — верим метатегам,
  // только если они про эту страницу (совпал их адрес или название), иначе берём название вкладки
  const stale = () => {
    try {
      const nav = performance.getEntriesByType("navigation")[0];
      const page = (u) => (/#[!/]/.test(u) ? u : u.split("#")[0]); // «#/page» — тоже адрес страницы
      if (!nav || page(nav.name) === page(location.href)) return false;
      const og = pick('meta[property="og:url"]');
      if (og) {
        const u = new URL(og, location.href);
        const here = new URLSearchParams(location.search);
        if (u.pathname === location.pathname && [...u.searchParams].every(([k, v]) => here.get(k) === v)) return false;
      }
      const norm = (s) => s.replace(/^\(\d+\+?\)\s*/, "").replace(/\s+/g, " ").trim().toLowerCase();
      const a = norm(pick('meta[property="og:title"]'));
      const b = norm(document.title);
      return !(a && b && (b.startsWith(a) || a.startsWith(b)));
    } catch (e) {
      return false;
    }
  };
  const old = stale();
  return {
    title: (!old && pick('meta[property="og:title"]')) || document.title,
    description: old ? "" : pick('meta[property="og:description"]', 'meta[name="description"]'),
    image: old ? "" : pick('meta[property="og:image"]'),
    siteName: pick('meta[property="og:site_name"]'),
    ogType: old ? "" : pick('meta[property="og:type"]'),
    url: location.href,
    scrollY: window.scrollY,
  };
}

export async function grab(tab, timeout = 1500) {
  // выгруженная или ещё не загруженная вкладка скрипт не выполнит — хватит адреса и заголовка
  if (tab.discarded || tab.status === "unloaded" || !/^https?:/.test(tab.url)) return {};
  try {
    const run = chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readPage, injectImmediately: true });
    const res = await Promise.race([run, new Promise((r) => setTimeout(() => r(null), timeout))]);
    return (res && res[0] && res[0].result) || {};
  } catch (e) {
    return {};
  }
}

/**
 * Закрыть вкладки и вернуть номера тех, что действительно закрылись (Set) — по свежему списку вкладок,
 * а не по ответу Chrome: на первой уже закрытой он прерывает всю пачку, а если страница спрашивает
 * «Покинуть сайт?», не отвечает вовсе, пока вы не решите. Ждём, пока вкладки убывают; перестали — идём дальше.
 */
export async function removeTabs(ids, idle = 2500) {
  const open = async () => new Set((await chrome.tabs.query({})).map((t) => t.id));
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50);
    let settled = false;
    const run = chrome.tabs
      .remove(part)
      .catch(() => Promise.all(part.map((id) => chrome.tabs.remove(id).catch(() => {})))) // какую-то уже закрыли — по одной
      .then(() => (settled = true));
    let left = part.length;
    let since = Date.now();
    while (!settled) {
      await Promise.race([run, new Promise((r) => setTimeout(r, 200))]);
      if (settled) break;
      const now = await open();
      const n = part.filter((id) => now.has(id)).length;
      if (n < left) {
        left = n;
        since = Date.now();
      } else if (Date.now() - since > idle) break;
    }
  }
  const now = await open();
  return new Set(ids.filter((id) => !now.has(id)));
}

/** Вкладки, которые нельзя трогать: закреплённые, сама страница расширения, служебные. */
export function untouchable(tab, extOrigin) {
  if (tab.pinned) return "pinned";
  if (tab.incognito) return "system";
  if (!tab.url || tab.url.startsWith(extOrigin)) return "self";
  if (!collectable(tab.url)) return "system";
  return "";
}

/**
 * Собрать вкладки в список и закрыть их. onProgress(done, total).
 * Вкладки с недописанным текстом (или которые не успели проверить) сохраняются в список,
 * но остаются открытыми (kept).
 * Возвращает { added, merged, ids, items (закрытые), closed, kept, unchecked, moved, stuck (оставлены открытыми) }
 * — closed для «Вернуть»: [{ url, scrollY, windowId, index }], открыть в прежних окнах на прежних местах.
 */
export async function collectTabs(tabs, { close = true, onProgress } = {}) {
  const startedAt = Date.now(); // одно время на весь сбор — по нему «Собранные» группируются «по сборам»
  const items = [];
  const drafts = new Set();
  const unchecked = new Set(); // не успели проверить — тоже оставляем открытыми, но причина другая
  const moved = new Set(); // перешли на неё или она сменила страницу, пока шёл сбор
  let done = 0;
  const queue = tabs.slice();
  const worker = async () => {
    while (queue.length) {
      const tab = queue.shift();
      const g = await grab(tab);
      // недописанный текст: проверка как у «Усыпить» (все кадры, shadow DOM); не успели — не закрываем
      // состояние — свежее: спящую вкладку могли разбудить и начать в ней писать, пока шёл сбор
      const cur = (await chrome.tabs.get(tab.id).catch(() => null)) || tab;
      const loaded = !cur.discarded && cur.status !== "unloaded" && /^https?:/.test(cur.url);
      const check = loaded ? await draftIn(cur) : "no";
      if (check !== "no") drafts.add(tab.id);
      if (check === "unknown") unchecked.add(tab.id);
      // вкладка могла перейти на другую страницу, пока шёл сбор: адрес и название — с одной страницы
      const t = g.url && /^https?:/.test(g.url) ? { ...tab, url: g.url } : tab;
      items.push({ order: tabs.indexOf(tab), item: makeItem(t, g, startedAt, startedAt), draft: drafts.has(tab.id), tabId: tab.id });
      done++;
      onProgress && onProgress(done, tabs.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, tabs.length) }, worker));
  items.sort((a, b) => a.order - b.order);
  const res = await addItems(items.map((x) => x.item));
  res.items = items.filter((x) => !x.draft).map((x) => x.item); // только те, что закрываем (для «Вернуть»)
  res.kept = drafts.size - unchecked.size; // с недописанным текстом
  res.unchecked = unchecked.size; // не успели проверить
  res.closed = [];
  // закрываем только после того, как список записан: ничего не теряется
  if (close) {
    // пока шёл сбор, вы могли перейти на одну из вкладок (и начать печатать) или она ушла на
    // другую страницу — такие оставляем открытыми: сохранённая запись не про то, что в ней сейчас
    const saved = new Map(items.map((x) => [x.tabId, x.item.url]));
    const now = new Map((await chrome.tabs.query({})).map((t) => [t.id, t]));
    for (const t of tabs) {
      const cur = now.get(t.id);
      if (cur && !drafts.has(t.id) && ((cur.active && !t.active) || (cur.url !== saved.get(t.id) && cur.url !== t.url))) {
        drafts.add(t.id);
        moved.add(t.id);
      }
    }
    res.kept = drafts.size - unchecked.size - moved.size;
    res.unchecked = unchecked.size;
    res.moved = moved.size; // вы на них перешли или они сменили страницу во время сбора
    const ids = tabs.map((t) => t.id).filter((id) => !drafts.has(id));
    const gone = await removeTabs(ids);
    const shut = items.filter((x) => gone.has(x.tabId));
    res.items = shut.map((x) => x.item);
    res.closed = shut.map(({ item, tabId }) => {
      const { windowId, index } = now.get(tabId) || {};
      return { url: item.url, scrollY: item.scrollY || 0, windowId, index };
    });
    res.stuck = ids.length - gone.size; // страница спрашивает «Покинуть сайт?»
  }
  return res;
}

// выполняется ВНУТРИ вкладки: есть ли недописанный текст (поле изменено, но не отправлено) и где прокрутка
function hasDraft() {
  // видно ли поле (в том числе в окне поверх страницы с position: fixed)
  const visible = (el) => el.getClientRects().length > 0;
  // строку поиска страница часто заполняет сама (YouTube, Google) — это не черновик
  // по имени — только однострочные поля: <textarea name="text"> — это комментарий, а не поиск (у Google поиск — <textarea>, но в форме поиска)
  const isSearch = (f) =>
    !!f.closest('[role="search"]') ||
    (f.tagName === "INPUT" &&
      (f.type === "search" ||
        /^(q|query|search|text)$/i.test(f.name || "") ||
        /(?<!re)search|поиск|найти|искать/i.test([f.name, f.id, f.placeholder, f.getAttribute("aria-label")].join(" ")) ||
        !!f.closest('form[action*="search"]')));
  // редактор комментария, поста, письма (contenteditable): текст в нём, даже если вы уже щёлкнули мимо.
  // Вложенное нередактируемое — подсказка «Напишите что-нибудь», а не ваш текст
  const written = (el) => {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (!/[^\s\u200b\ufeff]/.test(n.data)) continue;
      const box = n.parentElement && n.parentElement.closest("[contenteditable]");
      if (!box || box.getAttribute("contenteditable") !== "false") return true;
    }
    return false;
  };
  // на странице (в этом кадре) ни разу не щёлкали и не печатали — текст в редакторе поставил сам сайт
  const touched = !navigator.userActivation || navigator.userActivation.hasBeenActive;
  // в Notion, Google Документах, Linear редактор — вся страница и сохраняется сама, а в примерах кода (MDN, react.dev)
  // текст лежит с самого начала: там смотрим только поле, где вы сейчас пишете
  const allEditor = /(^|\.)(notion\.(so|site|com)|docs\.google\.com|linear\.app)$/.test(location.hostname);
  const code = ".cm-editor, .CodeMirror, .monaco-editor, .ace_editor";
  let ed = document.activeElement;
  while (ed && ed.shadowRoot && ed.shadowRoot.activeElement) ed = ed.shadowRoot.activeElement;
  // Вы меняли это поле? Обычно видно по отличию от начального значения. Но сайты на React держат «начальное» равным
  // набранному — там спрашиваем браузер: :user-valid / :user-invalid — поле, которое правил человек. Срабатывает, когда
  // из поля вышли (в том числе на другую вкладку); пока курсор ещё в нём — считаем, что вы в нём пишете
  const edited = (f) => {
    if (f.value !== f.defaultValue || (touched && f === ed && document.hasFocus())) return true;
    try {
      return f.matches(":user-valid, :user-invalid");
    } catch (e) {
      return false; // Chrome до 119
    }
  };
  const scan = (root) => {
    const fields = root.querySelectorAll("textarea, input:not([type]), input[type=text], input[type=email], input[type=url], input[type=number], input[type=tel]");
    for (const f of fields) if (f.value && edited(f) && !isSearch(f) && visible(f)) return true;
    if (touched && !allEditor) for (const el of root.querySelectorAll('[contenteditable]:not([contenteditable="false"])')) if (el.isContentEditable && !el.closest(code) && visible(el) && written(el)) return true;
    for (const el of root.querySelectorAll("*")) if (el.shadowRoot && scan(el.shadowRoot)) return true;
    return false;
  };
  const draft = scan(document) || !!(touched && ed && ed.isContentEditable && written(ed));
  return { draft, y: window.scrollY };
}

/** { draft: "yes" | "no" | "unknown", y } — y: прокрутка страницы (для «Вернуть» после «Закрыть»). */
export async function pageCheck(tab) {
  if (tab.status === "unloaded" || !/^https?:/.test(tab.url)) return { draft: "no", y: 0 };
  try {
    // все кадры страницы (окно комментария бывает во встроенном кадре); не ждём, пока догрузятся
    const run = chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: hasDraft, injectImmediately: true });
    const res = await Promise.race([run, new Promise((r) => setTimeout(() => r(null), 1500))]);
    if (!res) return { draft: "unknown", y: 0 };
    const top = res.find((x) => x && x.frameId === 0);
    return { draft: res.some((x) => x && x.result && x.result.draft) ? "yes" : "no", y: (top && top.result && top.result.y) || 0 };
  } catch (e) {
    return { draft: "no", y: 0 }; // на страницу нельзя попасть скриптом (магазин расширений, PDF) — там и черновика нашего не найти
  }
}

/** "yes" | "no" | "unknown": не успели проверить — не усыпляем (лучше оставить, чем потерять текст). */
export async function draftIn(tab) {
  return (await pageCheck(tab)).draft;
}

/**
 * Просто закрыть вкладки — без сохранения в список. Как при сборе: вкладки с недописанным текстом
 * (или которые не успели проверить) и те, на которые вы тем временем перешли или которые сменили
 * страницу, остаются открытыми. Возвращает { closed: [{ url, windowId, index, scrollY }], drafts, unknown, moved, stuck }
 * — closed для «Вернуть»: открыть в прежних окнах на прежних местах.
 */
export async function closeTabs(tabs, onProgress) {
  const out = { closed: [], drafts: 0, unknown: 0, moved: 0, stuck: 0 };
  // перешли на вкладку или она сменила страницу (сравниваем с тем, что было в списке)
  const changed = (t, now) => !now || now.url !== t.url || (now.active && !t.active);
  const snap = async () => new Map((await chrome.tabs.query({}).catch(() => [])).map((x) => [x.id, x]));
  // 1) проверяем все, ничего не закрывая: иначе закрытая активная сделает активной соседнюю,
  //    и та сочтётся «вы на неё перешли»
  const before = await snap();
  const ok = new Map(); // id → прокрутка
  const queue = tabs.slice();
  let done = 0;
  const worker = async () => {
    while (queue.length) {
      const t = queue.shift();
      const cur = before.get(t.id);
      if (cur && changed(t, cur)) out.moved++;
      else if (cur) {
        const c = await pageCheck(cur);
        if (c.draft === "yes") out.drafts++;
        else if (c.draft === "unknown") out.unknown++;
        else ok.set(t.id, c.y);
      }
      onProgress && onProgress(++done, tabs.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, tabs.length) }, worker));
  // 2) свежий снимок — ещё до первого закрытия: по нему решаем и запоминаем окна и места для «Вернуть»
  const now = await snap();
  const go = [];
  for (const t of tabs) {
    if (!ok.has(t.id)) continue;
    const n = now.get(t.id);
    if (!n) continue; // уже закрыта
    if (changed(t, n)) out.moved++;
    else go.push({ id: t.id, url: n.url, windowId: n.windowId, index: n.index, scrollY: ok.get(t.id) });
  }
  // 3) закрываем
  const gone = await removeTabs(go.map((x) => x.id));
  out.stuck = go.length - gone.size; // страница спрашивает «Покинуть сайт?»
  out.closed = go.filter((x) => gone.has(x.id)).map(({ id, ...rest }) => rest);
  return out;
}

/**
 * Выгрузить из памяти. Пропускаем активные (Chrome не даст), со звуком (музыка, звонок)
 * и с недописанным текстом — Chrome при выгрузке его не сохранит.
 * Возвращает { n, audible, drafts }.
 */
export async function sleepTabs(tabs, onProgress) {
  const out = { n: 0, audible: 0, drafts: 0, unknown: 0 };
  const queue = tabs.filter((t) => !t.active && !t.discarded);
  const total = queue.length;
  let done = 0;
  // по 8 вкладок одновременно, как при сборе: сотни вкладок — секунды, а не минуты
  const worker = async () => {
    while (queue.length) {
      const t = queue.shift();
      const d = t.audible ? "" : await draftIn(t);
      if (t.audible) out.audible++;
      else if (d === "yes") out.drafts++;
      else if (d === "unknown") out.unknown++;
      else {
        try {
          if (await chrome.tabs.discard(t.id)) out.n++;
        } catch (e) {
          /* вкладку закрыли или её нельзя выгрузить */
        }
      }
      onProgress && onProgress(++done, total);
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, total) }, worker));
  return out;
}
