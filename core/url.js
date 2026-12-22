// Распознавание адресов: какой сайт, что за страница (аниме, манга, видео, репозиторий…)
// и чем её дополнительно описать (provider + ключ для API). Без chrome.* и без сети —
// модуль проверяется в node (tests/run.mjs).

export const KINDS = {
  anime: { icon: "🎬", label: "Аниме" },
  manga: { icon: "📖", label: "Манга" },
  ranobe: { icon: "📚", label: "Ранобэ" },
  character: { icon: "👤", label: "Персонаж" },
  person: { icon: "🧑", label: "Человек" },
  video: { icon: "▶️", label: "Видео" },
  short: { icon: "▶️", label: "Shorts" },
  playlist: { icon: "🎞️", label: "Плейлист" },
  channel: { icon: "📺", label: "Канал" },
  repo: { icon: "📦", label: "Репозиторий" },
  issue: { icon: "🐞", label: "Issue" },
  pr: { icon: "🔀", label: "Pull request" },
  user: { icon: "🧑‍💻", label: "Профиль" },
  wiki: { icon: "📘", label: "Википедия" },
  search: { icon: "🔎", label: "Поиск" },
  article: { icon: "📰", label: "Статья" },
  news: { icon: "🗞️", label: "Новость" },
  product: { icon: "🛒", label: "Товар" },
  vacancy: { icon: "💼", label: "Вакансия" },
  book: { icon: "📕", label: "Книга" },
  page: { icon: "🔗", label: "Страница" },
};

export const SITE_NAMES = {
  shikimori: "Shikimori",
  mal: "MyAnimeList",
  anilist: "AniList",
  youtube: "YouTube",
  github: "GitHub",
  wikipedia: "Википедия",
  habr: "Хабр",
  anilibria: "AniLibria",
  mangalib: "MangaLib",
  webtoons: "Webtoons",
  rutube: "Rutube",
  hh: "hh.ru",
  ozon: "Ozon",
};

const SHIKI_HOSTS = new Set(["shikimori.one", "shikimori.me", "shikimori.org", "shikimori.io", "shiki.one"]);
const SHIKI_KIND = { animes: "anime", mangas: "manga", ranobe: "ranobe", characters: "character", people: "person" };
const GH_RESERVED = new Set([
  "settings", "marketplace", "explore", "topics", "trending", "notifications", "issues", "pulls", "login",
  "logout", "join", "features", "pricing", "orgs", "organizations", "sponsors", "about", "search", "new",
  "codespaces", "collections", "events", "apps", "security", "enterprise", "customer-stories", "readme",
  "site", "team", "home", "dashboard", "stars", "watching",
]);
// AniLibria переехала на AniLiberty; старые адреса (anilibria.top, .wtf, .tv) работают и перенаправляют
const ALIB_HOST = /^(anilibria|aniliberty)\.(top|wtf|tv)$/;
const ALIB_RESERVED = new Set(["latest", "random", "release", "catalog", "franchises", "schedule"]);
const MANGALIB_HOSTS = new Set(["mangalib.org", "mangalib.me"]);
// метки отслеживания — не часть адреса (дубли с ними склеиваются)
// si/feature/pp — метки только YouTube (там ссылка склеивается по id видео), на других сайтах не трогаем
const TRACKING = /^(utm_[a-z_]+|fbclid|gclid|yclid|ysclid|_openstat|ref_src|igshid|mc_[a-z_]+)$/i;

/** Хост без www. и m. — им группируются вкладки. */
export function siteOf(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return u.protocol.replace(":", "");
    return u.hostname.replace(/^(www|m)\./, "");
  } catch (e) {
    return "";
  }
}

/** Можно ли собирать вкладку (обычные страницы; не служебные и не само расширение). */
export function collectable(url) {
  return /^(https?|file|ftp):/i.test(url || "");
}

// банки, госуслуги, почта, мессенджеры и входы — снимки таких страниц не делаем
const PRIVATE =
  /(^|\.)([\w-]*bank[\w-]*|sber|tinkoff|vtb|raiffeisen|paypal|qiwi|yoomoney|finance\.ozon|gosuslugi|nalog|accounts\.google|login|auth|passport|id\.yandex|web\.telegram|web\.whatsapp|web\.max|teams\.microsoft|teams\.live|vk\.me|discord|slack|messenger)\b|^(mail|e\.mail|outlook|webmail)\./i;
export function isPrivate(url) {
  try {
    const u = new URL(url);
    return PRIVATE.test(u.hostname) || (/(^|\.)vk\.(com|ru)$/.test(u.hostname) && /^\/(im|mail)\b/.test(u.pathname)); // переписка ВК
  } catch (e) {
    return true;
  }
}

