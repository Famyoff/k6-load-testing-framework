/**
 * Конфигурация окружений.
 *
 * Использование:
 *   import { getEnvironment } from '../config/environments.js';
 *   const env = getEnvironment();
 *
 * CLI перезапись:
 *   k6 run --env ENV=test --env BASE_URL=https://custom.api.com tests/my-test.js
 */

const environments = {
  dev: {
    name: 'dev',
    baseUrl: 'https://dev.api.example.com',
    authUrl: 'https://dev.auth.example.com',
  },
  test: {
    name: 'test',
    baseUrl: 'https://test.api.example.com',
    authUrl: 'https://test.auth.example.com',
  },
};

const baseUrlPattern = /^https?:\/\/(\[[^\]]+\]|[^\[\]:/@\s\\?#"<>`;,'|{}^]{1,255})(?::(\d+))?(?:\/.*)?$/i;

function isValidIpv4(value) {
  const parts = value.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function isValidIpv6(bracketed) {
  const raw = bracketed.slice(1, -1);
  if (!raw || raw.includes(':::')) return false;
  const halves = raw.split('::');
  if (halves.length > 2) return false;
  const compressed = halves.length === 2;
  let groupCount = 0;

  for (let h = 0; h < halves.length; h++) {
    if (halves[h] === '') continue;
    const parts = halves[h].split(':');
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isLast = h === halves.length - 1 && i === parts.length - 1;
      if (isLast && part.includes('.')) {
        if (!isValidIpv4(part)) return false;
        groupCount += 2;
      } else if (/^[0-9a-fA-F]{1,4}$/.test(part)) {
        groupCount += 1;
      } else {
        return false;
      }
    }
  }
  return compressed ? groupCount < 8 : groupCount === 8;
}

function isValidHost(host) {
  if (host.startsWith('[')) return isValidIpv6(host);
  if (host.includes('..') || host.includes('%') || host.startsWith('.')) return false;
  const labels = host.replace(/\.$/, '').split('.');
  return labels.every((label) => label.length > 0 && !label.startsWith('-') && !label.endsWith('-'));
}

function endpointUrl(name, fallback) {
  const value = __ENV[name] ?? fallback;
  if (name === 'AUTH_URL' && value === undefined) return undefined;
  const match = typeof value === 'string' ? baseUrlPattern.exec(value) : null;
  const host = match ? match[1] : '';
  const port = match && match[2] ? Number(match[2]) : undefined;
  if (
    !match ||
    !isValidHost(host) ||
    /[\s\x00-\x1f\x7f\\?#]/.test(value) ||
    /%(?![0-9a-fA-F]{2})/.test(value) ||
    port === 0 ||
    port > 65535
  ) {
    throw new Error(
      `Invalid ${name}: expected an HTTP(S) base URL without credentials, query or fragment.`
    );
  }
  return value.replace(/\/+$/, '');
}

export function requireTarget(name, url) {
  if (
    typeof url !== 'string' ||
    !url.trim() ||
    /^https?:\/\/(?:[^/@]+@)?(?:[^/@]+\.)?example\.com\.*(?::\d+)?(?:[/?#]|$)/i.test(url.trim())
  ) {
    throw new Error(`Set ${name} to the actual test endpoint.`);
  }
}

/**
 * Возвращает конфигурацию окружения.
 * __ENV.ENV выбирает окружение (по умолчанию 'dev').
 * __ENV.BASE_URL / __ENV.AUTH_URL перезаписывают отдельные поля.
 */
export function getEnvironment() {
  const envName = __ENV.ENV ?? 'dev';
  if (typeof envName !== 'string' || !Object.prototype.hasOwnProperty.call(environments, envName)) {
    throw new Error(
      `Unknown environment: "${envName}". Available: ${Object.keys(environments).join(', ')}`
    );
  }

  const config = environments[envName];
  return {
    name: config.name,
    baseUrl: endpointUrl('BASE_URL', config.baseUrl),
    authUrl: endpointUrl('AUTH_URL', config.authUrl),
  };
}

export default environments;
