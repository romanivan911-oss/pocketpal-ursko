/**
 * Очередь фактов: запись, чтение, подтверждения, починка нумерации.
 *
 * Здесь только работа с базой. Правила — что считать фактом, какие у него поля —
 * живут в `services/outbox/envelope` и `services/outbox/events`; этот модуль их
 * не перепроверяет.
 *
 * Три правила, которые нельзя «оптимизировать» позже:
 *
 * 1. `seq` восстанавливается из базы, а не из памяти. Иначе после перезапуска
 *    нумерация начинается с 1 и сервер видит ложную дырку.
 * 2. Повторная вставка того же `event_id` не создаёт вторую строку. WatermelonDB
 *    не умеет UNIQUE, поэтому проверка — запросом, до вставки и внутри той же
 *    транзакции.
 * 3. Ответ `409` на уже известный `event_id` — успех, а не ошибка. Факт доехал
 *    в прошлый раз, и повторять его бессмысленно.
 *
 * Модуль не знает про сеть: транспорт получает готовые конверты и возвращает
 * подтверждение. Это позволяет проверять всю логику в node без моков HTTP.
 */

import {Q, type Database} from '@nozbe/watermelondb';
import type OutboxEvent from '../../database/models/OutboxEvent';
import type {EnqueueInput, OutboxEnvelope, OutboxWriter} from './envelope';

export const OUTBOX_TABLE = 'outbox_events';
/** После стольких неудач факт уходит в `dead`: вечно повторять одну строку — значит держать очередь мёртвой. */
export const MAX_ATTEMPTS = 5;
export const DEFAULT_BATCH_SIZE = 50;
export const DEFAULT_PENDING_LIMIT = 100;
export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * `pending` — ждёт отправки, `sent` — подтверждён сервером,
 * `rejected` — сервер отказал навсегда (неверный факт), `conflict` — расхождение
 * нумерации или содержимого, требует разбора, `dead` — попытки кончились локально.
 */
export type OutboxStatus = 'pending' | 'sent' | 'rejected' | 'conflict' | 'dead';

export interface EnqueueResult {
  readonly eventId: string;
  readonly stored: boolean;
}

/** Входные данные факта. Синоним `EnqueueInput` из конверта — не отдельный тип. */
export type AppendEventInput = EnqueueInput;

export interface PendingBatch {
  readonly envelopes: readonly OutboxEnvelope[];
  /** Строки с нечитаемым payload. Не отправляются, но и не теряются: их разбирают руками. */
  readonly corrupt: readonly string[];
}

export interface Ack {
  readonly accepted: readonly string[];
  readonly rejected?: readonly string[];
  readonly conflict?: readonly string[];
  readonly retry?: readonly string[];
}

export interface OutboxCounts {
  readonly pending: number;
  readonly sent: number;
  readonly dead: number;
  readonly rejected: number;
  readonly conflict: number;
}

const collection = (database: Database) => database.get<OutboxEvent>(OUTBOX_TABLE);

const now = () => Date.now();

/** Последний занятый номер. `0` — очередь пуста. */
export async function lastSeqInTx(database: Database): Promise<number> {
  const rows = await collection(database)
    .query(Q.sortBy('seq', Q.desc), Q.take(1))
    .fetch();
  return rows.length === 0 ? 0 : rows[0].seq;
}

/** Следующий свободный номер. Нумерация начинается с 1. */
export async function nextSeq(database: Database): Promise<number> {
  return (await lastSeqInTx(database)) + 1;
}

export async function findByEventId(
  database: Database,
  eventId: string,
): Promise<OutboxEvent | null> {
  const rows = await collection(database)
    .query(Q.where('event_id', eventId), Q.take(1))
    .fetch();
  return rows.length === 0 ? null : rows[0];
}

export async function counts(database: Database): Promise<OutboxCounts> {
  const [pending, sent, dead, rejected, conflict] = await Promise.all([
    collection(database).query(Q.where('status', 'pending')).fetchCount(),
    collection(database).query(Q.where('status', 'sent')).fetchCount(),
    collection(database).query(Q.where('status', 'dead')).fetchCount(),
    collection(database).query(Q.where('status', 'rejected')).fetchCount(),
    collection(database).query(Q.where('status', 'conflict')).fetchCount(),
  ]);
  return {pending, sent, dead, rejected, conflict};
}

/** Сырые строки очереди — для отладки и ручного разбора. Отправлять нужно `pendingBatch`. */
export async function listPending(
  database: Database,
  limit: number = DEFAULT_PENDING_LIMIT,
): Promise<OutboxEvent[]> {
  return collection(database)
    .query(Q.where('status', 'pending'), Q.sortBy('seq', Q.asc), Q.take(limit))
    .fetch();
}

