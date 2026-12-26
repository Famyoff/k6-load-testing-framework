/**
 * МИНИМАЛЬНЫЙ СТАРТ (без авторизации):
 * 1. Скопируй этот файл в tests/my-test.js
 * 2. Замени endpoints (и при необходимости адреса в config/environments.js)
 * 3. k6 run --env ENV=dev --env BASE_URL=https://your-service.internal tests/my-test.js
 *
 * Нужна авторизация? -> см. example-auth.test.js
 * Другой профиль?    -> --env PROFILE=stress
 * Больше VU?         -> --env VUS=50
 * Другая длительность? -> --env DURATION=10m
 * Debug-логи?        -> --env DEBUG=true
 */

import { check } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import { getEnvironment, requireTarget } from '../config/environments.js';
import { getK6OptionsWithEnv } from '../config/profiles.js';
import { checkResponse } from '../utils/check-response.js';
import { generateSummary } from '../utils/handle-summary.js';

// --- Конфигурация ---

const env = getEnvironment();

export const options = Object.assign(getK6OptionsWithEnv(), {
  // Проектные thresholds добавь из ТЗ; checks остаётся обязательным gate.
  thresholds: {
    checks: ['rate==1'],
    iterations: ['count>0'],
    // Примеры:
    // http_req_duration: ['p(95)<500'],    // 95% запросов быстрее 500ms
    // http_req_failed: ['rate<0.01'],       // Менее 1% ошибок
  },
});

// --- Сценарий ---

export function setup() {
  requireTarget('BASE_URL', env.baseUrl);
}

export default function () {
  if (__ITER === 0) {
    try {
      requireTarget('BASE_URL', env.baseUrl);
    } catch (error) {
      return exec.test.abort(error.message);
    }
  }

  const name = 'GET /api/v1/health';
  try {
    const res = http.get(`${env.baseUrl}/api/v1/health`, {
      redirects: 0,
      tags: { name, endpoint: '/api/v1/health' },
    });
    checkResponse(res, 200, name);
  } catch (error) {
    check(false, { [`${name}: completed`]: (ok) => ok });
    throw error;
  }
}

// --- Отчётность ---

export function handleSummary(data) {
  return generateSummary(data, {
    reportName: 'Example Simple Test',
    requireScenarioChecks: true,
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