/**
 * Ключ для склейки дублей — осторожно, чтобы разные страницы не слились (сбор закрывает
 * вкладки-дубли!): убираются только метки отслеживания, www/m., хвостовой «/» и простой
 * якорь-закладка (#comments). Регистр пути и параметров сохраняется (bit.ly/AbC ≠ bit.ly/abc);
 * якорь-маршрут (#inbox/AAA в почте, #@user в Telegram, #/page, #!, числа) — часть адреса.
 * У известных сайтов — по id (shikimori.one/animes/52991-frieren и /animes/52991 — одно).
 */
// служебные параметры, которые не меняют страницу (GitHub дописывает сам, Википедия — в «Поделиться»)
const HARMLESS = /^(notification_referrer_id|email_source|email_token|wprov|useskin|oldformat)$/i;
const harmlessQuery = (u) => [...u.searchParams.entries()].every(([k, v]) => TRACKING.test(k) || HARMLESS.test(k) || (k === "tab" && /-ov-file$/.test(v)));

const ANCHOR = /^#(|top|comments?|respond|reply[\w-]*|comment-\d+|content|main|section[\w-]*|toc[\w-]*|cite[\w-]*|h-[\w-]*|:~:text=.*)$/i;
function decodeHash(h) {
  try {
    return decodeURIComponent(h);
  } catch (e) {
    return h;
  }
}

export function normalizeUrl(url) {
  const r = recognize(url);
  if (r.key) return r.key;
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return url;
    const params = [...u.searchParams.entries()].filter(([k]) => !TRACKING.test(k));
    params.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const q = params.length ? "?" + new URLSearchParams(params).toString() : "";
    const path = u.pathname.replace(/\/+$/, "") || "";
    // убираем только явные закладки на странице; #inbox и #sent в почте — разные адреса
    const hash = u.hash && !ANCHOR.test(decodeHash(u.hash)) ? u.hash : "";
    return `${u.hostname.replace(/^(www|m)\./, "")}${u.port ? ":" + u.port : ""}${path}${q}${hash}`;
  } catch (e) {
    return url;
  }
}

function kindInfo(kind) {
  const k = KINDS[kind] || KINDS.page;
  return { kind, icon: k.icon, kindLabel: k.label };
}

/**
 * Что за страница. Возвращает:
 * { site, provider|null, kind, icon, kindLabel, key|null, ref|null }
 * provider — у кого спрашивать подробности (shikimori/mal/anilist/youtube/github/wikipedia/habr),
 * ref — данные для запроса (id, тип, origin…), key — постоянный ключ для склейки дублей.
 */
