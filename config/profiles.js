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

const GRACEFUL_STOP_NS = BigInt('30000000000');
const MAX_DURATION_NS = (BigInt(1) << BigInt(63)) - BigInt(1) - GRACEFUL_STOP_NS;
const MAX_FRAC_DIGITS = 15;
const UNIT_NS = {
  ms: BigInt('1000000'),
  s: BigInt('1000000000'),
  m: BigInt('60000000000'),
  h: BigInt('3600000000000'),
  d: BigInt('86400000000000'),
};

function parseSegmentNs(rawNumber, unit) {
  const dot = rawNumber.indexOf('.');
  const unitScale = UNIT_NS[unit];
  if (dot === -1) {
    const exact = BigInt(rawNumber) * unitScale;
    return { floor: exact, ceil: exact };
  }
  const whole = BigInt(rawNumber.slice(0, dot)) * unitScale;
  const fracRaw = rawNumber.slice(dot + 1);
  const head = fracRaw.slice(0, MAX_FRAC_DIGITS);
  const tailHasNonZero = /[1-9]/.test(fracRaw.slice(MAX_FRAC_DIGITS));
  const scale = BigInt('1' + '0'.repeat(head.length));
  const numer = BigInt(head) * unitScale;
  const quot = numer / scale;
  const rem = numer % scale;
  const floor = whole + quot;
  const ceil = rem > BigInt(0) || tailHasNonZero ? floor + BigInt(1) : floor;
  return { floor, ceil };
}

function isValidDuration(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  const segment = /(\d+(?:\.\d+)?)(ms|[smhd])/y;
  let floorNs = BigInt(0);
  let ceilNs = BigInt(0);
  while (segment.lastIndex < value.length) {
    const part = segment.exec(value);
    if (!part || (part[2] === 'd' && (part.index !== 0 || part[1].includes('.')))) return false;
    const parsed = parseSegmentNs(part[1], part[2]);
    floorNs += parsed.floor;
    ceilNs += parsed.ceil;
    if (ceilNs > MAX_DURATION_NS) return false;
  }
  return floorNs > BigInt(0);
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
  const name = profileName ?? __ENV.PROFILE ?? 'smoke';
  if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(profiles, name)) {
    throw new Error(
      `Unknown profile: "${name}". Available: ${Object.keys(profiles).join(', ')}`
    );
  }

  const opts = JSON.parse(JSON.stringify(profiles[name]));

  // CLI-перезапись только для простых профилей (vus + duration)
  if (opts.vus !== undefined && !opts.stages && !opts.scenarios) {
    if (__ENV.VUS !== undefined) {
      opts.vus = parsePositiveInteger('VUS');
    }
    if (__ENV.DURATION !== undefined) {
      const duration = __ENV.DURATION;
      if (!isValidDuration(duration)) {
        throw new Error(
          `Invalid DURATION value: "${duration}". Expected a positive k6 duration: 30s, 5m, 1h30m, 1500ms, etc.`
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
