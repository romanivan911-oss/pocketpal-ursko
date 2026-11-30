/**
 * Проверки на стыке двух версий очереди.
 *
 * Ни набор фазы 2, ни набор фазы 3 эти случаи не покрывали: первый не знал про
 * `appendEventInTx`, второй — про идемпотентность и доставку. Здесь ровно те
 * места, где слияние могло разойтись молча.
 */

import {Database} from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
import schema from '../../../database/schema';
import OutboxEvent from '../../../database/models/OutboxEvent';
import {OutboxWriter} from '../envelope';
import {EVENTS} from '../events';
import {
  OUTBOX_TABLE,
  appendEvent,
  appendEventInTx,
  counts,
  findByEventId,
  lastSeqInTx,
  restoreSeq,
  resumeWriterFromStore,
} from '../repository';

let dbCounter = 0;

function makeDb(): Database {
  dbCounter += 1;
  return new Database({
    adapter: new LokiJSAdapter({
      schema,
      dbName: `merge-test-${dbCounter}`,
      useWebWorker: false,
      useIncrementalIndexedDB: false,
    }),
    modelClasses: [OutboxEvent],
  });
}

const FIXED_ULID = '01JBAK5N7Q3ZK8V0T9M2WX4Y6C';

function makeWriter(ulid?: () => string) {
  let tick = 1763560331120;
  const clock = () => (tick += 1000);
  return new OutboxWriter({
    tenantId: 't_8f21',
    spaceId: 'sp_kitchen',
    deviceId: 'd_01JBA',
    actorId: 'u_771',
    appVersion: '1.0.3 (412)',
    clock,
    ...(ulid === undefined ? {} : {ulid}),
  });
}

describe('стык версий очереди', () => {
  test('тот же event_id внутри транзакции не создаёт вторую строку', async () => {
    const db = makeDb();
    const writer = makeWriter(() => FIXED_ULID);
    const input = {name: EVENTS.entitlementActivated, payload: {sku: 'pal.smeta.master'}};

    const first = await appendEvent(db, writer, input);
    const second = await appendEvent(db, writer, input);

    expect(second.event_id).toBe(first.event_id);
    expect((await counts(db)).pending).toBe(1);
  });

  test('повтор не оставляет дырку в нумерации', async () => {
    const db = makeDb();
    const writer = makeWriter(() => FIXED_ULID);
    const input = {name: EVENTS.entitlementActivated, payload: {sku: 'pal.smeta.master'}};

    await appendEvent(db, writer, input);
    await appendEvent(db, writer, input);

    // Номер вырос ровно на одну запись: следующая строка продолжит с 2, а не с 3.
    expect(await lastSeqInTx(db)).toBe(1);
    const next = await appendEvent(db, makeWriter(), {name: EVENTS.clientCreated, payload: {}});
    expect(next.seq).toBe(2);
  });

  test('resumeWriterFromStore и restoreSeq сходятся на одной базе', async () => {
    const db = makeDb();
    const writer = makeWriter();
    await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});
    await appendEvent(db, writer, {name: EVENTS.clientCreated, payload: {}});

    const restored = await restoreSeq(db, makeWriter());
    const next = await resumeWriterFromStore(makeWriter(), db);

    expect(restored).toBe(2);
    expect(next).toBe(3);
  });

  test('appendEventInTx виден снаружи только после коммита', async () => {
    const db = makeDb();
    const writer = makeWriter();

    await db.write(async () => {
      await appendEventInTx(db, writer, {name: EVENTS.clientCreated, payload: {}});
      const inside = await db.get<OutboxEvent>(OUTBOX_TABLE).query().fetch();
      expect(inside).toHaveLength(1);
    });

    const outside = await db.get<OutboxEvent>(OUTBOX_TABLE).query().fetch();
    expect(outside).toHaveLength(1);
    expect(outside[0].createdAt instanceof Date).toBe(true);
  });

  test('служебные поля не подменяют конверт', async () => {
    const db = makeDb();
    const envelope = await appendEvent(db, makeWriter(), {
      name: EVENTS.entitlementActivated,
      payload: {sku: 'pal.smeta.master', purchase_id: 'pay-1'},
    });
    const row = await findByEventId(db, envelope.event_id);

    expect(row!.toEnvelope()).toEqual(envelope);
    expect(row!.status).toBe('pending');
    expect(row!.attempts).toBe(0);
    expect(row!.sentAt).toBeNull();
  });
});
