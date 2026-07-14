/**
 * Универсальная проверка HTTP-ответа.
 *
 * Философия: HTTP 500 в нагрузочном тестировании — это данные, не исключение.
 * checkResponse() фиксирует pass/fail через k6 check(), логирует при DEBUG,
 * возвращает boolean. Никогда не прерывает VU.
 *
 * Паттерны использования в тест-скрипте:
 *   // 1. Ошибка не критична — логируем, продолжаем
 *   checkResponse(res, 200, 'GET /data');
 *
 *   // 2. Нет смысла продолжать итерацию
 *   if (!checkResponse(res, 200, 'POST /auth')) return;
 */

import { check } from 'k6';
import { debugLog } from './debug-log.js';

/**
 * Проверяет HTTP-ответ и фиксирует результат в k6 метриках.
 *
 * @param {object} res - HTTP response от k6/http
 * @param {number} expectedStatus - Ожидаемый HTTP статус-код
 * @param {string} name - Читаемое имя проверки (например, 'GET /api/users')
 * @returns {boolean} true если статус совпал
 */
export function checkResponse(res, expectedStatus, name) {
  if (!res) {
    check(null, {
      [`${name}: status ${expectedStatus}`]: function () { return false; },
    });
    debugLog(`${name} FAILED: response is null (network error or timeout)`);
    return false;
  }

  const passed = check(res, {
    [`${name}: status ${expectedStatus}`]: (r) => r.status === expectedStatus,
  });

  if (!passed) {
    var bodyPreview = '';
    try {
      bodyPreview = res.body ? String(res.body).substring(0, 200) : '';
    } catch (e) {
      bodyPreview = '[binary or unreadable body]';
    }
    // status 0 = запрос не дошёл до сервера (DNS, connection refused, timeout) — детали в res.error
    debugLog(`${name} FAILED: expected ${expectedStatus}, got ${res.status}`, {
      url: res.url,
      status: res.status,
      error: res.error || undefined,
      body: bodyPreview,
    });
  }

  return passed;
}
