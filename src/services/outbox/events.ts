/**
 * Реестр имён событий.
 *
 * Имена обязаны совпадать с тем, что принимает движок ядра: у него жёсткий
 * паттерн `^[A-Z][A-Z0-9_]{1,63}$` (`core/blueprint.py`, `core/registry.py`).
 * Наши внутренние `estimate.created` он отвергнет на входе, поэтому перевод
 * «действие → имя» живёт в одном месте и проверяется тестом.
 *
 * Почему таблица, а не строки по экранам: имя события — часть публичного
 * контракта с сервером. Когда оно поменяется, искать его по всему `src/`
 * придётся в тот момент, когда уже есть факты со старым именем, и надо будет
 * держать оба. Одна таблица делает это обозримым.
 */

export const EVENTS = {
  estimateCreated: 'ESTIMATE_CREATED',
  estimateIssued: 'ESTIMATE_ISSUED',
  estimateAccepted: 'ESTIMATE_ACCEPTED',
  estimateCancelled: 'ESTIMATE_CANCELLED',
  estimateExported: 'ESTIMATE_EXPORTED',
  paymentRecorded: 'PAYMENT_RECORDED',
  paymentRefunded: 'PAYMENT_REFUNDED',
  clientCreated: 'CLIENT_CREATED',
  objectCreated: 'OBJECT_CREATED',
  priceItemCreated: 'PRICE_ITEM_CREATED',
  catalogPalInstalled: 'CATALOG_PAL_INSTALLED',
  entitlementActivated: 'ENTITLEMENT_ACTIVATED',
  donationReceived: 'DONATION_RECEIVED',
} as const;

export type AppEventName = (typeof EVENTS)[keyof typeof EVENTS];

export const ALL_EVENTS: readonly AppEventName[] = Object.values(EVENTS);

/**
 * Проверка таблицы. Вызывается тестом, а не при импорте: модуль не должен
 * иметь побочных эффектов, а падение приложения из-за опечатки в константе
 * хуже, чем падение теста.
 *
 * Возвращает список проблем — пустой список означает, что реестр годен.
 */
export function checkEventRegistry(
  names: readonly string[] = ALL_EVENTS,
  pattern: RegExp = /^[A-Z][A-Z0-9_]{1,63}$/,
): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (!pattern.test(name)) {
      problems.push(`имя не соответствует паттерну движка: ${JSON.stringify(name)}`);
    }
    if (seen.has(name)) {
      problems.push(`имя повторяется: ${JSON.stringify(name)}`);
    }
    seen.add(name);
  }
  return problems;
}

/** Обратный переход: имя с сервера → ключ таблицы. `null` — событие чужое. */
export function eventKeyOf(name: string): keyof typeof EVENTS | null {
  const entry = (Object.entries(EVENTS) as [keyof typeof EVENTS, string][]).find(
    ([, value]) => value === name,
  );
  return entry ? entry[0] : null;
}

/** Тип события, которое несёт изменение статуса сметы. */
export function estimateStatusEvent(
  status: 'draft' | 'sent' | 'accepted' | 'done' | 'cancelled',
): AppEventName | null {
  switch (status) {
    case 'sent':
      return EVENTS.estimateIssued;
    case 'accepted':
      return EVENTS.estimateAccepted;
    case 'cancelled':
      return EVENTS.estimateCancelled;
    default:
      return null;
  }
}
