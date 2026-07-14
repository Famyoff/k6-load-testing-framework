/**
 * Профили нагрузки.
 *
 * Использование:
 *   import { getK6OptionsWithEnv } from '../config/profiles.js';
 *   export const options = getK6OptionsWithEnv('load');
 *
 * CLI перезапись (только для простых профилей):
 *   k6 run --env PROFILE=load --env VUS=50 --env DURATION=10m tests/my-test.js
 */

const profiles = {
  smoke: {
    vus: 1,
    duration: '30s',
  },

  load: {
    vus: 10,
    duration: '5m',
  },

  stress: {
    stages: [
      { duration: '2m', target: 10 },
      { duration: '5m', target: 50 },
      { duration: '2m', target: 100 },
      { duration: '5m', target: 100 },
      { duration: '2m', target: 0 },
    ],
  },

  spike: {
    stages: [
      { duration: '30s', target: 1 },
      { duration: '10s', target: 100 },
      { duration: '1m', target: 100 },
      { duration: '10s', target: 1 },
      { duration: '30s', target: 1 },
    ],
  },

  soak: {
    vus: 10,
    duration: '30m',
  },

  constantRate: {
    scenarios: {
      constant_request_rate: {
        executor: 'constant-arrival-rate',
        rate: 10,
        timeUnit: '1s',
        duration: '5m',
        preAllocatedVUs: 10,
        maxVUs: 50,
      },
    },
  },
};

function parsePositiveInteger(name) {
  const value = __ENV[name];
  const parsed = Number(value);

  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid ${name} value: "${value}". Must be a positive safe integer.`);
  }

  return parsed;
}

/**
 * Возвращает k6 options для указанного профиля.
 *
 * Простые профили (vus+duration): поддерживают перезапись через __ENV.VUS, __ENV.DURATION, __ENV.ITERATIONS.
 * Сложные профили (stages/scenarios): CLI-перезапись не применяется.
 *
 * @param {string} [profileName] - Имя профиля. По умолчанию __ENV.PROFILE или 'smoke'.
 * @returns {object} k6 options
 */
export function getK6OptionsWithEnv(profileName) {
  const name = profileName || __ENV.PROFILE || 'smoke';
  const profile = profiles[name];

  if (!profile) {
    throw new Error(
      `Unknown profile: "${name}". Available: ${Object.keys(profiles).join(', ')}`
    );
  }

  const opts = Object.assign({}, profile);

  // CLI-перезапись только для простых профилей (vus + duration)
  if (opts.vus !== undefined && !opts.stages && !opts.scenarios) {
    if (__ENV.VUS !== undefined) {
      opts.vus = parsePositiveInteger('VUS');
    }
    if (__ENV.DURATION !== undefined) {
      const duration = __ENV.DURATION;
      if (
        !/^\d+(\.\d+)?(ms|s|m|h|d)(\d+(\.\d+)?(ms|s|m|h|d))*$/.test(duration) ||
        !/[1-9]/.test(duration)
      ) {
        throw new Error(
          `Invalid DURATION value: "${duration}". Expected a positive k6 duration: 30s, 5m, 1h30m, 500ms, etc.`
        );
      }
      opts.duration = duration;
    }
    if (__ENV.ITERATIONS !== undefined) {
      opts.iterations = parsePositiveInteger('ITERATIONS');
      delete opts.duration;
    }
  }

  return opts;
}

export default profiles;