export async function listAll(database: Database): Promise<OutboxEvent[]> {
  return collection(database).query(Q.sortBy('seq', Q.asc)).fetch();
}

/**
 * Пакет к отправке: только `pending`, в порядке `seq`.
 *
 * Битые строки попадают в `corrupt`, а не роняют пачку: одна испорченная запись
 * не должна задерживать живые факты (в том числе факты о покупках).
 */
export async function pendingBatch(
  database: Database,
  limit: number = DEFAULT_BATCH_SIZE,
): Promise<PendingBatch> {
  const rows = await collection(database)
    .query(Q.where('status', 'pending'), Q.sortBy('seq', Q.asc), Q.take(limit))
    .fetch();

  const envelopes: OutboxEnvelope[] = [];
  const corrupt: string[] = [];
  for (const row of rows) {
    const envelope = row.tryEnvelope();
    if (envelope === null) {
      corrupt.push(row.eventId);
    } else {
      envelopes.push(envelope);
    }
  }
  return {envelopes, corrupt};
}

/** Вставка без своей транзакции: вызывающий уже внутри `database.write`. */
async function insertInTx(database: Database, envelope: OutboxEnvelope): Promise<EnqueueResult> {
  const existing = await findByEventId(database, envelope.event_id);
  if (existing !== null) {
    return {eventId: envelope.event_id, stored: false};
  }
  await collection(database).create(record => {
    record.eventId = envelope.event_id;
    record.name = envelope.name;
    record.seq = envelope.seq;
    record.tenantId = envelope.tenant_id;
    record.spaceId = envelope.space_id;
    record.deviceId = envelope.device_id;
    record.actorId = envelope.actor_id;
    record.appVersion = envelope.app_version;
    record.occurredAt = envelope.occurred_at;
    record.recordedAt = envelope.recorded_at;
    record.schemaVersion = envelope.schema_version;
    record.payload = JSON.stringify(envelope.payload);
    record.status = 'pending';
    record.attempts = 0;
    // created_at — про запись в базу, recorded_at приходит из конверта и неизменяем.
    record.createdAt = new Date(envelope.recorded_at);
  });
  return {eventId: envelope.event_id, stored: true};
}

/**
 * Постановка готового конверта в очередь.
 *
 * Отдельная функция нужна там, где конверт уже собран (повторная отправка,
 * миграция, ручная постановка): `appendEvent` собирает его сам.
 */
export async function enqueue(
  database: Database,
  envelope: OutboxEnvelope,
): Promise<EnqueueResult> {
  return database.write(async () => insertInTx(database, envelope));
}

/**
 * Записать факт внутри уже открытой транзакции.
 *
 * Номер берётся из базы перед каждым фактом: писатель мог пережить перезапуск
 * и помнить не то. `resumeFrom` — дешёвая операция, а неверный `seq` сервер
 * заметит как потерю.
 */
export async function appendEventInTx(
  database: Database,
  writer: OutboxWriter,
  input: EnqueueInput,
): Promise<OutboxEnvelope> {
  writer.resumeFrom(await lastSeqInTx(database));
  const envelope = writer.enqueue(input);
  const result = await insertInTx(database, envelope);
  if (!result.stored) {
    // Тот же event_id уже записан: возвращаем существующий факт, а не второй.
    const existing = await findByEventId(database, envelope.event_id);
    if (existing !== null) {
      return existing.toEnvelope();
    }
  }
  return envelope;
}

export async function appendEvent(
  database: Database,
  writer: OutboxWriter,
  input: EnqueueInput,
): Promise<OutboxEnvelope> {
  return database.write(async () => appendEventInTx(database, writer, input));
}

/** Подтянуть номер писателя из базы. Возвращает `lastSeq` — последний занятый. */
export async function restoreSeq(database: Database, writer: OutboxWriter): Promise<number> {
  writer.resumeFrom(await lastSeqInTx(database));
  return writer.lastSeq;
}

/**
 * То же, что `restoreSeq`, но в порядке аргументов прежней версии и с возвратом
 * следующего номера. Оставлено для существующих вызовов при старте приложения.
 */
export async function resumeWriterFromStore(
  writer: Pick<OutboxWriter, 'resumeFrom'>,
  database: Database,
): Promise<number> {
  const seq = await nextSeq(database);
  writer.resumeFrom(seq - 1);
  return seq;
}

