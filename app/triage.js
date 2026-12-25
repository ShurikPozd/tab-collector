// Окно «Разобрать»: собранные ссылки по одной, крупно. Удалить ←, в Telegram ↑, открыть Enter,
// оставить →, вернуть последнее — Ctrl+Z. В Telegram отложенное уходит в конце, одной отправкой.

import { icon } from "./icons.js";
import { esc, closeOutside } from "./ui.js";
import { openSend } from "./send.js";
import { shotUrl } from "./peek.js";
import { sendable } from "../core/bot.js";
import { linksWord, plural } from "../core/format.js";
import { patchItems, removeItems, restoreItems } from "../core/store.js";
import { MARK_ICON, markLabel } from "../core/marks.js";
import { siteLabel } from "../core/url.js";

const $ = (id) => document.getElementById(id);

let ctx = null; // что даёт страница: items(), folders(), reload(), open(it), shot(it), fav(it), when(ts), isOpen(it), closed(undo, n)
let ids = [];
let at = 0;
let past = []; // решения по порядку: { kind, id, removed | was }
let later = new Set(); // отложено для Telegram
let ended = false;
let busy = false;
let html = "";

const dlg = () => $("tri-dlg");
const find = (id) => ctx.items().find((it) => it.id === id);
const count = (kind) => past.filter((p) => p.kind === kind).length;

function media(it) {
  if (it.image) return `<img src="${esc(it.image)}" alt="" referrerpolicy="no-referrer" />`;
  if (ctx.shot(it)) return `<img data-shot-key="${esc(it.nkey)}" alt="" />`;
  return ctx.fav(it);
}

function card(it) {
  const folder = it.folder && ctx.folders().find((f) => f.id === it.folder);
  const foot = [
    `<span>собрана ${esc(ctx.when(it.addedAt))}</span>`,
    folder ? `<span class="c-folder">${icon("folder", 14)}<span>${esc(folder.name)}</span></span>` : "",
    it.sentAt ? `<span class="c-sent">✓ в Telegram</span>` : "",
    ctx.isOpen(it) ? `<span class="c-open">● открыта</span>` : "",
  ].join("");
  return `<div class="tri-media">${media(it)}</div>
    <div class="tri-info">
      <div class="c-kicker"><span class="tag kind">${esc(it.icon)} ${esc(it.kindLabel)}</span>${it.mark ? `<span class="tag mark mark-${esc(it.mark)}">${MARK_ICON[it.mark] || ""} ${esc(markLabel(it.mark, it.kind))}</span>` : ""}<span>${esc(siteLabel(it))}</span></div>
      <h3 class="tri-title" title="${esc(it.title || it.url)}">${esc(it.title || it.url)}</h3>
      ${it.meta ? `<div class="c-meta">${esc(it.meta.replaceAll("★ ", "★\u00a0"))}</div>` : ""}
      ${it.description ? `<div class="tri-desc">${esc(it.description)}</div>` : ""}
      <div class="tri-url" title="${esc(it.url)}">${esc(it.url)}</div>
      <div class="c-foot">${foot}</div>
    </div>`;
}

function render() {
  while (at < ids.length && !find(ids[at])) at++; // убрали в другом окне
  if (at >= ids.length) ended = true;
  for (const id of later) if (!find(id) || find(id).sentAt) later.delete(id); // убрали или уже отправили в другом окне
  const it = ended ? null : find(ids[at]);
  $("tri-count").textContent = it ? `${at + 1} из ${ids.length}` : "";
  $("tri-fill").style.width = `${ids.length ? Math.round((at / ids.length) * 100) : 100}%`;
  const done = [count("del") && `удалено ${count("del")}`, count("keep") && `оставлено ${count("keep")}`, later.size && `для Telegram ${later.size}`].filter(Boolean);
  $("tri-done").textContent = done.join(" · ") || "Сначала самые старые";
  $("tri-undo").hidden = !past.length;
  $("tri-acts").hidden = !it;
  $("tri-end").hidden = !!it;

  if (it) {
    const can = !it.sentAt && sendable(it);
    const b = dlg().querySelector('[data-tri="tg"]');
    b.setAttribute("aria-disabled", String(!can));
    b.title = it.sentAt ? "Эта ссылка уже в Telegram" : can ? "Отложить: отправится в конце разбора, вместе с другими — ↑" : "Такую ссылку в Telegram не отправить";
  } else {
    $("tri-send").hidden = !later.size;
    $("tri-send").querySelector(".label").textContent = `Отправить ${later.size} ${plural(later.size, "ссылку", "ссылки", "ссылок")}`;
    $("tri-back").hidden = at >= ids.length;
    $("tri-close").className = later.size ? "ghost" : "primary";
  }
  const h = it
    ? card(it)
    : `<div class="empty">${icon("check", 40)}<p class="empty-title">${at >= ids.length ? "Всё разобрано" : "Разбор остановлен"}</p>
        <p class="empty-text">${[count("del") && `Удалено: ${linksWord(count("del"))}.`, count("keep") && `Оставлено: ${linksWord(count("keep"))}.`, count("keep") ? "Оставленные снова появятся в разборе через месяц." : "", later.size ? `Для Telegram отложено: ${linksWord(later.size)}. Без отправки они просто останутся в списке.` : ""].filter(Boolean).join(" ")}</p></div>`;
  if (h === html) return;
  html = h;
  const box = $("tri-card");
  box.classList.toggle("end", !it);
  box.innerHTML = h;
  const img = box.querySelector(".tri-media img");
  if (it && img && !img.matches(".favimg")) {
    // картинка не загрузилась — значок сайта
    img.addEventListener("error", () => img.isConnected && (img.parentElement.innerHTML = ctx.fav(it)), { once: true });
    if (img.dataset.shotKey) shotUrl(img.dataset.shotKey).then((u) => (u ? (img.src = u) : img.dispatchEvent(new Event("error"))));
  }
  const next = it && find(ids[at + 1]);
  if (next && next.image) Object.assign(new Image(), { referrerPolicy: "no-referrer", src: next.image }); // следующая — уже загружена
}

