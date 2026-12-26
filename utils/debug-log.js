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
const SENSITIVE_KEY = /token|authorization|password|secret|cookie|body|api[-_]?key/i;

function serialize(value) {
  try {
    const state = { seen: [], items: 0 };
    return JSON.stringify(sanitize(value, '', 0, state));
  } catch (e) {
    return '"[UNSERIALIZABLE]"';
  }
}

const SCHEMELESS_USERINFO = /(^|[\s"'`(<>{}\[\],;=|&])[^\s"'`<>:@/=]+:[^\s"'`<>@/]+@(?=[^\s"'`<>/?#]+(?:\/|[?#]|$))/g;
const TRAILING_DELIMITERS = /[\])}"'`,;:]+$/;

function stripQueryFragment(part) {
  const index = part.search(/[?#]/);
  return index === -1 ? part : part.slice(0, index);
}

function sanitizeAuthority(reference) {
  const base = stripQueryFragment(reference);
  const slash = base.indexOf('/');
  const authority = slash < 0 ? base : base.slice(0, slash);
  const at = authority.lastIndexOf('@');
  if (at >= 0) return base.slice(at + 1);
  if (slash >= 0 || base === reference || !authority.includes(':')) return base;
  if (/^(?:\[[^\]]+\]|[^:]+)(?::\d*)?$/.test(authority)) return base;

  const userInfo = /^[^:@/]+:[^@/]*?[?#][^@/?#=&]*@/.exec(reference);
  if (!userInfo) return '[REDACTED]';
  const target = stripQueryFragment(reference.slice(userInfo[0].length));
  return /^[^/?#@\s]+(?:\/|$)/.test(target) ? target : '[REDACTED]';
}

function sanitizeToken(token, urlField) {
  const suffix = token.search(/[?#]/);
  const end = suffix < 0 ? token.length : suffix;
  const first = token.indexOf('//');
  if (first < 0 || first >= end) {
    if (suffix < 0) return token;
    const prefix = token.slice(0, end);
    if (!urlField && !/[/:.]/.test(prefix) && !prefix.endsWith('=') &&
        !(token[end] === '?' && token.indexOf('=', end) >= 0)) return token;
    return prefix + trailingDelimiters(token, suffix);
  }

  let pos = first + 2;
  const parts = [token.slice(0, pos)];
  while (pos < token.length) {
    const next = token.indexOf('//', pos);
    if (next < 0 || next >= end) {
      parts.push(sanitizeAuthority(token.slice(pos)));
      break;
    }
    parts.push(sanitizeAuthority(token.slice(pos, next)), '//');
    pos = next + 2;
  }
  if (suffix >= 0) parts.push(trailingDelimiters(token, suffix));
  return parts.join('');
}

function trailingDelimiters(token, suffix) {
  const match = TRAILING_DELIMITERS.exec(token.slice(suffix + 1));
  return match ? match[0] : '';
}

export function sanitizeUrls(value, stripSuffix) {
  try {
    const text = String(value);
    if (text.length > MAX_OUTPUT_LENGTH) return '[TRUNCATED]';
    const clean = text.replace(/[^\s<>]+/g, (token) => sanitizeToken(token, stripSuffix));
    return clean.includes('@') ? clean.replace(SCHEMELESS_USERINFO, '$1') : clean;
  } catch (e) {
    return '[UNREADABLE]';
  }
}

function truncateString(value) {
  return value.length <= MAX_STRING_LENGTH
    ? value
    : `${value.slice(0, MAX_STRING_LENGTH)}...[TRUNCATED]`;
}

function limit(value) {
  const marker = '...[TRUNCATED]';
  return value.length <= MAX_OUTPUT_LENGTH
    ? value
    : `${value.slice(0, MAX_OUTPUT_LENGTH - marker.length)}${marker}`;
}

function sanitize(value, key, depth, state) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    return truncateString(sanitizeUrls(value, key.toLowerCase().endsWith('url')));
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : `[${String(value)}]`;
  if (typeof value === 'bigint') return `[BigInt: ${String(value)}]`;
  if (typeof value !== 'object') return `[${typeof value}]`;
  if (depth >= MAX_DEPTH) return '[MAX_DEPTH]';
  if (state.seen.indexOf(value) !== -1) return '[CIRCULAR]';

  state.seen.push(value);
  try {
    const result = Array.isArray(value) ? [] : Object.create(null);
    for (const childKey in value) {
      if (state.items++ >= MAX_ITEMS) {
        if (Array.isArray(result)) result.push('[MAX_ITEMS]');
        else result.__truncated__ = '[MAX_ITEMS]';
        break;
      }
      if (!Object.prototype.hasOwnProperty.call(value, childKey)) continue;
      let outputKey = truncateString(sanitizeUrls(childKey));
      let child;
      try {
        child = SENSITIVE_KEY.test(childKey)
          ? '[REDACTED]'
          : sanitize(value[childKey], childKey, depth + 1, state);
      } catch (e) {
        child = '[UNREADABLE]';
      }
      if (Array.isArray(result)) {
        result.push(child);
      } else {
        if (outputKey === '__truncated__' || outputKey in result) {
          let suffix = 1;
          while (`${outputKey}#${suffix}` in result) suffix++;
          outputKey = `${outputKey}#${suffix}`;
        }
        result[outputKey] = child;
      }
    }
    state.seen.pop();
    return result;
  } catch (e) {
    state.seen.pop();
    return '[UNREADABLE]';
  }
}
