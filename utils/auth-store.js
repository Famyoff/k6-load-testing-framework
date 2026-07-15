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
  validatePreAuthInput(users, authorizeFn);

  const sessions = Object.create(null);
  let failCount = 0;
  let lastError = '';

  for (let i = 0; i < users.length; i++) {
    const user = users[i];
    try {
      const result = authorizeFn(user.username, user.password, env);
      sessions[user.username] = createSession(result);
      console.log(`Pre-authenticated: ${user.username}`);
    } catch (e) {
      failCount++;
      lastError = errorMessage(e);
      console.error(`Failed to pre-authenticate ${user.username}: ${lastError}`);
    }
  }

  if (failCount > 0) {
    if (failCount === users.length) {
      throw new Error(`preAuthenticateUsers: all ${failCount} authentication attempts failed: ${lastError}`);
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
 * @returns {object|null} Валидная сессия { token, cookies } или null
 */
export function getValidSession(username, setupSessions, env, authorizeFn, password) {
  validateAuthorizeFn(authorizeFn);
  setupSessions = setupSessions || {};

  // Проверяем per-VU кэш (пропускаем пустые fallback-сессии)
  const cached = vuSessionCache.get(username);
  if (isValidSession(cached) && !isSessionExpiring(cached.createdAt)) {
    return cached;
  }

  // Проверяем сессию из setup() (пропускаем жёстко истёкшие)
  const setupSession = Object.prototype.hasOwnProperty.call(setupSessions, username)
    ? setupSessions[username]
    : null;
  if (isValidSession(setupSession) && !isSessionExpiring(setupSession.createdAt)) {
    vuSessionCache.set(username, setupSession);
    return setupSession;
  }

  // Refresh
  try {
    const result = authorizeFn(username, password, env);
    const newSession = createSession(result);
    vuSessionCache.set(username, newSession);
    return newSession;
  } catch (e) {
    console.error(`Session refresh failed for ${username}: ${errorMessage(e)}`);
    if (isValidSession(cached) && !isSessionExpired(cached.createdAt)) return cached;
    if (isValidSession(setupSession) && !isSessionExpired(setupSession.createdAt)) {
      vuSessionCache.set(username, setupSession);
      return setupSession;
    }
    console.warn(`No valid session for ${username}.`);
    return null;
  }
}

export function applySessionCookies(session, jar, baseUrl) {
  if (!session || !session.cookies) return;

  for (const name of Object.keys(session.cookies)) {
    const cookies = session.cookies[name];
    if (!Array.isArray(cookies)) continue;

    for (const cookie of cookies) {
      if (!cookie || cookie.value === undefined) continue;
      const options = {};
      for (const field of ['domain', 'path', 'max_age', 'secure', 'http_only']) {
        if (cookie[field] !== undefined) options[field] = cookie[field];
      }
      if (
        (typeof cookie.expires === 'number' && cookie.expires > 0) ||
        typeof cookie.expires === 'string'
      ) {
        const expires = new Date(cookie.expires);
        const year = expires.getUTCFullYear();
        if (Number.isFinite(expires.getTime()) && year >= 0 && year <= 9999) {
          options.expires = expires.toUTCString();
        }
      }
      jar.set(baseUrl, cookie.name || name, cookie.value, options);
    }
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
  validateAuthorizeFn(authorizeFn);
  if (!res || (res.status !== 401 && res.status !== 403)) {
    return null;
  }

  try {
    const result = authorizeFn(username, password, env);
    const newSession = createSession(result);
    vuSessionCache.set(username, newSession);
    return newSession;
  } catch (e) {
    console.error(`Auth refresh failed for ${username}: ${errorMessage(e)}`);
    return null;
  }
}

function validatePreAuthInput(users, authorizeFn) {
  if (!Array.isArray(users) || users.length === 0) {
    throw new Error('preAuthenticateUsers: invalid users');
  }
  validateAuthorizeFn(authorizeFn);

  const usernames = [];
  for (let i = 0; i < users.length; i++) {
    const user = users[i];
    if (!user || typeof user !== 'object') {
      throw new Error(`preAuthenticateUsers: invalid users[${i}]`);
    }
    for (const field of ['username', 'password']) {
      if (typeof user[field] !== 'string' || user[field].trim() === '') {
        throw new Error(`preAuthenticateUsers: invalid users[${i}].${field}`);
      }
    }
    if (usernames.indexOf(user.username) !== -1) {
      throw new Error(`preAuthenticateUsers: duplicate users[${i}].username`);
    }
    usernames.push(user.username);
  }
}

function createSession(result) {
  if (!result || !isValidToken(result.token)) {
    throw new Error('authorizeFn: invalid result.token');
  }
  return {
    token: result.token,
    cookies: result.cookies || null,
    createdAt: Date.now(),
  };
}

function isValidSession(session) {
  return !!(
    session &&
    isValidToken(session.token) &&
    Number.isFinite(session.createdAt) &&
    session.createdAt >= 0 &&
    session.createdAt <= Date.now()
  );
}

function validateAuthorizeFn(authorizeFn) {
  if (typeof authorizeFn !== 'function') {
    throw new Error('auth-store: invalid authorizeFn');
  }
}

function isValidToken(token) {
  return typeof token === 'string' && token !== '' && !/\s/.test(token);
}

function errorMessage(value) {
  try {
    return value && typeof value.message === 'string' ? value.message : String(value);
  } catch (_) {
    return 'unknown error';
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
