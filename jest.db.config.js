// Отдельный профиль: настоящая WatermelonDB на LokiJS, без общего мока.
const base = require('./jest.config');

const {moduleNameMapper, ...rest} = base;

module.exports = {
  ...rest,
  displayName: 'db',
  // Тесты БД гоняем только здесь, чтобы не дублировать их в основном прогоне.
  testMatch: ['<rootDir>/src/services/outbox/__tests__/**/*.test.ts'],
  testPathIgnorePatterns: ['/node_modules/', '/e2e/'],
  collectCoverage: false,
  coverageThreshold: undefined,
  // Убираем ровно моки WatermelonDB; моки @nozbe/sqlite и @nozbe/simdjson остаются.
  // Заодно они больше не перекрывают подпути /decorators, /Model, /QueryDescription.
  moduleNameMapper: Object.fromEntries(
    Object.entries(moduleNameMapper).filter(
      ([pattern]) => !pattern.includes('@nozbe/watermelondb'),
    ),
  ),
  // WatermelonDB отгружается как ESM — его и lokijs обязательно прогонять через babel.
  transformIgnorePatterns: [
    'node_modules/(?!(@nozbe/watermelondb|lokijs|@react-native|react-native|uuid)/)',
  ],
};