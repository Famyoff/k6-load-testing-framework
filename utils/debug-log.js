/**
 * Логирование в debug-режиме.
 *
 * Активируется через: k6 run --env DEBUG=true tests/my-test.js
 * При 1000 VU без DEBUG — молчит. Не спамит stdout.
 */

/**
 * Выводит сообщение в консоль только при DEBUG=true.
 *
 * @param {string} message - Сообщение для логирования
 * @param {object} [data] - Опциональные данные для вывода
 */
export function debugLog(message, data) {
  if (__ENV.DEBUG !== 'true') return;

  if (data !== undefined) {
    console.log(`[DEBUG] ${message}`, JSON.stringify(data));
  } else {
    console.log(`[DEBUG] ${message}`);
  }
}
