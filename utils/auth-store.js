/**
 * Модуль управления авторизацией (опциональный).
 *
 * Два механизма:
 * 1. setup() → VU через иммутабельные данные: preAuthenticateUsers()
 * 2. Per-VU кэш с TTL: getValidSession(), handleAuthError()
 *
 * Проект реализует только функцию authorize(username, password, env) со специфичной логикой входа.
 * Фреймворк предоставляет всё остальное.
 *
 * Использование:
 *   // В тест-файле:
 *   import { preAuthenticateUsers, getValidSession, handleAuthError } from '../utils/auth-store.js';
 *
 *   // Реализуй свою функцию авторизации:
 *   function authorize(username, password, env) {
 *     const res = http.post(`${env.authUrl}/login`, JSON.stringify({ username, password }));
 *     return { token: res.json('access_token'), cookies: res.cookies };
 *   }
 */

// Настраиваемые константы
const SESSION_LIFETIME_MINUTES = 10;
const SESSION_REFRESH_THRESHOLD_MINUTES = 6;

// Per-VU кэш сессий (изолирован в каждом VU)
const vuSessionCache = new Map();

/**
 * Преавторизация пользователей в setup().
 * Возвращает объект { username: { token, cookies, createdAt } }.
 * k6 передаёт результат в каждый VU как аргумент default function(data).
 *
 * @param {object} env - Конфигурация окружения (из getEnvironment())
 * @param {Array} users - Массив пользователей [{ username, password }, ...]
 * @param {Function} authorizeFn - Функция авторизации: (username, password, env) => { token, cookies }
 * @returns {object} Объект сессий по username
 */
export function preAuthenticateUsers(env, users, authorizeFn) {
  const sessions = {};
  let failCount = 0;

  for (let i = 0; i < users.length; i++) {
    const user = users[i];
    try {
      const result = authorizeFn(user.username, user.password, env);
      sessions[user.username] = {
        token: result.token,
        cookies: result.cookies || null,
        createdAt: Date.now(),
      };
      console.log(`Pre-authenticated: ${user.username}`);
    } catch (e) {
      failCount++;
      console.error(`Failed to pre-authenticate ${user.username}: ${e.message}`);
    }
  }

  if (failCount > 0) {
    if (failCount === users.length) {
      console.error(`WARNING: All ${failCount} pre-authentication attempts failed. VUs will attempt individual auth.`);
    } else {
      console.warn(`WARNING: ${failCount}/${users.length} pre-authentication attempts failed. Affected VUs will attempt individual auth.`);
    }
  }

  return sessions;
}

/**
 * Получает валидную сессию для пользователя.
 * Проверяет TTL, при необходимости делает refresh.
 *
 * @param {string} username - Имя пользователя
 * @param {object} setupSessions - Сессии из setup() (data.sessions)
 * @param {object} env - Конфигурация окружения
 * @param {Function} authorizeFn - Функция авторизации для refresh
 * @param {string} password - Пароль пользователя
 * @returns {object} Валидная сессия { token, cookies }
 */
export function getValidSession(username, setupSessions, env, authorizeFn, password) {
  setupSessions = setupSessions || {};

  // Проверяем per-VU кэш (пропускаем пустые fallback-сессии)
  const cached = vuSessionCache.get(username);
  if (cached && cached.token && !isSessionExpiring(cached.createdAt)) {
    return cached;
  }

  // Проверяем сессию из setup() (пропускаем жёстко истёкшие)
  const setupSession = setupSessions[username];
  if (setupSession && !isSessionExpiring(setupSession.createdAt)) {
    vuSessionCache.set(username, setupSession);
    return setupSession;
  }

  // Refresh
  try {
    const result = authorizeFn(username, password, env);
    const newSession = {
      token: result.token,
      cookies: result.cookies || null,
      createdAt: Date.now(),
    };
    vuSessionCache.set(username, newSession);
    return newSession;
  } catch (e) {
    console.error(`Session refresh failed for ${username}: ${e.message}`);
    // Возвращаем устаревшую сессию, если есть и не истекла полностью
    var fallback = cached || setupSession;
    if (fallback && !isSessionExpired(fallback.createdAt)) return fallback;
    // Пустой fallback — не кэшируем, чтобы retry происходил на каждой итерации
    console.warn(`No valid session for ${username} — using empty fallback. Requests will likely fail.`);
    return { token: '', cookies: null, createdAt: 0 };
  }
}

/**
 * Обрабатывает ошибку авторизации (401/403).
 * Делает refresh и возвращает новую сессию.
 *
 * @param {object} res - HTTP response с ошибкой авторизации
 * @param {string} username - Имя пользователя
 * @param {string} password - Пароль пользователя
 * @param {object} env - Конфигурация окружения
 * @param {Function} authorizeFn - Функция авторизации
 * @returns {object|null} Новая сессия или null при неудаче
 */
export function handleAuthError(res, username, password, env, authorizeFn) {
  if (res.status !== 401 && res.status !== 403) {
    return null;
  }

  try {
    const result = authorizeFn(username, password, env);
    const newSession = {
      token: result.token,
      cookies: result.cookies || null,
      createdAt: Date.now(),
    };
    vuSessionCache.set(username, newSession);
    return newSession;
  } catch (e) {
    console.error(`Auth refresh failed for ${username}: ${e.message}`);
    return null;
  }
}

/**
 * Проверяет, нужно ли обновить сессию (мягкий порог).
 */
function isSessionExpiring(createdAt) {
  const ageMinutes = (Date.now() - createdAt) / 1000 / 60;
  return ageMinutes >= SESSION_REFRESH_THRESHOLD_MINUTES;
}

/**
 * Проверяет, истекла ли сессия полностью (жёсткий порог).
 */
function isSessionExpired(createdAt) {
  const ageMinutes = (Date.now() - createdAt) / 1000 / 60;
  return ageMinutes >= SESSION_LIFETIME_MINUTES;
}