export function recognize(url) {
  const base = { site: siteOf(url), provider: null, key: null, ref: null, ...kindInfo("page") };
  let u;
  try {
    u = new URL(url);
  } catch (e) {
    return base;
  }
  const host = u.hostname.replace(/^(www|m)\./, "").toLowerCase();
  const path = u.pathname;
  let m;

  if (SHIKI_HOSTS.has(host)) {
    // только сама страница тайтла: /animes/52991-frieren; /reviews, /video и т.п. — отдельные страницы
    m = path.match(/^\/(animes|mangas|ranobe|characters|people)\/[a-z]*(\d+)[^/]*\/?$/);
    if (m) {
      const kind = SHIKI_KIND[m[1]];
      return {
        ...base,
        ...kindInfo(kind),
        provider: "shikimori",
        ref: { section: m[1], id: m[2], origin: u.origin },
        key: `shikimori:${m[1]}:${m[2]}`,
      };
    }
    return { ...base, provider: null };
  }

  if (host === "myanimelist.net") {
    m = path.match(/^\/(anime|manga|character|people)\/(\d+)(\/[^/]*)?\/?$/);
    if (m) {
      const kind = { anime: "anime", manga: "manga", character: "character", people: "person" }[m[1]];
      return { ...base, ...kindInfo(kind), provider: "mal", ref: { section: m[1], id: m[2] }, key: `mal:${m[1]}:${m[2]}` };
    }
  }

  if (host === "anilist.co") {
    m = path.match(/^\/(anime|manga|character|staff)\/(\d+)(\/[^/]*)?\/?$/);
    if (m) {
      const kind = { anime: "anime", manga: "manga", character: "character", staff: "person" }[m[1]];
      return {
        ...base,
        ...kindInfo(kind),
        provider: "anilist",
        ref: { section: m[1], id: m[2] },
        key: `anilist:${m[1]}:${m[2]}`,
      };
    }
  }

  if (host === "youtube.com" || host === "music.youtube.com" || host === "youtu.be") {
    let id = null;
    let kind = "video";
    if (host === "youtu.be") id = path.slice(1).split("/")[0];
    else if (path === "/watch") id = u.searchParams.get("v");
    else if ((m = path.match(/^\/(shorts|live|embed)\/([\w-]{11})/))) {
      id = m[2];
      if (m[1] === "shorts") kind = "short";
    }
    if (id && /^[\w-]{11}$/.test(id)) {
      return { ...base, site: "youtube.com", ...kindInfo(kind), provider: "youtube", ref: { id }, key: `youtube:${id}` };
    }
    if (path === "/playlist" && u.searchParams.get("list")) {
      const list = u.searchParams.get("list");
      return { ...base, site: "youtube.com", ...kindInfo("playlist"), provider: "page", key: `youtube:list:${list}` };
    }
    // только главная канала: /@name/videos и /@name/community — разные страницы
    if ((m = path.match(/^\/(@[^/]+|channel\/[\w-]+|c\/[^/]+|user\/[^/]+)(?:\/featured)?\/?$/))) {
      // @имя — без учёта регистра, /channel/UC… — с учётом
      const ch = m[1].startsWith("@") ? m[1].toLowerCase() : m[1];
      return { ...base, site: "youtube.com", ...kindInfo("channel"), provider: "page", key: `youtube:${ch}` };
    }
    return base;
  }

  if (host === "github.com") {
    const parts = path.split("/").filter(Boolean);
    // ?tab=stars, ?tab=repositories и т.п. — разные страницы профиля
    const plain = harmlessQuery(u); // ?tab=readme-ov-file — та же страница репозитория, ?tab=stars — другая
    if (parts.length >= 1 && parts.length <= 4 && plain && !GH_RESERVED.has(parts[0].toLowerCase())) {
      const [owner, repo, section, num] = parts;
      if (repo && (section === "issues" || section === "pull") && /^\d+$/.test(num || "") && parts.length === 4) {
        const kind = section === "pull" ? "pr" : "issue";
        return {
          ...base,
          ...kindInfo(kind),
          provider: "github",
          ref: { owner, repo, num, section },
          key: `github:${owner}/${repo}#${num}`.toLowerCase(),
        };
      }
      if (repo && !section) {
        return {
          ...base,
          ...kindInfo("repo"),
          provider: "github",
          ref: { owner, repo: repo.replace(/\.git$/, "") },
          key: `github:${owner}/${repo.replace(/\.git$/, "")}`.toLowerCase(),
        };
      }
      if (!repo) {
        return { ...base, ...kindInfo("user"), provider: "github", ref: { owner }, key: `github:${owner}`.toLowerCase() };
      }
    }
    return { ...base, provider: "page" };
  }

  // правка, история, старая версия статьи (?action=edit, ?oldid=…) — не сама статья
  if ((m = host.match(/^([a-z-]+)(?:\.m)?\.wikipedia\.org$/)) && path.startsWith("/wiki/") && harmlessQuery(u)) {
    let title = path.slice(6);
    try {
      title = decodeURIComponent(title);
    } catch (e) {
      /* «100%_cotton» — неэкранированный %, берём как есть */
    }
    const service = /^(special|служебная|category|категория|file|файл|talk|обсуждение|help|справка|portal|портал|wikipedia|википедия|template|шаблон|user|участник)(_talk)?:/i;
    if (title && !service.test(title)) {
      return {
        ...base,
        ...kindInfo("wiki"),
        provider: "wikipedia",
        ref: { lang: m[1], title },
        key: `wikipedia:${m[1]}:${title.replace(/ /g, "_")}`, // заголовки чувствительны к регистру
      };
    }
  }

  if (host === "habr.com") {
    m = path.match(/\/(articles|post|news|companies\/[^/]+\/articles|companies\/[^/]+\/news)\/(\d+)\/?$/);
    if (m) {
      const kind = /news/.test(m[1]) ? "news" : "article";
      return { ...base, ...kindInfo(kind), provider: "habr", key: `habr:${m[2]}` };
    }
  }

  if (ALIB_HOST.test(host)) {
    // тайтл: /anime/releases/<код> (старый вид — /anime/releases/release/<код>, на anilibria.tv — /release/<код>.html)
    m = path.match(/^\/anime\/releases\/(?:release\/)?([a-z0-9][\w-]*)\/?$/i) || path.match(/^\/release\/([a-z0-9][\w-]*)\.html$/i);
    if (m && !ALIB_RESERVED.has(m[1].toLowerCase()) && harmlessQuery(u)) {
      const alias = m[1].toLowerCase();
      return { ...base, ...kindInfo("anime"), provider: "anilibria", ref: { alias, api: alibApi(host, u) }, key: `anilibria:${alias}` };
    }
    // серия: /anime/video/episode/<uuid>
    m = path.match(/^\/anime\/video\/episode\/([0-9a-f-]{36})\/?$/i);
    if (m) {
      const episode = m[1].toLowerCase();
      return { ...base, ...kindInfo("anime"), kindLabel: "Серия аниме", provider: "anilibria", ref: { episode, api: alibApi(host, u) }, key: `anilibria:ep:${episode}` };
    }
    return { ...base, provider: "page" };
  }

  if (MANGALIB_HOSTS.has(host)) {
    // тайтл: /ru/manga/<id>--<slug>; главы (/read/…), ?section=chapters и прочее — отдельные страницы
    m = path.match(/^\/(?:[a-z]{2}\/)?manga\/((\d+)--[^/]+)\/?$/);
    const section = u.searchParams.get("section");
    const plain = [...u.searchParams.keys()].every((k) => TRACKING.test(k) || k === "section") && (!section || section === "info");
    if (m && plain) {
      return { ...base, ...kindInfo("manga"), provider: "mangalib", ref: { slug: m[1] }, key: `mangalib:${m[2]}` };
    }
    return { ...base, provider: "page" };
  }

  if (host === "webtoons.com") {
    // /en/fantasy/tower-of-god/list?title_no=95 — тайтл; …/<эпизод>/viewer?title_no=95&episode_no=1 — эпизод
    const no = u.searchParams.get("title_no");
    const ep = u.searchParams.get("episode_no");
    const extra = [...u.searchParams.keys()].filter((k) => !TRACKING.test(k) && k !== "title_no" && k !== "episode_no");
    m = path.match(/^\/([a-z]{2}(?:-[a-z]+)?)\/([\w-]+)\/([\w-]+)\/(?:list|([\w-]+)\/viewer)\/?$/i);
    if (m && /^\d+$/.test(no || "") && !extra.length) {
      const [, lang, genre, slug, epSlug] = m;
      const canvas = genre.toLowerCase() === "canvas" || genre.toLowerCase() === "challenge";
      const ns = `webtoons:${canvas ? "canvas" : "original"}:${no}`;
      if (!epSlug && !ep) {
        return { ...base, ...kindInfo("manga"), kindLabel: "Вебтун", provider: "webtoons", ref: { lang, genre, slug, no }, key: ns };
      }
      if (epSlug && /^\d+$/.test(ep || "")) {
        return { ...base, ...kindInfo("manga"), kindLabel: "Вебтун · эпизод", provider: "webtoons", ref: { lang, genre, slug, no, ep }, key: `${ns}:${ep}` };
      }
    }
    return { ...base, provider: "page" };
  }

  if (host === "rutube.ru") {
    // /video/<id>/, /shorts/<id>/, /play/embed/<id>; закрытые видео (/video/private/…) — по ссылке с ключом, не трогаем
    m = path.match(/^\/(video|shorts|play\/embed|live\/video)\/([0-9a-f]{32})\/?$/i);
    if (m) {
      const id = m[2].toLowerCase();
      return { ...base, ...kindInfo(m[1] === "shorts" ? "short" : "video"), provider: "rutube", ref: { id }, key: `rutube:${id}` };
    }
    if ((m = path.match(/^\/(channel\/\d+|u\/[\w-]+)\/?$/))) {
      return { ...base, ...kindInfo("channel"), provider: "page", key: `rutube:${m[1].toLowerCase()}` };
    }
    return { ...base, provider: "page" };
  }

  if (host === "hh.ru" || host.endsWith(".hh.ru")) {
    // вакансия — по номеру; параметры поиска (?query=…&hhtmFrom=…) страницу не меняют
    m = path.match(/^\/vacancy\/(\d+)\/?$/);
    if (m) return { ...base, ...kindInfo("vacancy"), provider: "hh", ref: { id: m[1] }, key: `hh:vacancy:${m[1]}` };
    return { ...base, provider: "page" };
  }

  if (host === "ozon.ru") {
    // /product/<название>-<номер>/ (параметры — выбранный вариант, отзывы, реклама — не важны: товар тот же)
    m = path.match(/^\/product\/(?:[^/]*-)?(\d{3,})\/?$/) || path.match(/^\/context\/detail\/id\/(\d+)\/?$/);
    if (m) return { ...base, ...kindInfo("product"), provider: "ozon", ref: { id: m[1] }, key: `ozon:${m[1]}` };
    return { ...base, provider: "page" };
  }

  const sq = searchOf(url);
  if (sq) {
    // разные запросы — разные ссылки; один и тот же запрос — одна
    // «cats», «Картинки: cats» и «cats, стр. 2» — разные вкладки: значимые параметры — в ключе
    const extra = SEARCH_PARAMS.filter((p) => u.searchParams.get(p)).map((p) => `${p}=${u.searchParams.get(p)}`).join("&");
    return { ...base, ...kindInfo("search"), provider: null, ref: sq, key: `search:${host}:${sq.q.toLowerCase().replace(/\s+/g, " ")}${extra ? "|" + extra : ""}` };
  }

  if (/^https?:$/.test(u.protocol)) return { ...base, provider: "page" };
  return base;
}

