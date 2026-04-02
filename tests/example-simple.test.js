/**
 * МИНИМАЛЬНЫЙ СТАРТ (без авторизации):
 * 1. Скопируй этот файл в tests/my-test.js
 * 2. Замени BASE_URL и endpoints
 * 3. k6 run --env ENV=dev tests/my-test.js
 *
 * Нужна авторизация? -> см. example-auth.test.js
 * Другой профиль?    -> --env PROFILE=stress
 * Больше VU?         -> --env VUS=50
 * Другая длительность? -> --env DURATION=10m
 * Debug-логи?        -> --env DEBUG=true
 */

import http from 'k6/http';
import { sleep } from 'k6';
import { getEnvironment } from '../config/environments.js';
import { getK6OptionsWithEnv } from '../config/profiles.js';
import { checkResponse } from '../utils/check-response.js';
import { generateSummary } from '../utils/handle-summary.js';
// import { randomIntBetween } from 'https://jslib.k6.io/k6-utils/1.2.0/index.js';

// --- Конфигурация ---

const env = getEnvironment();

export const options = Object.assign(getK6OptionsWithEnv(), {
  // Thresholds: заполни из ТЗ проекта.
  // Примеры:
  // thresholds: {
  //   http_req_duration: ['p(95)<500'],    // 95% запросов быстрее 500ms
  //   http_req_failed: ['rate<0.01'],       // Менее 1% ошибок
  //   checks: ['rate>0.99'],                // Более 99% проверок пройдено
  // },
});

// --- Сценарий ---

export default function () {
  // GET-запрос с тегами (соглашение по тегированию)
  const res = http.get(`${env.baseUrl}/api/v1/health`, {
    tags: {
      name: 'GET /api/v1/health',
      endpoint: '/api/v1/health',
    },
  });

  checkResponse(res, 200, 'GET /api/v1/health');

  // Think time: имитирует паузу пользователя между действиями.
  // Используй для: load (realistic), soak (деградация со временем)
  // НЕ используй для: stress, spike (нужна максимальная нагрузка)
  // sleep(randomIntBetween(1, 3));
}

// --- Отчётность ---

export function handleSummary(data) {
  return generateSummary(data, {
    reportName: 'Example Simple Test',
    env: env.name,
    scenarios: [
      {
        name: 'GET /api/v1/health — Проверка доступности',
        suite: 'Health Check',
        subSuite: 'health',
      },
    ],
  });
}
