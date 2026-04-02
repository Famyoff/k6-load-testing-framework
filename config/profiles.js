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
    if (__ENV.VUS) {
      var parsedVUs = parseInt(__ENV.VUS, 10);
      if (isNaN(parsedVUs) || parsedVUs <= 0) {
        throw new Error(`Invalid VUS value: "${__ENV.VUS}". Must be a positive integer.`);
      }
      opts.vus = parsedVUs;
    }
    if (__ENV.DURATION) {
      if (!/^\d+(\.\d+)?(ms|s|m|h|d)(\d+(\.\d+)?(ms|s|m|h|d))*$/.test(__ENV.DURATION)) {
        throw new Error(
          `Invalid DURATION value: "${__ENV.DURATION}". Expected k6 duration format: 30s, 5m, 1h30m, 500ms, etc.`
        );
      }
      opts.duration = __ENV.DURATION;
    }
    if (__ENV.ITERATIONS) {
      var parsedIter = parseInt(__ENV.ITERATIONS, 10);
      if (isNaN(parsedIter) || parsedIter <= 0) {
        throw new Error(`Invalid ITERATIONS value: "${__ENV.ITERATIONS}". Must be a positive integer.`);
      }
      opts.iterations = parsedIter;
      delete opts.duration;
    }
  }

  return opts;
}

export default profiles;