// API AniLiberty: у anilibria.top и aniliberty.top — своё, остальные зеркала — через aniliberty.top
function alibApi(host, u) {
  return host.endsWith(".top") ? u.origin : "https://aniliberty.top";
}

/** Тип по og:type страницы — для сайтов без отдельного распознавания. */
export function kindFromOgType(ogType) {
  const t = String(ogType || "").toLowerCase();
  if (/^video/.test(t)) return "video";
  if (/article|blog/.test(t)) return "article";
  if (/product/.test(t)) return "product";
  if (/book/.test(t)) return "book";
  if (/profile/.test(t)) return "user";
  return "page";
}

export function kindMeta(kind) {
  return kindInfo(KINDS[kind] ? kind : "page");
}

/** Подпись сайта: «Shikimori», «Хабр» или хост. */
export function siteLabel(item) {
  if (item.site === "file") return "Файлы на компьютере";
  // известный сайт — его имя (как у группы и в меню), даже у страниц без распознавания (форум Shikimori)
  return (item.provider && SITE_NAMES[item.provider]) || SITE_NAMES[providerForSite(item.site)] || item.siteName || item.site || "";
}

/** Известный сайт по хосту (shikimori.io → shikimori, ru.wikipedia.org → wikipedia) или null. */
export function providerForSite(site) {
  const h = String(site || "").toLowerCase();
  if (SHIKI_HOSTS.has(h)) return "shikimori";
  if (h === "myanimelist.net") return "mal";
  if (h === "anilist.co") return "anilist";
  if (h === "youtube.com" || h === "music.youtube.com" || h === "youtu.be") return "youtube";
  if (h === "github.com") return "github";
  if (/^[a-z-]+(\.m)?\.wikipedia\.org$/.test(h)) return "wikipedia";
  if (h === "habr.com") return "habr";
  if (ALIB_HOST.test(h)) return "anilibria";
  if (MANGALIB_HOSTS.has(h)) return "mangalib";
  if (h === "webtoons.com") return "webtoons";
  if (h === "rutube.ru") return "rutube";
  if (h === "hh.ru" || h.endsWith(".hh.ru")) return "hh";
  if (h === "ozon.ru") return "ozon";
  return null;
}

