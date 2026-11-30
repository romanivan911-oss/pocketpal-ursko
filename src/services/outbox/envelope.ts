/**
 * Конверт факта, уходящего на сервер.
 *
 * Это транспортный, а не доменный формат: имена полей в snake_case, потому что
 * они попадают в JSON и читаются сервером. Внутри приложения те же данные
 * ходят в camelCase — граница ровно здесь.
 *
 * Почему конверт нельзя менять после первого релиза: факт неизменяем. Если
 * через месяц выяснится, что событие не несло время устройства или точку,
 * дописать их в уже отправленные записи невозможно — устройства офлайн, а
 * сервер их копию не восстановит. Поэтому поля `occurred_at`, `space_id` и
 * `seq` есть в первой версии, даже когда их значения тривиальны.
 */

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TIME_LEN = 10;
const RANDOM_LEN = 16;
const ULID_LEN = TIME_LEN + RANDOM_LEN;
const MAX_TIME = 281474976710655; // 2^48 - 1

/**
 * Имена событий — по правилу движка ядра (`core/blueprint.py`):
 * верхний регистр, цифры и подчёркивания, от 2 до 64 символов.
 * Проверять здесь, а не на сервере: отклонённый факт на сервере — это
 * потерянный факт на устройстве.
 */
export const EVENT_NAME_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;

/** Версия конверта. Растёт только при добавлении полей, не при изменении. */
export const ENVELOPE_SCHEMA_VERSION = 1;

export interface OutboxEnvelope {
  readonly event_id: string;
  readonly name: string;
  readonly tenant_id: string;
  readonly space_id: string;
  readonly device_id: string;
  readonly actor_id: string;
  readonly seq: number;
  readonly occurred_at: number;
  readonly recorded_at: number;
  readonly schema_version: number;
  readonly app_version: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// ULID
// ---------------------------------------------------------------------------

function timeDigits(time: number): number[] {
  if (!Number.isInteger(time) || time < 0 || time > MAX_TIME) {
    throw new RangeError(`время вне 48 бит: ${time}`);
  }
  const digits = new Array<number>(TIME_LEN);
  let value = time;
  for (let i = TIME_LEN - 1; i >= 0; i -= 1) {
    digits[i] = value % 32;
    value = Math.floor(value / 32);
  }
  return digits;
}

function randomDigits(random: () => number): number[] {
  const digits = new Array<number>(RANDOM_LEN);
  for (let i = 0; i < RANDOM_LEN; i += 1) {
    const value = random();
    digits[i] = Math.min(31, Math.max(0, Math.floor(value * 32)));
  }
  return digits;
}

function encode(digits: readonly number[]): string {
  let result = '';
  for (const digit of digits) {
    result += CROCKFORD[digit];
  }
  return result;
}

/**
 * Приращение младших разрядов с переносом. Возвращает false, если счётчик
 * исчерпан: тогда миллисекунды кончились, а уникальность ещё нужна.
 */
function incrementDigits(digits: number[]): boolean {
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    if (digits[i] < 31) {
      digits[i] += 1;
      return true;
    }
    digits[i] = 0;
  }
  return false;
}

export interface UlidFactory {
  next(): string;
}

/**
 * Монотонная фабрика ULID.
 *
 * Монотонность нужна не для красоты: два факта одного устройства могут
 * родиться в одну миллисекунду, и без неё их порядок определялся бы случайной
 * частью. Сервер сортирует по `event_id` при равном `seq`, поэтому фабрика
 * при совпадении времени увеличивает случайную часть, а при её исчерпании
 * сдвигает время на миллисекунду вперёд. Строковое сравнение ULID при этом
 * остаётся равносильным порядку создания.
 */
export function createUlidFactory(
  clock: () => number = Date.now,
  random: () => number = Math.random,
): UlidFactory {
  let lastTime = -1;
  let lastRandom: number[] = [];

  return {
    next(): string {
      let time = Math.floor(clock());
      if (time <= lastTime) {
        time = lastTime;
        if (!incrementDigits(lastRandom)) {
          time = lastTime + 1;
          lastRandom = randomDigits(random);
        }
      } else {
        lastRandom = randomDigits(random);
      }
      lastTime = time;
      return encode(timeDigits(time)) + encode(lastRandom);
    },
  };
}

