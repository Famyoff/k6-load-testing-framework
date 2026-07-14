/**
 * Проверка доступности сервиса перед запуском теста.
 *
 * Вызывается в setup(). При недоступности — k6 прерывает тест
 * до старта VU с понятным сообщением.
 *
 * Использование:
 *   export function setup() {
 *     healthcheck('https://api.example.com/health');
 *   }
 */

import http from 'k6/http';
import { sleep } from 'k6';

/**
 * Проверяет доступность URL с ретраями.
 *
 * @param {string} url - URL для проверки (HTTP GET)
 * @param {object} [opts] - Опции
 * @param {number} [opts.retries=3] - Количество попыток
 * @param {number} [opts.interval=5] - Пауза между попытками (секунды)
 * @param {number} [opts.timeout=10] - Таймаут HTTP-запроса (секунды)
 * @throws {Error} Если сервис недоступен после всех попыток
 */
export function healthcheck(url, opts) {
  const retries = (opts && opts.retries !== undefined) ? opts.retries : 3;
  const interval = (opts && opts.interval !== undefined) ? opts.interval : 5;
  const timeout = (opts && opts.timeout !== undefined) ? opts.timeout : 10;

  if (!Number.isSafeInteger(retries) || retries < 1) {
    throw new Error('healthcheck: invalid retries');
  }
  if (!Number.isFinite(interval) || interval < 0) {
    throw new Error('healthcheck: invalid interval');
  }
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error('healthcheck: invalid timeout');
  }

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = http.get(url, { timeout: `${timeout}s` });
      if (isHealthyStatus(res.status)) {
        console.log(`Healthcheck passed: ${url} (attempt ${attempt})`);
        return;
      }
      // status 0 = запрос не дошёл до сервера, k6 кладёт причину в res.error
      const detail = res.status === 0 ? `error: ${res.error}` : `status ${res.status}`;
      console.warn(
        `Healthcheck attempt ${attempt}/${retries}: ${url} — ${detail}`
      );
    } catch (e) {
      console.warn(
        `Healthcheck attempt ${attempt}/${retries}: ${url} error: ${e.message}`
      );
    }

    if (attempt < retries) {
      sleep(interval);
    }
  }

  throw new Error(
    `Service unavailable after ${retries} retries: ${url}`
  );
}

export function isHealthyStatus(status) {
  return status >= 200 && status < 400;
}