/** Подпись сайта для меню и групп: «Shikimori», «YouTube» — или сам адрес. */
export function siteTitle(site) {
  const p = providerForSite(site);
  return p ? SITE_NAMES[p] : hostLabel(site);
}

/** Подпись группы вкладок по хосту. */
export function hostLabel(site) {
  return site === "file" ? "Файлы на компьютере" : site || "без адреса";
}

// поисковые страницы: хост → [путь, параметр запроса, название поисковика]
const SEARCH = [
  [/^google\.[a-z.]+$/, /^\/search$/, "q", "Google"],
  [/^(yandex\.[a-z.]+|ya\.ru)$/, /^\/search\/?$/, "text", "Яндекс"],
  [/^bing\.com$/, /^\/search$/, "q", "Bing"],
  [/^duckduckgo\.com$/, /^\/$/, "q", "DuckDuckGo"],
];

const SEARCH_PARAMS = ["tbm", "udm", "tbs", "start", "p", "ia", "iax", "lr", "type", "first"];

/** Страница поиска: {q, engine} или null. */
export function searchOf(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^(www|m)\./, "");
    for (const [h, p, param, engine] of SEARCH) {
      const q = u.searchParams.get(param);
      if (h.test(host) && p.test(u.pathname) && q && q.trim()) return { q: q.trim(), engine };
    }
  } catch (e) {
    /* не адрес */
  }
  return null;
}
