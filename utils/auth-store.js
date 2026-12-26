/**
 * Модуль управления авторизацией (опциональный).
 *
 * Два механизма:
 * 1. setup() → VU через иммутабельные данные: preAuthenticateUsers()
 * 2. Per-VU кэш с TTL: getValidSession(), handleAuthError()
 *
 * Проект реализует только функцию authorize(username, password, env) со специфичной логикой входа.
 * Фреймворк предоставляет всё остальное.
 * Пример: tests/example-auth.test.js
 */

import { isValidToken } from './base-headers.js';
import { sanitizeUrls } from './debug-log.js';

const SESSION_LIFETIME_MINUTES = 10;
const SESSION_REFRESH_THRESHOLD_MINUTES = 6;

// Per-VU кэш сессий (изолирован в каждом VU)
const vuSessionCache = new Map();

function sessionScope(env) {
  return JSON.stringify([env?.name, env?.baseUrl, env?.authUrl]);
}

function sessionState(username, scope) {
  let byUser = vuSessionCache.get(scope);
  if (!byUser) {
    byUser = new Map();
    vuSessionCache.set(scope, byUser);
  }
  let state = byUser.get(username);
  if (!state) {
    state = { session: null, allowSetup: true };
    byUser.set(username, state);
  }
  return state;
}

export function invalidateSession(username, env) {
  const state = sessionState(username, sessionScope(env));
  state.session = null;
  state.allowSetup = false;
}

/**
 * Преавторизация пользователей в setup().
 * Возвращает объект { username: { token, cookies, createdAt, scope } }.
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
  const scope = sessionScope(env);
  let failCount = 0;
  let lastError = '';

  for (let i = 0; i < users.length; i++) {
    const user = users[i];
    try {
      const result = authorizeFn(user.username, user.password, env);
      sessions[user.username] = createSession(result, scope);
    } catch (e) {
      failCount++;
      lastError = errorMessage(e, user.password);
      console.error(`Failed to pre-authenticate users[${i}]: ${lastError}`);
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
  const scope = sessionScope(env);
  const state = sessionState(username, scope);
  const cached = state.session;
  if (isValidSession(cached) && !isSessionExpiring(cached.createdAt)) {
    return cached;
  }

  const candidate =
    typeof username === 'string' &&
    state.allowSetup &&
    setupSessions &&
    Object.prototype.hasOwnProperty.call(setupSessions, username)
      ? setupSessions[username]
      : null;
  const setupSession = candidate?.scope === undefined || candidate.scope === scope ? candidate : null;
  if (isValidSession(setupSession) && !isSessionExpiring(setupSession.createdAt)) {
    state.session = setupSession;
    return setupSession;
  }

  // Refresh
  try {
    const result = authorizeFn(username, password, env);
    state.session = createSession(result, scope);
    return state.session;
  } catch (e) {
    console.error(`Session refresh failed: ${errorMessage(e, password)}`);
    if (isValidSession(cached) && !isSessionExpired(cached.createdAt)) return cached;
    if (isValidSession(setupSession) && !isSessionExpired(setupSession.createdAt)) {
      state.session = setupSession;
      return setupSession;
    }
    return null;
  }
}

const MAX_COOKIE_AGE = 2147483647;

export function applySessionCookies(session, jar, sourceUrl) {
  if (!session || !session.cookies || !jar || typeof sourceUrl !== 'string' || !sourceUrl) return;

  for (const name of Object.keys(session.cookies)) {
    const cookies = session.cookies[name];
    if (!Array.isArray(cookies)) continue;

    for (const cookie of cookies) {
      if (!cookie || cookie.value === undefined || cookie.value === null) continue;
      const options = {};
      for (const field of ['domain', 'path', 'secure', 'http_only']) {
        if (cookie[field] !== undefined) options[field] = cookie[field];
      }
      if (cookie.max_age === -Infinity) {
        options.max_age = -1;
      } else if (typeof cookie.max_age === 'number' && Number.isFinite(cookie.max_age)) {
        if (cookie.max_age > 0) {
          const wholeMaxAge = Math.min(Math.floor(cookie.max_age), MAX_COOKIE_AGE);
          const ageMs = Number.isFinite(session.createdAt) ? Math.max(0, Date.now() - session.createdAt) : 0;
          const remaining = Math.floor((wholeMaxAge * 1000 - ageMs) / 1000);
          options.max_age = remaining > 0 ? remaining : -1;
        } else if (cookie.max_age < 0) {
          options.max_age = Math.max(Math.floor(cookie.max_age), -MAX_COOKIE_AGE);
        } else {
          options.max_age = 0;
        }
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
      jar.set(sourceUrl, cookie.name || name, String(cookie.value), options);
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

  invalidateSession(username, env);
  return getValidSession(username, null, env, authorizeFn, password);
}

function validatePreAuthInput(users, authorizeFn) {
  if (!Array.isArray(users) || users.length === 0) {
    throw new Error('preAuthenticateUsers: invalid users');
  }
  validateAuthorizeFn(authorizeFn);

  const usernames = new Set();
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
    if (usernames.has(user.username)) {
      throw new Error(`preAuthenticateUsers: duplicate users[${i}].username`);
    }
    usernames.add(user.username);
  }
}

function createSession(result, scope) {
  if (!result || !isValidToken(result.token)) {
    throw new Error('authorizeFn: invalid result.token');
  }
  return {
    token: result.token,
    cookies: copyCookies(result.cookies),
    createdAt: Date.now(),
    scope,
  };
}

function copyCookies(cookies) {
  if (!cookies || typeof cookies !== 'object' || Array.isArray(cookies)) return null;
  const copy = Object.create(null);
  for (const name of Object.keys(cookies)) {
    const entries = cookies[name];
    if (Array.isArray(entries)) {
      copy[name] = entries.map((cookie) => Object.assign({}, cookie));
    }
  }
  return copy;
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

function passwordVariants(password) {
  if (typeof password !== 'string' || !password) return [];
  const variants = new Set([password]);
  try {
    const encoded = encodeURIComponent(password);
    const escapeChar = (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase();
    const rfc3986 = encoded.replace(/[!'()*]/g, escapeChar);
    variants.add(encoded);
    variants.add(encoded.replace(/%20/g, '+'));
    variants.add(rfc3986);
    variants.add(rfc3986.replace(/%20/g, '+'));
    variants.add(encoded.replace(/[!'()~]/g, escapeChar).replace(/%20/g, '+'));
  } catch (_) {}
  try {
    variants.add(JSON.stringify(password).slice(1, -1));
  } catch (_) {}
  return Array.from(variants).sort((a, b) => b.length - a.length);
}

function normalizeEscapes(text) {
  return text.replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase());
}

function errorMessage(value, password) {
  try {
    const raw = value && typeof value.message === 'string' ? value.message : String(value);
    let masked = normalizeEscapes(raw);
    for (const variant of passwordVariants(password)) {
      masked = masked.split(normalizeEscapes(variant)).join('[REDACTED]');
    }
    const sanitized = sanitizeUrls(masked);
    if (
      sanitized.includes('[REDACTED]') ||
      /password|secret|api[-_]?key|token["']?\s*[=:]|(?:bearer|basic)\s|cookie|authorization/i.test(sanitized)
    ) {
      return '[REDACTED]';
    }
    return sanitized;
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
