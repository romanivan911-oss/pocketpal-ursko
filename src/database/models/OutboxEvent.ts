/**
 * Строка журнала фактов.
 *
 * Таблица неизменяема: запись создаётся один раз и дальше меняется только
 * служебная часть (`status`, `attempts`, `last_error`, `sent_at`). Поля конверта
 * (`event_id`, `name`, `seq`, `occurred_at`, `payload` и прочее) после вставки
 * не трогаются никогда — иначе сервер увидит факт, которого не было.
 */

import {Model} from '@nozbe/watermelondb';
import {date, field, text} from '@nozbe/watermelondb/decorators';
import type {OutboxEnvelope} from '../../services/outbox/envelope';
import type {OutboxStatus} from '../../services/outbox/repository';

export default class OutboxEvent extends Model {
  static table = 'outbox_events';

  @text('event_id') eventId!: string;
  @text('name') name!: string;
  @field('seq') seq!: number;
  @field('occurred_at') occurredAt!: number;
  @field('recorded_at') recordedAt!: number;
  /** JSON конверта. Единственный источник правды о содержимом факта. */
  @text('payload') payload!: string;
  @text('tenant_id') tenantId!: string;
  @text('space_id') spaceId!: string;
  @text('device_id') deviceId!: string;
  @text('actor_id') actorId!: string;
  @text('app_version') appVersion!: string;
  @field('schema_version') schemaVersion!: number;
  @text('status') status!: OutboxStatus;
  @field('attempts') attempts!: number;
  @text('last_error') lastError!: string | null;
  /** Момент подтверждения сервером. Проставляется только при `status = 'sent'`; в остальных случаях `null`. */
  @field('sent_at') sentAt!: number | null;
  /** Когда строка легла в базу. Нужен retention-уборке и разбору инцидентов. */
  @date('created_at') createdAt!: Date;

  /**
   * Разобрать факт для отправки.
   *
   * Битый `payload` — это не «пропустим строку», а ошибка: факт мог быть
   * единственной записью о покупке. Поэтому здесь исключение, а вызывающий
   * (пакет отправки) сам решает — пометить строку `corrupt` или упасть.
   */
  toEnvelope(): OutboxEnvelope {
    let payload: unknown;
    try {
      payload = JSON.parse(this.payload);
    } catch {
      throw new Error(`outbox: строка ${this.eventId} содержит нечитаемый payload`);
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw new Error(`outbox: payload строки ${this.eventId} не объект`);
    }
    return {
      event_id: this.eventId,
      name: this.name,
      tenant_id: this.tenantId,
      space_id: this.spaceId,
      device_id: this.deviceId,
      actor_id: this.actorId,
      seq: this.seq,
      occurred_at: this.occurredAt,
      recorded_at: this.recordedAt,
      schema_version: this.schemaVersion,
      app_version: this.appVersion,
      payload: payload as Record<string, unknown>,
    };
  }

  /** То же, но без исключения: для пакетной отправки, где одна битая строка не должна рушить пачку. */
  tryEnvelope(): OutboxEnvelope | null {
    try {
      return this.toEnvelope();
    } catch {
      return null;
    }
  }

  get isPending(): boolean {
    return this.status === 'pending';
  }

  get isDead(): boolean {
    return this.status === 'dead';
  }
}