const show = () => {
  const was = dlg().querySelector(".dlg-body").contains(document.activeElement) && document.activeElement.checkVisibility();
  if (!was) dlg().querySelector(".dlg-body").focus({ focusVisible: false, preventScroll: true });
};

/** Нажали «×», Esc или мимо: отложенное для Telegram не теряем — сначала спросим. */
function leave() {
  if (busy) return;
  if (later.size && !ended) {
    ended = true;
    render();
    $("tri-send").focus({ focusVisible: false });
  } else dlg().close();
}

async function act(kind) {
  if (busy) return;
  if (kind === "undo" ? !past.length : ended) return;
  const it = kind === "undo" ? null : find(ids[at]);
  if (kind !== "undo" && !it) return render();
  if (kind === "open") return ctx.open(it);
  if (kind === "tg" && (it.sentAt || !sendable(it))) return;
  busy = true;
  try {
    if (kind === "undo") {
      const p = past[past.length - 1];
      if (p.kind === "del") await restoreItems(p.removed);
      else if (p.kind === "keep") await patchItems([p.id], { keptAt: p.was });
      else later.delete(p.id);
      past.pop();
      at = ids.indexOf(p.id);
      ended = false;
    } else {
      if (kind === "del") past.push({ kind, id: it.id, removed: await removeItems([it.id]) });
      else if (kind === "keep") {
        await patchItems([it.id], { keptAt: Date.now() });
        past.push({ kind, id: it.id, was: it.keptAt || null });
      } else {
        later.add(it.id);
        past.push({ kind, id: it.id });
      }
      at++;
    }
    await ctx.reload();
  } finally {
    busy = false;
    render();
    dlg().scrollTop = 0;
    show();
  }
}

function send() {
  openSend(
    [...later].map(find).filter(Boolean),
    async (sent) => {
      for (const id of sent || []) later.delete(id);
      past = past.filter((p) => !(sent || []).includes(p.id)); // отправленное уже не вернуть
      await patchItems(sent || [], { keptAt: Date.now() });
      await ctx.reload();
      render();
      show();
    }
  );
}

let bound = false;
function bind() {
  bound = true;
  const d = dlg();
  d.addEventListener("click", (e) => {
    const b = e.target.closest("[data-tri]");
    if (!b) return;
    // после щелчка мышью фокус — на окне: иначе Enter нажимал бы ту же кнопку, а не «Открыть»
    if (e.detail) d.querySelector(".dlg-body").focus({ focusVisible: false, preventScroll: true });
    const k = b.dataset.tri;
    if (k === "leave") leave();
    else if (k === "close") d.close();
    else if (k === "send") send();
    else if (k === "back") {
      ended = false;
      render();
      show();
    }
    else void act(k);
  });
  closeOutside(d, () => (leave(), false));
  d.addEventListener("cancel", (e) => {
    e.preventDefault();
    leave();
  });
  d.addEventListener("close", () => {
    const gone = past.filter((p) => p.kind === "del").reverse();
    past = [];
    html = "";
    ctx.closed(gone.length, async () => {
      for (const p of gone) await restoreItems(p.removed);
    });
  });
  document.addEventListener(
    "keydown",
    (e) => {
      if (!d.open || [...document.querySelectorAll("dialog[open]")].pop() !== d || $("send-dlg").open || e.altKey || e.shiftKey) return;
      const undo = (e.ctrlKey || e.metaKey) && e.code === "KeyZ";
      if ((e.ctrlKey || e.metaKey) && !undo) return;
      const onBtn = document.activeElement?.matches?.("#tri-dlg button"); // Enter на кнопке — эта кнопка
      const k = undo ? "undo" : { ArrowLeft: "del", ArrowRight: "keep", ArrowUp: "tg", Enter: onBtn ? "" : "open" }[e.key];
      if (!k || (ended && k !== "undo")) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) void act(k); // зажатая клавиша не удаляет всё подряд
    },
    true
  );
}

export function openTriage(list, page) {
  if (!list.length) return;
  if (!bound) bind();
  ctx = page;
  ids = list.map((it) => it.id);
  at = 0;
  past = [];
  later = new Set();
  ended = false;
  html = "";
  render();
  dlg().showModal();
  dlg().scrollTop = 0;
  dlg().querySelector(".dlg-body").focus({ focusVisible: false, preventScroll: true });
}

/** Список изменился (другое окно, другой компьютер, уточнилось описание) — карточку обновить на месте. */
export function refreshTriage() {
  if (ctx && dlg().open && !busy) render();
}
