// Связь с ботом-архивом (@SaveandSort_bot): POST /api/save-links с секретом X-Sec-Token.
// Секрет — в настройках расширения или в local-config.js (файл не попадает в git).

import { DEFAULTS } from "../config.js";
import { loadSettings } from "./store.js";
import { payload, batches, botError, batchKey } from "./format.js";

let localCfg = null;
async function localConfig() {
  if (localCfg) return localCfg;
  localCfg = {};
  try {
    const r = await fetch(chrome.runtime.getURL("local-config.js"));
    if (r.ok) {
      const src = (await r.text()).replace(/^\s*\/\/.*$/gm, "");
      for (const key of ["token", "baseUrl"]) {
        const m = src.match(new RegExp(`\\b${key}\\s*:\\s*["'\`]([^"'\`]*)["'\`]`));
        if (m) localCfg[key] = m[1];
      }
    }
  } catch (e) {
    /* файла нет — секрет в настройках */
  }
  return localCfg;
}

/** Адрес бота, который будет и без настройки (из local-config.js или по умолчанию). */
export async function defaultBaseUrl() {
  return ((await localConfig()).baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, "");
}

// части списков, ушедшие боту без ответа «принято» (он мог и создать пост): ключ → записи и сам
// запрос, чтобы повторить слово в слово. Бот помнит повторы сутки — дольше и мы не храним
const UNCONFIRMED = "tc-unconfirmed-parts";
const UNCONFIRMED_TTL = 23 * 3600 * 1000;
const sentMark = (part) => part.map((it) => +it.sentAt || 0).join(",");
async function unconfirmed() {
  try {
    const all = (await chrome.storage.session.get(UNCONFIRMED))[UNCONFIRMED] || {};
    const now = Date.now();
    return Object.fromEntries(
      Object.entries(all).filter(([, v]) => v && Array.isArray(v.ids) && v.body && Array.isArray(v.body.items) && now - v.at < UNCONFIRMED_TTL)
    );
  } catch (e) {
    return {};
  }
}
async function rememberPart(key, v) {
  try {
    await navigator.locks.request("tc-unconfirmed", async () => {
      const all = await unconfirmed();
      if (v) all[key] = v;
      else delete all[key];
      // самые свежие 30 — старее бот всё равно не узнает
      const keep = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, 30);
      await chrome.storage.session.set({ [UNCONFIRMED]: Object.fromEntries(keep) });
    });
  } catch (e) {
    /* без памяти — разобьём заново */
  }
}

export async function botSettings() {
  const settings = await loadSettings();
  // local-config.js читаем, только если в настройках чего-то нет (файла может и не быть)
  const lc = settings.token && settings.baseUrl ? {} : await localConfig();
  return {
    baseUrl: (settings.baseUrl || lc.baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, ""),
    token: settings.token || lc.token || "",
    tokenFromFile: !settings.token && !!lc.token,
  };
}

// запрос each идёт долго: бот сохраняет ссылки по одной и ждёт ИИ (до минут при лимитах Groq).
// signal — «Остановить» прерывает и сам запрос, а не только ожидание между пачками.
async function post(path, body, s, timeout = 6 * 60000, signal) {
  const signals = [AbortSignal.timeout(timeout)];
  if (signal) signals.push(signal);
  const t0 = Date.now();
  try {
    const r = await fetch(s.baseUrl + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Sec-Token": s.token },
      body: JSON.stringify(body),
      signal: AbortSignal.any(signals),
    });
    let data = null;
    try {
      data = await r.json();
    } catch (e) {
      /* не JSON */
    }
    return { status: r.status, data, ms: Date.now() - t0 };
  } catch (e) {
    return { status: 0, data: null, ms: Date.now() - t0, aborted: !!(signal && signal.aborted) };
  }
}

/** Проверка связи: бот проснулся и принимает секрет (пустой запрос → 400, а не 403). */
export async function ping() {
  const s = await botSettings();
  if (!s.token) return { ok: false, text: "Впишите секрет бота." };
  const r = await post("/api/save-links", { mode: "each", items: [] }, s, 60000);
  if (r.status === 400) return { ok: true, text: "Бот на связи и принимает секрет." };
  if (r.status === 200) return { ok: true, text: "Бот на связи." };
  return { ok: false, text: botError(r.status, r.data) };
}

