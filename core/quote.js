// Выделенный на странице текст → сообщение в Telegram со ссылкой на эту страницу (POST /api/save-text).
// Длинный текст бот сам делит на несколько сообщений или шлёт файлом — здесь он уходит целиком.
import { wellFormed, clip } from "./format.js";

export const QUOTE_MAX = 200000; // больше бот не берёт

/**
 * Выполняется ВНУТРИ страницы (chrome.scripting.executeScript): выделенный текст с абзацами.
 * В самом меню Chrome отдаёт его одной строкой, без переносов.
 */
export function readSelection() {
  const s = window.getSelection();
  return s ? s.toString() : "";
}

const squeeze = (s) => String(s || "").replace(/\s+/g, "");

/** Текст со страницы, если это то же выделение, что видел Chrome; иначе — как отдал Chrome. */
export function pickText(fromPage, fromMenu) {
  const page = String(fromPage || "").trim();
  const menu = String(fromMenu || "").trim();
  if (!page || !menu) return page || menu;
  // пока ждали страницу, выделение могли сменить: сверяем начало (Chrome длинный текст обрезает)
  const n = 60;
  return squeeze(page).slice(0, n) === squeeze(menu).slice(0, n) ? page : menu;
}

const enc = (s) => encodeURIComponent(s).replace(/[-!'()*~_.]/g, (c) => (c === "-" ? "%2D" : c === "(" ? "%28" : c === ")" ? "%29" : c));

/**
 * Ссылка, которая откроет страницу сразу на этом месте и подсветит его (#:~:text=начало,конец).
 * Не нашлось такого текста — страница просто откроется сверху.
 */
export function textAnchor(url, text) {
  // на YouTube комментарии подгружаются позже — искать там нечего
  if (!/^https?:/i.test(url) || /^https?:\/\/([\w-]+\.)*(youtube\.com|youtu\.be)\//i.test(url)) return "";
  const lines = wellFormed(text)
    .split(/\n+/)
    .map((l) => l.trim().split(/\s+/).filter(Boolean))
    .filter((l) => l.length);
  if (!lines.length) return "";
  let from;
  let to = "";
  if (lines.length === 1 && lines[0].length <= 12) from = lines[0].join(" ");
  else {
    // крайние слова часто выделены не целиком, а ищутся только целые — отступаем на слово
    const a = lines[0].length > 5 ? lines[0].slice(1, 6) : lines[0].slice(0, 5);
    const z = lines[lines.length - 1];
    const b = z.length > 5 ? z.slice(-6, -1) : z.slice(-5);
    from = a.join(" ");
    to = b.join(" ");
  }
  if (from.length > 200 || to.length > 200) return "";
  const [base, hash = ""] = url.split("#");
  const out = `${base}#${hash.split(":~:")[0]}:~:text=${enc(from)}${to ? `,${enc(to)}` : ""}`;
  return out.length <= 3000 ? out : "";
}

/** Бот берёт адреса до 2048 знаков: у длинного убираем якорь, потом параметры. */
function fitUrl(url) {
  if (url.length <= 2048) return url;
  const page = url.split("#")[0];
  return page.length <= 2048 ? page : page.split("?")[0].slice(0, 2048);
}

/** Тело запроса. item — запись страницы (store.makeItem): из неё название и сайт. */
export function quoteBody(item, text) {
  const url = fitUrl(item.url);
  return {
    text: wellFormed(text),
    url,
    title: clip(item.title === item.url ? "" : item.title, 200),
    site: clip(item.site, 100),
    anchor: textAnchor(url, text),
  };
}

/** Ответ бота → слова для плашки. */
export function quoteDone(data) {
  const where = data.category ? `в папке «${data.category}»` : "";
  if (data.status === "exists") return `Этот текст уже есть в архиве бота${where ? ` — ${where}` : ""}`;
  const n = Number(data.parts) || 1;
  const how = data.file ? "файлом" : n > 1 ? `${n} ${n < 5 ? "сообщения" : "сообщений"}` : "";
  const lost = Number(data.unsent) > 0 ? ". Часть сообщений до чата не дошла, но в архиве текст целиком" : "";
  return `Текст в Telegram${where ? ` — ${where}` : ""}${how ? `, ${how}` : ""}${lost}`;
}
