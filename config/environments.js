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

/**
 * Возвращает конфигурацию окружения.
 * __ENV.ENV выбирает окружение (по умолчанию 'dev').
 * __ENV.BASE_URL / __ENV.AUTH_URL перезаписывают отдельные поля.
 */
export function getEnvironment() {
  const envName = __ENV.ENV || 'dev';
  const config = environments[envName];

  if (!config) {
    throw new Error(
      `Unknown environment: "${envName}". Available: ${Object.keys(environments).join(', ')}`
    );
  }

  return {
    name: config.name,
    baseUrl: __ENV.BASE_URL || config.baseUrl,
    authUrl: __ENV.AUTH_URL || config.authUrl,
  };
}

export default environments;