/** Отправить выделенный текст (quote.quoteBody). Возвращает { data } или { error }. Повтор безопасен: бот узнает тот же текст. */
export async function sendQuote(body) {
  const s = await botSettings();
  if (!s.token) return { error: "Впишите секрет бота в настройках сборщика." };
  let r;
  for (let i = 0; i < 4; i++) {
    if (i) await sleep(QUOTE_RETRY);
    r = await post("/api/save-text", body, s, 3 * 60000);
    // бот просыпается на Render — пробуем ещё; ответил сам (есть code) или думал долго — нет
    if (!([0, 502, 503].includes(r.status) && !(r.data && r.data.code) && r.ms < QUICK)) break;
  }
  if (r.status === 200 && r.data && r.data.ok) return { data: r.data };
  const code = r.data && r.data.code;
  if (r.status === 404 || r.status === 405) return { error: "Обновите бота: он пока не умеет принимать текст." };
  if (r.status === 413 || code === "too_large") return { error: "Слишком длинный текст — выделите кусок поменьше." };
  if (r.status === 400) return { error: "Бот не принял этот текст." };
  if (r.status === 429) {
    const min = Math.ceil((Number(r.data && r.data.retryAfter) || 60) / 60);
    return { error: `Бот просит подождать ${min >= 60 ? `${Math.ceil(min / 60)} ч` : `${min} мин`}: так он бережёт бесплатные лимиты ИИ. Отправьте этот текст позже.` };
  }
  if (r.status === 0 && r.ms >= QUICK) return { error: "Бот не ответил вовремя. Посмотрите в чате бота, пришёл ли текст; отправить ещё раз можно — второй раз он не запишется." };
  return { error: botError(r.status, r.data) };
}

const QUOTE_RETRY = 15000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_WAIT = 12 * 60; // ждём сами не дольше 12 минут
const QUICK = 5000; // сбой быстрее 5 с — бот не успел ничего сохранить, можно повторить

