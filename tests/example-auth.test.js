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
 *   Задай BASE_URL, AUTH_URL и USERS_FILE, затем выполни
 *   k6 run --env PROFILE=smoke tests/example-auth.test.js
 */

import http from 'k6/http';
import { check, group } from 'k6';
import { SharedArray } from 'k6/data';
import { getEnvironment, requireTarget } from '../config/environments.js';
import { getK6OptionsWithEnv } from '../config/profiles.js';
import { checkResponse } from '../utils/check-response.js';
import { getBaseHeaders } from '../utils/base-headers.js';
import { healthcheck } from '../utils/healthcheck.js';
import {
  applySessionCookies,
  preAuthenticateUsers,
  getValidSession,
  handleAuthError,
  invalidateSession,
} from '../utils/auth-store.js';
import { generateSummary } from '../utils/handle-summary.js';

// --- Конфигурация ---

const env = getEnvironment();
const users = new SharedArray('users', function () {
  return JSON.parse(open(__ENV.USERS_FILE ?? '../data/users.json'));
});
const loginTimeout = 10;
const health = { retries: 3, interval: 5, timeout: 10 };
const healthBudget = health.retries * health.timeout + (health.retries - 1) * health.interval;

export const options = Object.assign(getK6OptionsWithEnv(), {
  setupTimeout: `${healthBudget + users.length * loginTimeout + 10}s`,
  // Проектные thresholds добавь из ТЗ; checks остаётся обязательным gate.
  thresholds: {
    checks: ['rate==1'],
    iterations: ['count>0'],
    // http_req_duration: ['p(95)<500'],
    // http_req_failed: ['rate<0.01'],
  },
});

// --- Функция авторизации (реализуй под свой проект) ---

function loginUrl(envConfig) {
  return `${envConfig.authUrl}/api/v1/login`;
}

function authorize(username, password, envConfig) {
  const res = http.post(
    loginUrl(envConfig),
    JSON.stringify({ username, password }),
    {
      headers: getBaseHeaders(),
      jar: new http.CookieJar(),
      redirects: 0,
      timeout: `${loginTimeout}s`,
      responseType: 'text',
    }
  );

  if (res.status !== 200) {
    throw new Error(`Login failed with status ${res.status}`);
  }

  return {
    token: res.json('access_token'),
    cookies: res.cookies,
  };
}

// --- Lifecycle ---

export function setup() {
  if (!users.length || users.some((user) => user?.password === 'changeme')) {
    throw new Error('Set USERS_FILE to a non-empty file with test credentials. Placeholder passwords are forbidden.');
  }
  requireTarget('BASE_URL', env.baseUrl);
  requireTarget('AUTH_URL', env.authUrl);

  healthcheck(`${env.baseUrl}/api/v1/health`, health);
  return { sessions: preAuthenticateUsers(env, users, authorize) };
}

export default function (data) {
  try {
    runIteration(data);
  } catch (error) {
    check(false, { 'AUTH /iteration: completed': (ok) => ok });
    throw error;
  }
}

function sessionJar(session) {
  const jar = new http.CookieJar();
  applySessionCookies(session, jar, loginUrl(env));
  return jar;
}

function runIteration(data) {
  // Выбираем пользователя для текущего VU (распределение round-robin)
  const userIndex = (__VU - 1) % users.length;
  const user = users[userIndex];
  let session = getValidSession(
    user.username, data.sessions, env, authorize, user.password
  );
  if (!check(session, { 'AUTH /session: available': (value) => value !== null })) return;
  let jar = sessionJar(session);

  function getData() {
    return http.get(`${env.baseUrl}/api/v1/data`, {
      headers: getBaseHeaders(session.token, { withContentType: false }),
      jar,
      redirects: 0,
      tags: {
        name: 'GET /api/v1/data',
        endpoint: '/api/v1/data',
      },
    });
  }

  group('Получение данных', function () {
    let res = getData();
    if (res.status === 401 || res.status === 403) {
      session = handleAuthError(res, user.username, user.password, env, authorize);
      if (session) {
        jar = sessionJar(session);
        res = getData();
        if (res.status === 401 || res.status === 403) {
          invalidateSession(user.username, env);
          session = null;
        }
      }
    }
    checkResponse(res, 200, 'GET /api/v1/data');
  });
  if (!session) return;

  // --- Сценарий: создание записи ---
  group('Создание записи', function () {
    const payload = JSON.stringify({
      name: 'Test Record',
      timestamp: new Date().toISOString(),
    });

    const res = http.post(`${env.baseUrl}/api/v1/records`, payload, {
      headers: getBaseHeaders(session.token),
      jar,
      redirects: 0,
      tags: {
        name: 'POST /api/v1/records',
        endpoint: '/api/v1/records',
      },
    });

    checkResponse(res, 201, 'POST /api/v1/records');
    // POST не повторяем без стабильного idempotency key, созданного до первого запроса.
    // При 401/403 отзываем сессию, чтобы следующая итерация обновила её лениво.
    if (res.status === 401 || res.status === 403) {
      invalidateSession(user.username, env);
    }
  });
}

// --- Отчётность ---

export function handleSummary(data) {
  return generateSummary(data, {
    reportName: 'Example Auth Test',
    env: env.name,
    requireScenarioChecks: true,
    scenarios: [
      {
        name: 'GET /api/v1/data — Получение данных',
        suite: 'API Tests',
        subSuite: 'data',
      },
      {
        name: 'POST /api/v1/records — Создание записи',
        suite: 'API Tests',
        subSuite: 'records',
      },
    ],
  });
}
