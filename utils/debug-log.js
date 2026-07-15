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

  const prefix = `[DEBUG] ${sanitizeUrls(message)}`;
  const output = limit(data === undefined ? prefix : `${prefix} ${serialize(data)}`);
  console.log(output);
  return output;
}

const MAX_DEPTH = 5;
const MAX_ITEMS = 100;
const MAX_STRING_LENGTH = 512;
const MAX_OUTPUT_LENGTH = 4096;
const SENSITIVE_KEY = /token|authorization|password|secret|cookie|set-cookie|body/i;

function serialize(value) {
  try {
    const state = { seen: [], items: 0 };
    return JSON.stringify(sanitize(value, '', 0, state));
  } catch (e) {
    return '"[UNSERIALIZABLE]"';
  }
}

const HIERARCHICAL_URL = /((?:https?|wss?):\/\/|\/\/)([^\s"'`<>]*)/gi;
const SCHEMELESS_USERINFO = /(^|[\s"'`(<>{}\[\],;=|&])[^\s"'`<>:@/]+:[^\s"'`<>@/]+@(?=[^\s"'`<>/?#]+(?:\/|[?#]|$))/g;
const URL_SUFFIX = /(^|[\s"'`(<>{}\[\],;=:|&])([^\s"'`<>?#]*)([?#][^\s"'`<>]+)/g;

function sanitizeUrls(value, stripSuffix) {
  try {
    let text = String(value);
    if (stripSuffix) {
      const suffix = text.search(/[?#]/);
      if (suffix !== -1) text = text.slice(0, suffix);
    }
    text = text.replace(HIERARCHICAL_URL, function (_, prefix, reference) {
      const suffix = reference.search(/[?#]/);
      const safeReference = suffix === -1 ? reference : reference.slice(0, suffix);
      const slash = safeReference.indexOf('/');
      const authority = slash === -1 ? safeReference : safeReference.slice(0, slash);
      const path = slash === -1 ? '' : safeReference.slice(slash);
      const at = authority.lastIndexOf('@');
      return prefix + (at === -1 ? authority : authority.slice(at + 1)) + path;
    });
    text = text.replace(SCHEMELESS_USERINFO, '$1');
    return text.replace(URL_SUFFIX, function (match, boundary, reference, suffix) {
      const looksLikeUrl =
        reference.indexOf('/') !== -1 ||
        reference.indexOf('.') !== -1 ||
        reference.indexOf(':') !== -1 ||
        reference.endsWith('=') ||
        (suffix[0] === '?' && suffix.indexOf('=') !== -1) ||
        (reference === '' && boundary.trim() !== '');
      return looksLikeUrl ? boundary + reference : match;
    });
  } catch (e) {
    return '[UNREADABLE]';
  }
}

function limit(value) {
  const marker = '...[TRUNCATED]';
  return value.length <= MAX_OUTPUT_LENGTH
    ? value
    : `${value.slice(0, MAX_OUTPUT_LENGTH - marker.length)}${marker}`;
}

function sanitize(value, key, depth, state) {
  if (SENSITIVE_KEY.test(key)) return '[REDACTED]';
  if (key.toLowerCase().endsWith('url') && typeof value === 'string') {
    return sanitizeUrls(value, true);
  }
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const sanitized = sanitizeUrls(value);
    return sanitized.length <= MAX_STRING_LENGTH
      ? sanitized
      : `${sanitized.slice(0, MAX_STRING_LENGTH)}...[TRUNCATED]`;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : `[${String(value)}]`;
  if (typeof value === 'bigint') return `[BigInt: ${String(value)}]`;
  if (typeof value !== 'object') return `[${typeof value}]`;
  if (depth >= MAX_DEPTH) return '[MAX_DEPTH]';
  if (state.seen.indexOf(value) !== -1) return '[CIRCULAR]';

  state.seen.push(value);
  try {
    const result = Array.isArray(value) ? [] : {};
    for (const childKey in value) {
      if (state.items++ >= MAX_ITEMS) {
        if (Array.isArray(result)) result.push('[MAX_ITEMS]');
        else result.__truncated__ = '[MAX_ITEMS]';
        break;
      }
      if (!Object.prototype.hasOwnProperty.call(value, childKey)) continue;
      try {
        const child = sanitize(value[childKey], childKey, depth + 1, state);
        if (Array.isArray(result)) result.push(child);
        else result[childKey] = child;
      } catch (e) {
        if (Array.isArray(result)) result.push('[UNREADABLE]');
        else result[childKey] = '[UNREADABLE]';
      }
    }
    state.seen.pop();
    return result;
  } catch (e) {
    state.seen.pop();
    return '[UNREADABLE]';
  }
}
