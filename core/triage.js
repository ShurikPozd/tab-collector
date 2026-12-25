// Разбор собранных ссылок по одной — чистая логика, проверяется в node. Окно — app/triage.js.

export const KEEP_DAYS = 30; // «Оставить» — снова предложим через месяц

/**
 * Что ещё разбирать из показанных ссылок: сначала самые старые, без оставленных недавно.
 * keptAt хранится в записи, но в общий список не уходит: на другом компьютере свой разбор.
 */
export function toSort(items, now = Date.now()) {
  return items.filter((it) => !(it.keptAt > now - KEEP_DAYS * 864e5)).sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
}
