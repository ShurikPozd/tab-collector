// Плашка прямо на странице — тёмная капсула сверху по центру, как у «Сводки комментариев YouTube».
// showToast выполняется ВНУТРИ страницы (chrome.scripting.executeScript): всё нужное — в самой функции.
// kind: "wait" (крутилка, висит до следующей плашки) | "ok" | "err" | "hide" (убрать).

export function showToast(text, kind) {
  const ID = "tab-collector-toast";
  const old = document.getElementById(ID);
  if (kind === "hide") {
    if (old) old.remove();
    return true;
  }
  const el = (tag, attrs = {}, ...kids) => {
    const svg = ["svg", "path", "circle"].includes(tag);
    const n = svg ? document.createElementNS("http://www.w3.org/2000/svg", tag) : document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    n.append(...kids);
    return n;
  };
  // без innerHTML и <style>: строгие правила страницы (CSP, Trusted Types) их могут запретить
  const paths = {
    wait: [["circle", { cx: 12, cy: 12, r: 8.5, opacity: 0.25 }], ["path", { d: "M12 3.5a8.5 8.5 0 0 1 8.5 8.5" }]],
    ok: [["circle", { cx: 12, cy: 12, r: 9 }], ["path", { d: "M8 12.3l2.7 2.7L16.2 9.5" }]],
    err: [["path", { d: "M12 3.5l9.5 16.5h-19z" }], ["path", { d: "M12 10v4.5" }], ["path", { d: "M12 17.5v.01" }]],
  }[kind];
  const icon = el("svg", { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", class: kind }, ...paths.map(([t, a]) => el(t, a)));

  let host = old;
  let pill = old && old.shadowRoot && old.shadowRoot.querySelector(".t");
  if (!pill) {
    if (old) old.remove();
    host = el("div", { id: ID });
    host.style.cssText =
      "all:initial!important;display:block!important;position:fixed!important;inset:0 0 auto 0!important;width:auto!important;height:0!important;margin:0!important;padding:0!important;border:0!important;background:none!important;overflow:visible!important;pointer-events:none!important;z-index:2147483647!important";
    const root = host.attachShadow({ mode: "open" });
    const css = new CSSStyleSheet();
    css.replaceSync(`
      .t { position: absolute; top: 16px; left: 50%; display: flex; align-items: center; gap: 10px;
        box-sizing: border-box; width: max-content; max-width: min(640px, calc(100vw - 32px)); min-height: 44px;
        padding: 11px 22px 11px 16px; border-radius: 22px; background: rgba(28, 28, 30, .92);
        -webkit-backdrop-filter: blur(20px) saturate(1.6); backdrop-filter: blur(20px) saturate(1.6);
        box-shadow: 0 8px 30px rgba(0, 0, 0, .4), inset 0 0 0 1px rgba(255, 255, 255, .08);
        color: #f1f1f1; font: 500 16px/22px "Segoe UI", Roboto, system-ui, Arial, sans-serif; text-align: left;
        cursor: pointer; pointer-events: auto; opacity: 0; transform: translate(-50%, -8px) scale(.97);
        transition: opacity .18s ease, transform .26s cubic-bezier(.22, 1, .36, 1); }
      .t.show { opacity: 1; transform: translate(-50%, 0) scale(1); }
      .x { min-width: 0; overflow-wrap: anywhere; text-wrap: balance; }
      svg { flex: none; width: 20px; height: 20px; color: #a99bff; }
      svg.ok { color: #5fd68c; }
      svg.err { color: #ff8080; }
      svg.wait { animation: s .9s linear infinite; }
      @keyframes s { to { transform: rotate(360deg); } }
      @media (min-width: 1600px) { .t { zoom: 1.15; } }
      @media (min-width: 2200px) { .t { zoom: 1.35; } }
      @media (prefers-reduced-motion: reduce) { .t { transition: none; } svg.wait { animation-duration: 2.4s; } }
      @media print { .t { display: none; } }`);
    root.adoptedStyleSheets = [css];
    pill = el("div", { class: "t", role: "status", title: "Скрыть" });
    root.append(pill);
    (document.body || document.documentElement).append(host);
    // ушли со страницы — убираем: иначе «Назад» вернёт её вместе с крутилкой, которой уже нечего ждать
    window.addEventListener("pagehide", () => host.remove(), { once: true });
  }
  const close = () => {
    clearTimeout(host.tcTimer);
    pill.classList.remove("show");
    host.tcTimer = setTimeout(() => host.remove(), 300);
  };
  pill.onclick = close;
  // верхний слой: видно и поверх окон страницы, и поверх видео на весь экран
  try {
    host.popover = "manual";
    if (host.matches(":popover-open")) host.hidePopover();
    host.showPopover();
  } catch (e) {
    /* старый браузер — останется по z-index */
  }
  pill.replaceChildren(icon, el("span", { class: "x" }, text));
  void pill.offsetHeight; // чтобы появление было плавным
  pill.classList.add("show");

  // отсчёт — только пока страница на экране и мышь не на плашке; «Отправляю…» ждёт итога (не дольше 3 минут)
  let left = { ok: 3500, err: 6000, wait: 180000 }[kind];
  clearTimeout(host.tcTimer);
  const tick = () => {
    if (!document.hidden && !pill.matches(":hover")) left -= 250;
    if (left <= 0) close();
    else host.tcTimer = setTimeout(tick, 250);
  };
  host.tcTimer = setTimeout(tick, 250);
  return true;
}

/** Адрес для плашки: «kinopoisk.ru/film/9407853» вместо полного; короткие параметры («watch?v=…») остаются. */
export function shortUrl(url) {
  try {
    const u = new URL(url);
    let path = u.pathname;
    try {
      path = decodeURI(path);
    } catch (e) {
      /* как есть */
    }
    const v = u.searchParams.get("v");
    const query = v ? `?v=${v}` : u.search.length <= 30 ? u.search : "";
    return u.hostname.replace(/^www\./, "") + path.replace(/\/+$/, "") + query;
  } catch (e) {
    return String(url || "");
  }
}
