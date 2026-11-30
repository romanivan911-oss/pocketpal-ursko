// Локальное хранилище фактов (только БД-слой, сетевая отправка отключена).
export {appendEvent, enqueue, pendingBatch, markSent, markFailed, counts} from './repository';
export type {OutboxEnvelope, OutboxWriter} from './envelope';
export {EVENTS} from './events';