export async function markSent(
  database: Database,
  eventIds: readonly string[],
  sentAt: number = now(),
): Promise<number> {
  if (eventIds.length === 0) {
    return 0;
  }
  const rows = await collection(database)
    .query(Q.where('event_id', Q.oneOf([...eventIds])))
    .fetch();
  if (rows.length === 0) {
    return 0;
  }
  await database.write(async () => {
    await database.batch(
      ...rows.map(row =>
        row.prepareUpdate(record => {
          record.status = 'sent';
          record.sentAt = sentAt;
          record.lastError = null;
        }),
      ),
    );
  });
  return rows.length;
}

/**
 * Неудача отправки.
 *
 * `attempts` растёт на каждой попытке, и после `MAX_ATTEMPTS` факт уходит в
 * `dead`: вечно повторять одну и ту же битую строку — значит держать очередь
 * мёртвой и не отправлять живые факты.
 */
export async function markFailed(
  database: Database,
  eventId: string,
  message: string,
  attemptedAt: number = now(),
): Promise<OutboxStatus | null> {
  const row = await findByEventId(database, eventId);
  if (row === null) {
    return null;
  }
  const attempts = row.attempts + 1;
  const status: OutboxStatus = attempts >= MAX_ATTEMPTS ? 'dead' : 'pending';
  await database.write(async () => {
    await row.update(record => {
      record.attempts = attempts;
      record.lastError = message.slice(0, 500);
      record.status = status;
      if (status === 'dead') {
        record.sentAt = null;
      }
    });
  });
  return status;
}

/**
 * Перевести `pending`-строки в указанный статус с причиной. Уже финальные
 * (`sent`, `dead`, и т.д.) не трогаем: подтверждённый факт нельзя «отозвать».
 */
async function setPendingStatus(
  database: Database,
  eventIds: readonly string[],
  status: 'rejected' | 'conflict',
  reason: string,
): Promise<number> {
  if (eventIds.length === 0) {
    return 0;
  }
  const rows = await collection(database)
    .query(
      Q.where('event_id', Q.oneOf([...eventIds])),
      Q.where('status', 'pending'),
    )
    .fetch();
  if (rows.length === 0) {
    return 0;
  }
  await database.write(async () => {
    await database.batch(
      ...rows.map(row =>
        row.prepareUpdate(record => {
          record.status = status;
          record.lastError = reason.slice(0, 500);
        }),
      ),
    );
  });
  return rows.length;
}

/** Сервер окончательно отказал в факте (неверный факт). Финально, повтор не нужен. */
export function markRejected(
  database: Database,
  eventIds: readonly string[],
  reason: string,
): Promise<number> {
  return setPendingStatus(database, eventIds, 'rejected', reason);
}

/** Расхождение номерации или содержимого: факт требует ручного разбора. */
export function markConflict(
  database: Database,
  eventIds: readonly string[],
  reason: string,
): Promise<number> {
  return setPendingStatus(database, eventIds, 'conflict', reason);
}

/**
 * Применить подтверждение пачкой.
 *
 * Правила (по заголовку модуля):
 * - `accepted` — принято, уходит в `sent`.
 * - `conflict` в ответе `applyAck` — 409 на уже известный `event_id`: факт уже
 *   на сервере, это успех, а не ошибка. Тоже уходит в `sent`.
 * - `rejected` — отказ сервера навсегда: статус `rejected`.
 * - `retry` — ничего не меняем здесь; счётчик попыток ведёт `markFailed`.
 *
 * Противоречивые факты (`ACK_CONTRADICTION`) в `applyAck` не попадают:
 * их переводит в `conflict` отправитель через `markConflict` напрямую.
 */
export async function applyAck(
  database: Database,
  ack: Ack,
  sentAt: number = now(),
): Promise<{readonly sent: number; readonly retry: number}> {
  const done = [...ack.accepted, ...(ack.conflict ?? [])];
  const sent = await markSent(database, done, sentAt);
  if ((ack.rejected?.length ?? 0) > 0) {
    await markRejected(database, ack.rejected!, 'REJECTED_BY_SERVER');
  }
  return {sent, retry: (ack.retry ?? []).length};
}

/**
 * Удалить старые отправленные факты.
 *
 * Только `sent`: `pending` нельзя трогать вообще, а `dead` нужен для разбора —
 * его удаляют руками или отдельной командой обслуживания.
 */
export async function trimSent(
  database: Database,
  olderThan: number,
  limit: number = 500,
): Promise<number> {
  const rows = await collection(database)
    .query(Q.where('status', 'sent'), Q.where('sent_at', Q.lt(olderThan)), Q.take(limit))
    .fetch();
  if (rows.length === 0) {
    return 0;
  }
  await database.write(async () => {
    await database.batch(...rows.map(row => row.prepareDestroyPermanently()));
  });
  return rows.length;
}