export function isUlid(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== ULID_LEN) {
    return false;
  }
  for (const char of value) {
    if (CROCKFORD.indexOf(char) === -1) {
      return false;
    }
  }
  return true;
}

/** Время, закодированное в ULID. Нужно для отладки и сверки часов. */
export function decodeUlidTime(value: string): number {
  if (!isUlid(value)) {
    throw new RangeError(`не ULID: ${JSON.stringify(value)}`);
  }
  let time = 0;
  for (const char of value.slice(0, TIME_LEN)) {
    time = time * 32 + CROCKFORD.indexOf(char);
  }
  return time;
}

// ---------------------------------------------------------------------------
// Конверт
// ---------------------------------------------------------------------------

export type EnvelopeErrorCode =
  | 'NOT_AN_OBJECT'
  | 'BAD_EVENT_ID'
  | 'BAD_NAME'
  | 'BAD_TENANT'
  | 'BAD_SPACE'
  | 'BAD_DEVICE'
  | 'BAD_SEQ'
  | 'BAD_TIME'
  | 'BAD_PAYLOAD'
  | 'BAD_SCHEMA_VERSION';

export class EnvelopeError extends Error {
  constructor(
    readonly code: EnvelopeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'EnvelopeError';
  }
}

export function assertEventName(name: unknown): string {
  if (typeof name !== 'string' || !EVENT_NAME_PATTERN.test(name)) {
    throw new EnvelopeError(
      'BAD_NAME',
      `имя события должно соответствовать ${EVENT_NAME_PATTERN.source}, получено ${JSON.stringify(name)}`,
    );
  }
  return name;
}

export interface EnqueueInput {
  readonly name: string;
  readonly payload?: Readonly<Record<string, unknown>>;
  /**
   * Время события на устройстве, мс. По умолчанию — момент постановки в
   * очередь, но для отложенных фактов (смена закончилась вчера, телефон
   * был разряжен) передаётся явно. Сервер не может это восстановить.
   */
  readonly occurredAt?: number;
}

export interface OutboxWriterOptions {
  readonly tenantId: string;
  /** '' — единственная точка, весь тенант. См. `space-model`. */
  readonly spaceId?: string;
  readonly deviceId: string;
  readonly actorId: string;
  readonly appVersion: string;
  readonly clock?: () => number;
  readonly ulid?: () => string;
}

/**
 * Постановщик фактов в очередь.
 *
 * `seq` — монотонный номер на устройство, начинается с 1. Он не заменяет
 * `event_id`: ULID отвечает на вопрос «когда и что», seq — «не потерялось ли
 * что-нибудь в этом промежутке». На сервере дырка в seq означает пропуск,
 * который надо запросить повторно; ULID такого сигнала не даёт.
 */
export class OutboxWriter {
  private seq = 0;
  private readonly clock: () => number;
  private readonly nextId: () => string;
  private readonly tenantId: string;
  private readonly spaceId: string;
  private readonly deviceId: string;
  private readonly actorId: string;
  private readonly appVersion: string;

  constructor(options: OutboxWriterOptions) {
    if (!options.tenantId) {
      throw new EnvelopeError('BAD_TENANT', 'tenantId обязателен');
    }
    if (!options.deviceId) {
      throw new EnvelopeError('BAD_DEVICE', 'deviceId обязателен');
    }
    this.tenantId = options.tenantId;
    this.spaceId = options.spaceId ?? '';
    this.deviceId = options.deviceId;
    this.actorId = options.actorId;
    this.appVersion = options.appVersion;
    this.clock = options.clock ?? Date.now;
    this.nextId = options.ulid ?? createUlidFactory(this.clock).next;
  }

  /** Номер последнего поставленного факта. Пригодится при восстановлении. */
  get lastSeq(): number {
    return this.seq;
  }

