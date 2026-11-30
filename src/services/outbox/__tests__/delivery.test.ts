/**
 * Очередь фактов.
 *
 * Тесты идут на настоящей схеме приложения (`../../../database/schema`), а не на
 * упрощённой копии в тесте: иначе проверялось бы «таблица, которую я сам придумал»,
 * а не «таблица, которая стоит в сборке». Заодно ловится расхождение schema.ts
 * и migrations.ts — самая частая поломка при добавлении таблицы.
 *
 * База — LokiJS: WatermelonDB в node работает, проверено отдельно.
 */

import {Database} from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
import schema from '../../../database/schema';
import migrations from '../../../database/migrations';
import OutboxEvent from '../../../database/models/OutboxEvent';
import {OutboxWriter} from '../envelope';
import {EVENTS} from '../events';
import {
  MAX_ATTEMPTS,
  OUTBOX_TABLE,
  appendEvent,
  applyAck,
  counts,
  enqueue,
  findByEventId,
  markFailed,
  markSent,
  nextSeq,
  pendingBatch,
  resumeWriterFromStore,
  trimSent,
} from '../repository';

let dbCounter = 0;

function makeDb(): Database {
  dbCounter += 1;
  return new Database({
    adapter: new LokiJSAdapter({
      schema,
      migrations,
      dbName: `outbox-test-${dbCounter}`,
      useWebWorker: false,
      useIncrementalIndexedDB: false,
    }),
    modelClasses: [OutboxEvent],
  });
}

function makeWriter(seq = 0): {writer: OutboxWriter; clock: () => number} {
  let tick = 1763560331120;
  const clock = () => (tick += 1000);
  const writer = new OutboxWriter({
    tenantId: 't_8f21',
    spaceId: 'sp_kitchen',
    deviceId: 'd_01JBA',
    actorId: 'u_771',
    appVersion: '1.0.3 (412)',
    clock,
  });
  writer.resumeFrom(seq);
  return {writer, clock};
}

const act = () => ({sku: 'pal.smeta.master', catalog_id: 'cat-1', purchase_id: 'pay-1'});

describe('схема и миграция', () => {
  test('версия схемы 9', () => {
    expect(schema.version).toBe(9);
  });

  test('последняя миграция ведёт на версию схемы', () => {
    const steps: any[] = (migrations as any).sortedMigrations;
    const last = steps[steps.length - 1];
    expect(last.toVersion).toBe(schema.version);
  });

  test('миграция создаёт outbox_events', () => {
    const steps: any[] = (migrations as any).sortedMigrations;
    const last = steps[steps.length - 1];
    const names = last.steps.map((step: any) => step.name ?? step.schema?.name);
    expect(names).toContain(OUTBOX_TABLE);
  });

  test('колонки миграции совпадают со схемой', () => {
    const steps: any[] = (migrations as any).sortedMigrations;
    const last = steps[steps.length - 1];
    const created = last.steps.find((step: any) => (step.name ?? step.schema?.name) === OUTBOX_TABLE);

    // WatermelonDB хранит колонки двумя способами: `columns` — карта по имени,
    // `columnArray` — массив. Берём массив, карту оставляем как запасной путь.
    const namesOf = (spec: any): string[] => {
      if (Array.isArray(spec.columnArray)) {
        return spec.columnArray.map((column: any) => column.name);
      }
      if (spec.columns && typeof spec.columns === 'object') {
        return Object.keys(spec.columns);
      }
      return [];
    };

    const fromMigration = namesOf(created.schema).sort();
    const fromSchema = namesOf((schema as any).tables[OUTBOX_TABLE]).sort();

    expect(fromMigration.length).toBeGreaterThan(0);
    expect(fromMigration).toEqual(fromSchema);
  });
});

