import {Database} from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
import schema from '../../../database/schema';;
import OutboxEvent from '../../../database/models/OutboxEvent';

let counter = 0;

/**
 * Тестовая база на LokiJS — том же движке, что у WatermelonDB в node. Транзакции, откаты и
 * ограничения схемы здесь настоящие: подставной объект «базы» доказал бы только то, что мы
 * правильно вызываем сами себя.
 */
export function createTestDatabase(): Database {
  counter += 1;
  const adapter = new LokiJSAdapter({
    schema,
    useWebWorker: false,
    useIncrementalIndexedDB: false,
    dbName: `ursko-test-${counter}`,
    extraLokiOptions: {autosave: false},
  });
  return new Database({adapter, modelClasses: [OutboxEvent]});
}



import {OutboxWriter} from '../envelope';
import {EVENTS} from '../events';
import {appendEvent, appendEventInTx, lastSeqInTx, listAll, listPending, restoreSeq} from '../repository';

const NOW = 1_700_000_000_000;

function writer(): OutboxWriter {
  return new OutboxWriter({
    tenantId: 'tenant-1',
    deviceId: 'device-1',
    actorId: 'user-1',
    appVersion: '1.0.0',
    clock: () => NOW,
  });
}

describe('очередь фактов', () => {
  it('две записи в одной транзакции получают соседние номера', async () => {
    const database = createTestDatabase();
    const w = writer();

    const [first, second] = await database.write(async () => {
      const a = await appendEventInTx(database, w, {name: EVENTS.entitlementActivated, payload: {n: 1}});
      const b = await appendEventInTx(database, w, {name: EVENTS.entitlementActivated, payload: {n: 2}});
      return [a, b];
    });

    // Вторая запись обязана видеть первую: иначе номер повторится и сервер получит дубль.
    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    expect(await lastSeqInTx(database)).toBe(2);
  });

  it('восстанавливает счётчик после холодного старта', async () => {
    const database = createTestDatabase();
    await appendEvent(database, writer(), {name: EVENTS.entitlementActivated});

    const restarted = writer();
    expect(restarted.lastSeq).toBe(0);
    expect(await restoreSeq(database, restarted)).toBe(1);
    expect(restarted.lastSeq).toBe(1);
  });

  it('нумерует строго по тому, что реально лежит в базе', async () => {
    const database = createTestDatabase();
    const w = writer();

    await expect(
      database.write(async () => {
        await appendEventInTx(database, w, {name: EVENTS.entitlementActivated});
        throw new Error('передумали');
      }),
    ).rejects.toThrow('передумали');

    // Факт уже записан — отката в WatermelonDB нет. Поэтому следующий номер 2, а не 1:
    // сослаться на «отменённый» факт, которого нет, было бы хуже, чем просто продолжить счёт.
    const next = await appendEvent(database, w, {name: EVENTS.entitlementActivated});
    expect(next.seq).toBe(2);
    expect(await listAll(database)).toHaveLength(2);
  });

  it('отдаёт на отправку только неотправленное и в порядке номеров', async () => {
    const database = createTestDatabase();
    const w = writer();
    await appendEvent(database, w, {name: EVENTS.entitlementActivated, payload: {n: 1}});
    await appendEvent(database, w, {name: EVENTS.entitlementActivated, payload: {n: 2}});

    const sent = await listPending(database);
    await database.write(async () => {
      await sent[0].update(row => {
        row.status = 'sent';
      });
    });

    const pending = await listPending(database);
    expect(pending).toHaveLength(1);
    expect(pending[0].seq).toBe(2);
    // Отправленное из журнала не исчезает: он неизменяем.
    expect(await listAll(database)).toHaveLength(2);
  });

  it('читается обратно тем же конвертом, что ушёл в очередь', async () => {
    const database = createTestDatabase();
    const envelope = await appendEvent(database, writer(), {
      name: EVENTS.entitlementActivated,
      occurredAt: NOW - 5000,
      payload: {sku: 'prof.electrician', purchase_id: 'pay-1'},
    });

    const rows = await listAll(database);
    expect(rows[0].toEnvelope()).toEqual(envelope);
  });

  it('не пропускает строку с битым payload молча', async () => {
    const database = createTestDatabase();
    await appendEvent(database, writer(), {name: EVENTS.entitlementActivated});

    await database.write(async () => {
      const [row] = await listAll(database);
      await row.update(record => {
        record.payload = '{не json';
      });
    });

    const [row] = await listAll(database);
    // Проглотить такую строку — значит навсегда потерять факт. Лучше падение, которое видно.
    expect(() => row.toEnvelope()).toThrow(/нечитаемый payload/);
  });
});