  enqueue(input: EnqueueInput): OutboxEnvelope {
    const name = assertEventName(input.name);
    const recordedAt = this.clock();
    const occurredAt = input.occurredAt ?? recordedAt;
    if (!Number.isInteger(occurredAt) || occurredAt <= 0) {
      throw new EnvelopeError('BAD_TIME', `occurred_at должен быть целым числом мс, получено ${occurredAt}`);
    }
    this.seq += 1;
    return {
      event_id: this.nextId(),
      name,
      tenant_id: this.tenantId,
      space_id: this.spaceId,
      device_id: this.deviceId,
      actor_id: this.actorId,
      seq: this.seq,
      occurred_at: occurredAt,
      recorded_at: recordedAt,
      schema_version: ENVELOPE_SCHEMA_VERSION,
      app_version: this.appVersion,
      payload: {...(input.payload ?? {})},
    };
  }

  /**
   * Восстановление счётчика после перезапуска: читаем последний seq из
   * очереди и продолжаем с него. Без этого повторный запуск начал бы с 1, и
   * сервер увидел бы дубли.
   */
  resumeFrom(seq: number): void {
    if (!Number.isInteger(seq) || seq < 0) {
      throw new EnvelopeError('BAD_SEQ', `seq должен быть неотрицательным целым, получено ${seq}`);
    }
    this.seq = seq;
  }
}

/**
 * Проверка перед отправкой. Нужна ровно затем, чтобы факт с пустым тенантом
 * или кривым именем не улетел: на сервере он превратится в отказ, а на
 * устройстве — в запись, которую больше нечем исправить.
 */
export function validateEnvelope(value: unknown): OutboxEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new EnvelopeError('NOT_AN_OBJECT', 'конверт должен быть объектом');
  }
  const envelope = value as Record<string, unknown>;
  if (!isUlid(envelope.event_id)) {
    throw new EnvelopeError('BAD_EVENT_ID', `event_id должен быть ULID, получено ${JSON.stringify(envelope.event_id)}`);
  }
  assertEventName(envelope.name);
  if (typeof envelope.tenant_id !== 'string' || envelope.tenant_id === '') {
    throw new EnvelopeError('BAD_TENANT', 'tenant_id обязателен');
  }
  if (typeof envelope.space_id !== 'string') {
    throw new EnvelopeError('BAD_SPACE', 'space_id обязателен, для единственной точки — пустая строка');
  }
  if (typeof envelope.device_id !== 'string' || envelope.device_id === '') {
    throw new EnvelopeError('BAD_DEVICE', 'device_id обязателен');
  }
  if (!Number.isInteger(envelope.seq) || (envelope.seq as number) < 1) {
    throw new EnvelopeError('BAD_SEQ', 'seq начинается с 1');
  }
  for (const key of ['occurred_at', 'recorded_at'] as const) {
    const time = envelope[key];
    if (!Number.isInteger(time) || (time as number) <= 0) {
      throw new EnvelopeError('BAD_TIME', `${key} должен быть целым числом мс`);
    }
  }
  if (envelope.schema_version !== ENVELOPE_SCHEMA_VERSION) {
    throw new EnvelopeError(
      'BAD_SCHEMA_VERSION',
      `ожидалась версия конверта ${ENVELOPE_SCHEMA_VERSION}, получено ${JSON.stringify(envelope.schema_version)}`,
    );
  }
  if (typeof envelope.payload !== 'object' || envelope.payload === null || Array.isArray(envelope.payload)) {
    throw new EnvelopeError('BAD_PAYLOAD', 'payload должен быть объектом');
  }
  return envelope as unknown as OutboxEnvelope;
}

/**
 * Расхождение часов устройства и сервера, мс. Знак: положительное — часы
 * устройства убежали вперёд.
 *
 * Само расхождение не исправляется: подкрутить `occurred_at` значит соврать о
 * том, когда факт произошёл. Показывать предупреждение — да, править — нет.
 */
export function clockSkewMs(envelope: OutboxEnvelope, serverNow: number): number {
  return envelope.occurred_at - serverNow;
}

export const CLOCK_SKEW_WARNING_MS = 5 * 60 * 1000;

export function isClockSkewSuspicious(envelope: OutboxEnvelope, serverNow: number): boolean {
  return Math.abs(clockSkewMs(envelope, serverNow)) > CLOCK_SKEW_WARNING_MS;
}