describe('постановка в очередь', () => {
  test('первый факт получает seq = 1', async () => {
    const db = makeDb();
    const {writer} = makeWriter();
    const envelope = await appendEvent(db, writer, {
      name: EVENTS.entitlementActivated,
      payload: act(),
    });
    expect(envelope.seq).toBe(1);
    expect(await nextSeq(db)).toBe(2);
    expect((await counts(db)).pending).toBe(1);
  });

  test('факт реально лёг в базу, а не остался в памяти', async () => {
    const db = makeDb();
    const {writer} = makeWriter();
    const envelope = await appendEvent(db, writer, {
      name: EVENTS.entitlementActivated,
      payload: act(),
    });
    const row = await findByEventId(db, envelope.event_id);
    expect(row).not.toBeNull();
    expect(row!.name).toBe('ENTITLEMENT_ACTIVATED');
    expect(row!.status).toBe('pending');
    expect(row!.attempts).toBe(0);

    const restored = row!.toEnvelope()!;
    expect(restored.payload.sku).toBe('pal.smeta.master');
  });

  test('нумерация не сбивается после перезапуска', async () => {
    const db = makeDb();
    const first = makeWriter();
    await appendEvent(db, first.writer, {name: EVENTS.estimateCreated, payload: {}});

    // «рестарт»: новый писатель, память пустая, seq = 0
    const second = makeWriter();
    expect(second.writer.lastSeq).toBe(0);

    const envelope = await appendEvent(db, second.writer, {
      name: EVENTS.estimateCreated,
      payload: {},
    });
    // без чтения max(seq) из базы здесь было бы 1 — и сервер увидел бы дырку
    expect(envelope.seq).toBe(2);
  });

  test('resumeWriterFromStore поднимает номер из базы', async () => {
    const db = makeDb();
    const {writer} = makeWriter();
    await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});
    await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});
    await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});

    const fresh = makeWriter();
    const next = await resumeWriterFromStore(fresh.writer, db);
    expect(next).toBe(4);
    expect(fresh.writer.lastSeq).toBe(3);
  });

  test('повторный event_id не создаёт вторую строку', async () => {
    const db = makeDb();
    const {writer} = makeWriter();
    const envelope = await appendEvent(db, writer, {
      name: EVENTS.entitlementActivated,
      payload: act(),
    });

    const again = await enqueue(db, envelope);
    expect(again.stored).toBe(false);
    expect((await counts(db)).pending).toBe(1);
  });

  test('ручной enqueue с дублем тоже не плодит строки', async () => {
    const db = makeDb();
    const {writer} = makeWriter();
    const envelope = writer.enqueue({name: EVENTS.paymentRecorded, payload: {amount: 100}});
    const a = await enqueue(db, envelope);
    const b = await enqueue(db, envelope);
    expect(a.stored).toBe(true);
    expect(b.stored).toBe(false);
    expect((await counts(db)).pending).toBe(1);
  });
});

describe('выборка на отправку', () => {
  test('только pending, в порядке seq', async () => {
    const db = makeDb();
    const {writer} = makeWriter();
    const e1 = await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});
    const e2 = await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});
    const e3 = await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});

    await markSent(db, [e2.event_id]);

    const batch = await pendingBatch(db);
    expect(batch.envelopes).toHaveLength(2);
    expect(batch.envelopes[0].event_id).toBe(e1.event_id);
    expect(batch.envelopes[1].event_id).toBe(e3.event_id);
    expect(batch.corrupt).toHaveLength(0);
  });

  test('limit соблюдается', async () => {
    const db = makeDb();
    const {writer} = makeWriter();
    for (let i = 0; i < 5; i += 1) {
      await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});
    }
    const batch = await pendingBatch(db, 2);
    expect(batch.envelopes).toHaveLength(2);
  });

  test('битый payload не роняет очередь, а попадает в corrupt', async () => {
    const db = makeDb();
    const {writer} = makeWriter();
    const good = await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {a: 1}});
    const broken = await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {a: 2}});

    const row = await findByEventId(db, broken.event_id);
    await db.write(async () => {
      await row!.update(record => {
        record.payload = '{не json';
      });
    });

    const batch = await pendingBatch(db);
    expect(batch.envelopes).toHaveLength(1);
    expect(batch.envelopes[0].event_id).toBe(good.event_id);
    expect(batch.corrupt).toHaveLength(1);
    expect(batch.corrupt[0]).toBe(broken.event_id);
  });

  test('пустая очередь даёт пустую пачку', async () => {
    const db = makeDb();
    const batch = await pendingBatch(db);
    expect(batch.envelopes).toHaveLength(0);
    expect(await nextSeq(db)).toBe(1);
  });
});