/** Бот примет только обычные адреса до 2048 символов — остальные не отправляем. */
export function sendable(item) {
  if (!/^https?:\/\//i.test(item.url || "") || item.url.length > 2048 || /\s/.test(item.url)) return false;
  try {
    new URL(item.url);
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Отправить ссылки. mode: "each" | "list".
 * onStep({sent, total, waiting}) — для хода отправки; onBatch(Map id → результат) — после
 * каждой принятой пачки (чтобы сразу отметить «в Telegram», а не в самом конце).
 * Возвращает { results, error, stopped, paused, skipped, saved, exists, failed, posts }.
 */
export async function sendLinks(items, mode, { title = "", desc, onStep, onBatch, signal } = {}) {
  const s = await botSettings();
  const out = { results: new Map(), error: "", stopped: false, paused: false, skipped: 0, saved: 0, exists: 0, failed: 0, posts: 0 };
  if (!s.token) {
    out.error = "Впишите секрет бота в настройках.";
    return out;
  }
  const good = items.filter(sendable);
  out.skipped = items.length - good.length;
  // Бот бережёт лимиты Groq: не больше ~30 новых постов за 10 минут. Если он просит подождать
  // недолго — ждём сами (с отсчётом), если долго — останавливаемся: остальное останется
  // в «Не отправлены», и его можно дослать позже.
  // часть списка, на которую бот в прошлый раз не ответил (мог и создать пост), — тем же запросом:
  // описания с тех пор могли уточниться, и иначе части разбились бы по-другому — новый ключ, второй пост
  let queue = null;
  const sameBody = new Map(); // часть → прежний запрос
  if (mode === "list") {
    const byId = new Map(good.map((it) => [it.id, it]));
    const used = new Set();
    const fixed = [];
    for (const prev of Object.values(await unconfirmed()).sort((a, b) => a.at - b.at)) {
      const part = prev.ids.map((id) => byId.get(id)).filter(Boolean);
      // те же записи и с тех пор не отправлены другим путём (иначе это уже сознательная повторная отправка)
      if (!part.length || part.length !== prev.ids.length || part.some((it) => used.has(it.id)) || sentMark(part) !== prev.sent) continue;
      part.forEach((it) => used.add(it.id));
      fixed.push(part);
      sameBody.set(part, prev.body);
    }
    if (fixed.length) queue = [...fixed, ...batches("list", good.filter((it) => !used.has(it.id)))];
  }
  queue = queue || batches(mode, good);
  const total = queue.length;
  let sent = 0;
  let done = 0;
  const aborted = () => !!(signal && signal.aborted);
  const wait = async (sec) => {
    for (let left = sec; left > 0; left--) {
      if (aborted()) return false;
      onStep && onStep({ sent, total: good.length, waiting: left });
      await sleep(1000);
    }
    return !aborted();
  };
  const tooLong = (sec) =>
    `Бот просит подождать ${sec >= 3600 ? `${Math.ceil(sec / 3600)} ч` : `${Math.ceil(sec / 60)} мин`}: так он бережёт бесплатные лимиты ИИ. Остальные ссылки остались в разделе «Не отправлены».`;
  let wakeTries = 0;
  while (queue.length) {
    if (aborted()) break;
    const part = queue.shift();
    done++;
    const partTitle = mode === "list" && total > 1 ? `${title || "Список ссылок"} (${done}/${total})` : title;
    onStep && onStep({ sent, total: good.length, waiting: 0 });
    const body = sameBody.has(part) ? structuredClone(sameBody.get(part)) : payload(mode, part, partTitle, desc);
    // сознательная повторная отправка уже отправленных — новый пост (бот иначе ответит «уже есть»);
    // повтор после сбоя (ссылки ещё не отмечены) — тот же ключ, и бот не создаст второй пост
    // ключ — без номера части «(2/3)»: при повторе части могут перенумероваться. И не по заголовку
    // (после сбоя окно могли открыть заново с пустым или поправить его), а по самим записям:
    // повтор после сбоя — те же записи, новый сбор тех же ссылок — новые
    const again = part.every((it) => it.sentAt);
    if (body.batchKey && !sameBody.has(part)) body.batchKey = batchKey(body.items.map((x) => x.url), part.map((it) => it.id).join(","));
    // сознательная повторная отправка — суффикс по времени прошлой отправки, а не по текущему:
    // если ответ бота потерялся, следующая попытка даст тот же ключ, и второго поста не будет
    if (body.batchKey && again && !sameBody.has(part)) body.batchKey += `-r${Math.max(...part.map((it) => +it.sentAt || 0)).toString(36)}`;
    if (mode === "list" && !sameBody.has(part)) await rememberPart(body.batchKey, { ids: part.map((it) => it.id), body, sent: sentMark(part), at: Date.now() });
    const r = await post("/api/save-links", body, s, undefined, signal);
    if (r.aborted || aborted()) break;
    const retryAfter = Math.max(5, Number((r.data && r.data.retryAfter) || 0));

    // бот просыпается на Render: повторяем только быстрый сбой — после долгого запроса
    // бот мог уже всё сохранить, и повтор дал бы второй пост
    const sleepy = (r.status === 502 || r.status === 503 || r.status === 0) && !(r.data && r.data.code);
    if (sleepy && r.ms < QUICK && wakeTries < 3) {
      wakeTries++;
      queue.unshift(part);
      done--;
      if (!(await wait(20))) break;
      continue;
    }
    if (r.status === 429) {
      queue.unshift(part);
      done--;
      if (retryAfter > MAX_WAIT) {
        out.error = tooLong(retryAfter);
        out.paused = true;
        break;
      }
      if (!(await wait(retryAfter))) break;
      continue;
    }
    if (r.status !== 200 || !r.data || !r.data.ok) {
      out.error = sleepy && r.ms >= QUICK ? "Бот не ответил вовремя. Проверьте чат бота — часть ссылок могла сохраниться; остальные остались в «Не отправлены»." : botError(r.status, r.data);
      // бот запрос отклонил (секрет, размер, формат) — поста точно нет, повторять слово в слово незачем
      if (mode === "list" && r.status >= 400 && r.status < 500) await rememberPart(body.batchKey, null);
      break;
    }
    wakeTries = 0;
    const batch = new Map();
    const later = [];
    if (mode === "each") {
      const res = r.data.results || [];
      part.forEach((it, j) => {
        const x = res[j] || {};
        if (x.code === "rate") return later.push(it);
        batch.set(it.id, x);
        if (x.status === "saved") out.saved++;
        else if (x.status === "exists") out.exists++;
        else out.failed++;
        sent++;
      });
    } else {
      // бот не смог записать часть списка в архив — не считаем отправленным: ссылки останутся
      // в «Не отправлены», и повтор их досохранит
      if (Number(r.data.unsaved) > 0) {
        out.error = part.every((it) => it.sentAt)
          ? "Бот не смог сохранить часть списка в архив. Попробуйте отправить ещё раз."
          : "Бот не смог сохранить часть списка в архив — ссылки остались в «Не отправлены». Попробуйте отправить ещё раз.";
        break;
      }
      if (r.data.status !== "exists") out.posts += Number(r.data.parts) || 1; // повтор — без нового поста
      if (r.data.status === "exists") out.exists += part.length;
      for (const it of part) batch.set(it.id, { status: r.data.status === "exists" ? "exists" : "saved", category: r.data.category, icon: r.data.icon });
      if (r.data.status !== "exists") out.saved += part.length;
      sent += part.length;
    }
    for (const [id, x] of batch) out.results.set(id, x);
    if (onBatch) await onBatch(batch);
    // память о части — только после отметки «отправлено»: закроют окно между шагами — повтор её пропустит
    if (mode === "list") await rememberPart(body.batchKey, null);
    onStep && onStep({ sent, total: good.length, waiting: 0 });
    if (later.length) {
      queue.unshift(later);
      done--;
      if (retryAfter > MAX_WAIT) {
        out.error = tooLong(retryAfter);
        out.paused = true;
        break;
      }
      if (!(await wait(retryAfter))) break;
    }
  }
  out.stopped = aborted();
  return out;
}
