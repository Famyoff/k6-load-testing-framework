/**
 * Полный пример с авторизацией и несколькими endpoints.
 *
 * Демонстрирует:
 * - Преавторизацию в setup() через auth-store
 * - Healthcheck перед стартом
 * - Per-VU сессии с TTL
 * - Несколько endpoints в одном сценарии
 * - Соглашение по тегированию
 * - Allure отчётность с несколькими тест-кейсами
 *
 * Запуск:
 *   k6 run --env ENV=dev --env PROFILE=load tests/example-auth.test.js
 *   k6 run --env ENV=test --env PROFILE=stress --env DEBUG=true tests/example-auth.test.js
 */

import http from 'k6/http';
import { group, sleep } from 'k6';
import { SharedArray } from 'k6/data';
import { getEnvironment } from '../config/environments.js';
import { getK6OptionsWithEnv } from '../config/profiles.js';
import { checkResponse } from '../utils/check-response.js';
import { getBaseHeaders } from '../utils/base-headers.js';
import { healthcheck } from '../utils/healthcheck.js';
import { preAuthenticateUsers, getValidSession, handleAuthError } from '../utils/auth-store.js';
import { generateSummary } from '../utils/handle-summary.js';
// import { randomIntBetween } from 'https://jslib.k6.io/k6-utils/1.2.0/index.js';

// --- Конфигурация ---

const env = getEnvironment();

export const options = Object.assign(getK6OptionsWithEnv(), {
  // Проектные thresholds добавь из ТЗ; checks остаётся обязательным gate.
  thresholds: {
    checks: ['rate==1'],
    // http_req_duration: ['p(95)<500'],
    // http_req_failed: ['rate<0.01'],
  },
});

// Тестовые данные через SharedArray (загружается один раз, шарится между VU)
const users = new SharedArray('users', function () {
  return JSON.parse(open('../data/users.json'));
});

// --- Функция авторизации (реализуй под свой проект) ---

function authorize(username, password, envConfig) {
  const res = http.post(
    `${envConfig.authUrl}/api/v1/login`,
    JSON.stringify({ username: username, password: password }),
    { headers: { 'Content-Type': 'application/json' } }
  );

  if (res.status !== 200) {
    throw new Error(`Auth failed for ${username}: status ${res.status}`);
  }

  return {
    token: res.json('access_token'),
    cookies: res.cookies,
  };
}

// --- Lifecycle ---

export function setup() {
  if (users.length === 0) {
    throw new Error('data/users.json is empty. Add at least one user.');
  }

  // Проверка доступности сервиса перед стартом
  healthcheck(`${env.baseUrl}/api/v1/health`);

  // Преавторизация всех тестовых пользователей
  const sessions = preAuthenticateUsers(env, users, authorize);

  return { sessions: sessions };
}

export default function (data) {
  // Выбираем пользователя для текущего VU (распределение round-robin)
  const userIndex = (__VU - 1) % users.length;
  const user = users[userIndex];
  let session = getValidSession(
    user.username, data.sessions, env, authorize, user.password
  );

  /**
   * Вспомогательная функция: обработка 401/403 с обновлением текущей сессии.
   * Возвращает true если retry нужен, false если нет.
   */
  function tryRefreshSession(res) {
    if (res.status === 401 || res.status === 403) {
      const newSession = handleAuthError(res, user.username, user.password, env, authorize);
      if (newSession) {
        session = newSession;
        return true;
      }
    }
    return false;
  }

  // --- Сценарий: получение данных ---
  group('Получение данных', function () {
    let headers = getBaseHeaders(session.token, { withContentType: false });
    const res = http.get(`${env.baseUrl}/api/v1/data`, {
      headers: headers,
      tags: {
        name: 'GET /api/v1/data',
        endpoint: '/api/v1/data',
      },
    });

    // Обработка ошибки авторизации
    if (tryRefreshSession(res)) {
      const retryHeaders = getBaseHeaders(session.token, { withContentType: false });
      const retryRes = http.get(`${env.baseUrl}/api/v1/data`, {
        headers: retryHeaders,
        tags: { name: 'GET /api/v1/data', endpoint: '/api/v1/data' },
      });
      checkResponse(retryRes, 200, 'GET /api/v1/data');
    } else {
      checkResponse(res, 200, 'GET /api/v1/data');
    }
  });

  // --- Сценарий: создание записи ---
  group('Создание записи', function () {
    let headers = getBaseHeaders(session.token);
    const payload = JSON.stringify({
      name: 'Test Record',
      timestamp: new Date().toISOString(),
    });

    const res = http.post(`${env.baseUrl}/api/v1/records`, payload, {
      headers: headers,
      tags: {
        name: 'POST /api/v1/records',
        endpoint: '/api/v1/records',
      },
    });

    // Обработка ошибки авторизации (аналогично первому group)
    if (tryRefreshSession(res)) {
      const retryHeaders = getBaseHeaders(session.token);
      const retryRes = http.post(`${env.baseUrl}/api/v1/records`, payload, {
        headers: retryHeaders,
        tags: { name: 'POST /api/v1/records', endpoint: '/api/v1/records' },
      });
      checkResponse(retryRes, 201, 'POST /api/v1/records');
    } else {
      checkResponse(res, 201, 'POST /api/v1/records');
    }
  });

  // Think time: имитирует паузу пользователя между действиями.
  // Используй для: load (realistic), soak (деградация со временем)
  // НЕ используй для: stress, spike (нужна максимальная нагрузка)
  // sleep(randomIntBetween(1, 3));
}

// --- Отчётность ---

export function handleSummary(data) {
  return generateSummary(data, {
    reportName: 'Example Auth Test',
    env: env.name,
    scenarios: [
      {
        name: 'GET /api/v1/data \u2014 \u041F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u0435 \u0434\u0430\u043D\u043D\u044B\u0445',
        suite: 'API Tests',
        subSuite: 'data',
      },
      {
        name: 'POST /api/v1/records \u2014 \u0421\u043E\u0437\u0434\u0430\u043D\u0438\u0435 \u0437\u0430\u043F\u0438\u0441\u0438',
        suite: 'API Tests',
        subSuite: 'records',
      },
    ],
  });
}