describe('подтверждения', () => {
  test('accepted помечает отправленным', async () => {
    const db = makeDb();
    const {writer} = makeWriter();
    const e = await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});

    await applyAck(db, {accepted: [e.event_id]});
    const row = await findByEventId(db, e.event_id);
    expect(row!.status).toBe('sent');
    expect(row!.sentAt).toBeGreaterThan(0);
    expect((await counts(db)).pending).toBe(0);
    expect((await counts(db)).sent).toBe(1);
  });

  test('409 на известный event_id считается успехом', async () => {
    const db = makeDb();
    const {writer} = makeWriter();
    const e = await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});

    const result = await applyAck(db, {accepted: [], conflict: [e.event_id]});
    expect(result.sent).toBe(1);
    const row = await findByEventId(db, e.event_id);
    expect(row!.status).toBe('sent');
  });

  test('retry оставляет факт в очереди', async () => {
    const db = makeDb();
    const {writer} = makeWriter();
    const e = await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});

    const result = await applyAck(db, {accepted: [], retry: [e.event_id]});
    expect(result.retry).toBe(1);
    const row = await findByEventId(db, e.event_id);
    expect(row!.status).toBe('pending');
  });

  test('markSent молча переживает неизвестный id', async () => {
    const db = makeDb();
    const sent = await markSent(db, ['01JBAK5N7Q3ZK8V0T9M2WX4Y6C']);
    expect(sent).toBe(0);
  });

  test('markSent с пустым списком ничего не делает', async () => {
    const db = makeDb();
    expect(await markSent(db, [])).toBe(0);
  });
});

describe('неудачи', () => {
  test('attempts растёт, статус остаётся pending', async () => {
    const db = makeDb();
    const {writer} = makeWriter();
    const e = await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});

    const status = await markFailed(db, e.event_id, 'network down');
    expect(status).toBe('pending');
    const row = await findByEventId(db, e.event_id);
    expect(row!.attempts).toBe(1);
    expect(row!.lastError).toBe('network down');
  });

  test('после MAX_ATTEMPTS факт уходит в dead', async () => {
    const db = makeDb();
    const {writer} = makeWriter();
    const e = await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});

    let status: string | null = 'pending';
    for (let i = 0; i < MAX_ATTEMPTS; i += 1) {
      status = await markFailed(db, e.event_id, `fail ${i}`);
    }
    expect(status).toBe('dead');
    expect((await counts(db)).dead).toBe(1);
    expect((await counts(db)).pending).toBe(0);

    const batch = await pendingBatch(db);
    expect(batch.envelopes).toHaveLength(0);
  });

  test('markFailed по неизвестному id возвращает null', async () => {
    const db = makeDb();
    expect(await markFailed(db, 'нет-такого', 'x')).toBeNull();
  });
});

describe('обслуживание', () => {
  test('trimSent удаляет только старые отправленные', async () => {
    const db = makeDb();
    const {writer} = makeWriter();
    const old = await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});
    const fresh = await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});
    const pending = await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});

    await markSent(db, [old.event_id], 1000);
    await markSent(db, [fresh.event_id], 9000);

    const removed = await trimSent(db, 5000);
    expect(removed).toBe(1);
    expect(await findByEventId(db, old.event_id)).toBeNull();
    expect(await findByEventId(db, fresh.event_id)).not.toBeNull();
    expect(await findByEventId(db, pending.event_id)).not.toBeNull();
  });
});
