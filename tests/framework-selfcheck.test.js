import { check } from 'k6';
import http from 'k6/http';
import { Rate, Trend } from 'k6/metrics';
import { generateSummary } from '../utils/handle-summary.js';
import { getK6OptionsWithEnv } from '../config/profiles.js';
import { getBaseHeaders } from '../utils/base-headers.js';
import {
  applySessionCookies,
  preAuthenticateUsers,
  getValidSession,
  handleAuthError,
} from '../utils/auth-store.js';
import { debugLog } from '../utils/debug-log.js';
import { healthcheck, isHealthyStatus } from '../utils/healthcheck.js';

const selfcheckCase = __ENV.SELFCHECK_CASE || 'pass';
const selfcheckCases = [
  'pass',
  'failed-check',
  'failed-threshold',
  'prefix-isolation',
  'invalid-config',
  'auth-refresh-failure',
];
if (selfcheckCases.indexOf(selfcheckCase) === -1) {
  throw new Error(`Unknown SELFCHECK_CASE: ${selfcheckCase}`);
}

export const options = {
  vus: 1,
  iterations: 1,
  thresholds:
    selfcheckCase === 'pass' ||
    selfcheckCase === 'failed-check' ||
    selfcheckCase === 'auth-refresh-failure'
      ? { checks: ['rate==1'] }
      : selfcheckCase === 'failed-threshold'
        ? { selfcheck_threshold: ['avg<1'] }
        : {},
};

const scenarios = [{ name: 'GET /api/ok — self-check', suite: 'Self-check' }];
const authScenarios = [{ name: 'AUTH /session — available session', suite: 'Self-check' }];
const prefixScenarios = [
  { name: 'GET /api/data — exact prefix', suite: 'Self-check' },
  { name: 'GET /api/data/extra — longer prefix', suite: 'Self-check' },
  { name: 'GET /api/data:archive — colon boundary', suite: 'Self-check' },
];
const runtimeScenarios =
  selfcheckCase === 'prefix-isolation' || selfcheckCase === 'failed-threshold'
    ? prefixScenarios
    : selfcheckCase === 'auth-refresh-failure'
      ? authScenarios
      : scenarios;
const ignoredChecksMetric = new Rate('checks_custom');
const thresholdMetric = new Trend('selfcheck_threshold');

// Synthetic only for unreachable validation/no-op branches; runtime evidence uses handleSummary(data).
const syntheticData = {
  state: { testRunDurationMs: 5000 },
  metrics: {
    checks: { type: 'rate', values: { rate: 1, passes: 1, fails: 0 } },
    iterations: { type: 'counter', values: { count: 1, rate: 1 } },
    http_req_duration: {
      type: 'trend',
      values: { avg: 10, 'p(90)': 20, 'p(95)': 30 },
    },
  },
  root_group: {
    checks: [{ name: 'GET /api/ok: status 200', passes: 1, fails: 0 }],
    groups: [],
  },
};

function assert(condition, message) {
  if (!condition) throw new Error(`SELFCHECK FAILED: ${message}`);
}

function assertError(callback, path) {
  let error;
  try {
    callback();
  } catch (caught) {
    error = caught;
  }
  assert(error, `${path} accepted`);
  assert(error.message.indexOf(path) !== -1, `${path} error does not name the field`);
  return error;
}

function validateDebugAndHealthBoundaries() {
  const previousDebug = __ENV.DEBUG;
  let reads = 0;
  const unreadable = {};
  Object.defineProperty(unreadable, 'value', {
    enumerable: true,
    get() {
      reads++;
      throw new Error('getter must not run');
    },
  });

  delete __ENV.DEBUG;
  debugLog('disabled', unreadable);
  assert(reads === 0, 'default DEBUG serialized payload');
  __ENV.DEBUG = 'false';
  debugLog('disabled', unreadable);
  assert(reads === 0, 'DEBUG=false serialized payload');
  __ENV.DEBUG = 'true';

  const cyclic = {
    url: 'https://url-user:url-password@example.test/path?query-value#fragment-value',
    opaqueUrl: 'urn:opaque?opaque-query#opaque-fragment',
    Authorization: 'bearer-secret',
    accessToken: 'token-secret',
    clientSecret: 'client-secret',
    'Set-Cookie': 'set-cookie-secret',
    nested: {
      password: 'password-secret',
      cookieValue: 'cookie-secret',
      body: 'response-body-secret',
    },
    bigint: BigInt(42),
    unreadable,
    large: 'x'.repeat(10000),
  };
  cyclic.self = cyclic;
  cyclic.largeList = [];
  for (let index = 0; index < 100; index++) cyclic.largeList.push('y'.repeat(100));

  const output = debugLog('boundary', cyclic);
  assert(output.length <= 4096, 'debug output is not bounded');
  assert(output.indexOf('https://example.test/path') !== -1, 'sanitized URL is missing');
  assert(output.indexOf('urn:opaque') !== -1, 'unknown URL value changed');
  for (const value of [
    'url-user',
    'url-password',
    'query-value',
    'fragment-value',
    'opaque-query',
    'opaque-fragment',
    'bearer-secret',
    'token-secret',
    'client-secret',
    'set-cookie-secret',
    'password-secret',
    'cookie-secret',
    'response-body-secret',
  ]) {
    assert(output.indexOf(value) === -1, `debug output leaked ${value}`);
  }
  for (const marker of [
    '[REDACTED]',
    '[CIRCULAR]',
    '[BigInt: 42]',
    '[UNREADABLE]',
    '[TRUNCATED]',
  ]) {
    assert(output.indexOf(marker) !== -1, `debug output is missing ${marker}`);
  }

  const urlCases = [
    ['http=(http://http-user:http-password@example.test/path?http-query#http-fragment)', 'http://example.test/path'],
    ['https="https://https-user:https-password@example.test/path?https-query#https-fragment"', 'https://example.test/path'],
    ['credentials=https://credential-user:credential-password@example.test/path', 'https://example.test/path'],
    ['ws:[ws://ws-user:ws-password@example.test/socket?ws-query#ws-fragment]', 'ws://example.test/socket'],
    ["wss='wss://wss-user:wss-password@example.test/socket?wss-query#wss-fragment'", 'wss://example.test/socket'],
    ['protocol|//protocol-user:protocol-password@example.test/path?protocol-query#protocol-fragment,', '//example.test/path'],
    ['root&/root/path?root-query#root-fragment;', '/root/path'],
    ['path=relative/path?path-query#path-fragment,', 'relative/path'],
    ['dot=(../relative/path?dot-query#dot-fragment)', '../relative/path'],
    ['dotted|api.example.com/path?dotted-query#dotted-fragment,', 'api.example.com/path'],
    ['dotted-amp&edge.example.org?amp-query#amp-fragment;', 'edge.example.org'],
    ['ipv4=127.0.0.1:8080/path?ipv4-query#ipv4-fragment', '127.0.0.1:8080/path'],
    ['localhost=localhost:8080/path?local-query#local-fragment', 'localhost:8080/path'],
    ['unicode=сервис.рф/path?unicode-query#unicode-fragment', 'сервис.рф/path'],
    ['userinfo=user:password@api.example.com/path?userinfo-query', 'api.example.com/path'],
    ['query=?query-only#query-fragment', 'query='],
  ];
  for (const [input, expected] of urlCases) {
    const sanitized = debugLog(`url-case ${input}`);
    assert(sanitized.indexOf(expected) !== -1, `URL reference changed: ${input}`);
    for (const marker of ['-user', '-password', '-query', '-fragment', 'query-only']) {
      assert(sanitized.indexOf(marker) === -1, `URL reference leaked ${marker}: ${input}`);
    }
  }
  const prose = debugLog('request failed: issue #42, retry? no');
  assert(prose.indexOf('issue #42, retry? no') !== -1, 'non-URL debug text changed');

  const sparse = [];
  sparse[10000] = 'sparse-tail';
  const sparseOutput = debugLog('sparse', sparse);
  assert(sparseOutput.indexOf('sparse-tail') !== -1, 'sparse array was expanded');

  const prototype = {};
  for (let index = 0; index <= 100; index++) prototype[`inherited${index}`] = index;
  const inherited = Object.create(prototype);
  inherited.own = 'value';
  assert(
    debugLog('inherited', inherited).indexOf('[MAX_ITEMS]') !== -1,
    'inherited properties bypassed traversal limit'
  );

  if (previousDebug === undefined) delete __ENV.DEBUG;
  else __ENV.DEBUG = previousDebug;

  assert(isHealthyStatus(200), 'health status 200 was rejected');
  assert(isHealthyStatus(399), 'health status 399 was rejected');
  assert(!isHealthyStatus(199), 'health status 199 was accepted');
  assert(!isHealthyStatus(400), 'health status 400 was accepted');

  for (const [option, values] of [
    ['retries', [0, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, '1']],
    ['interval', [-1, Infinity, NaN, '0']],
    ['timeout', [0, -1, Infinity, NaN, '1']],
  ]) {
    for (const value of values) {
      assertError(
        () =>
          healthcheck(
            'not a valid URL',
            Object.assign({}, { retries: 1, interval: 0, timeout: 1 }, { [option]: value })
          ),
        option
      );
    }
  }
}

function validateAuthState() {
  const validUser = { username: 'valid', password: 'secret' };
  for (const [users, authorizeFn, path] of [
    [null, undefined, 'users'],
    [[], undefined, 'users'],
    [[null], undefined, 'users[0]'],
    [[{ username: ' ', password: 'secret' }], undefined, 'users[0].username'],
    [[{ username: 'valid', password: '' }], undefined, 'users[0].password'],
    [[validUser, validUser], undefined, 'users[1].username'],
    [[validUser], null, 'authorizeFn'],
  ]) {
    let calls = 0;
    const authorize = authorizeFn === null ? null : () => calls++;
    assertError(() => preAuthenticateUsers({}, users, authorize), path);
    assert(calls === 0, `${path} was checked after authorization`);
  }

  const partial = preAuthenticateUsers(
    {},
    [validUser, { username: 'invalid', password: 'secret' }],
    (username) => (username === 'valid' ? { token: 'setup-token' } : null)
  );
  assert(
    Object.keys(partial).length === 1 &&
      partial.valid.token === 'setup-token' &&
      Number.isFinite(partial.valid.createdAt),
    'partial pre-auth kept an invalid session'
  );
  const throwValue = (value) => () => {
    throw value;
  };
  for (const token of [' ', 'token value']) {
    assertError(
      () => preAuthenticateUsers({}, [validUser], () => ({ token })),
      'all 1 authentication attempts failed'
    );
  }
  assertError(
    () => preAuthenticateUsers({}, [validUser], throwValue(null)),
    'all 1 authentication attempts failed'
  );
  assertError(
    () => preAuthenticateUsers({}, [validUser], throwValue(undefined)),
    'all 1 authentication attempts failed'
  );
  const preserved = assertError(
    () => preAuthenticateUsers({}, [validUser], throwValue('auth detail')),
    'all 1 authentication attempts failed'
  );
  assert(preserved.message.indexOf('auth detail') !== -1, 'pre-auth error detail was lost');

  const now = Date.now();
  const resolve = (username, setup, authorize) =>
    getValidSession(username, setup, {}, authorize, 'secret');
  let refreshCalls = 0;
  const poisonedCached = resolve('invalid-cached-valid-setup', {}, () => ({ token: 'cached' }));
  poisonedCached.createdAt = NaN;
  const fromSetup = resolve(
    'invalid-cached-valid-setup',
    { 'invalid-cached-valid-setup': { token: 'setup-fresh', createdAt: now } },
    () => {
      refreshCalls++;
      return { token: 'unused' };
    }
  );
  assert(fromSetup.token === 'setup-fresh' && refreshCalls === 0, 'valid setup session was not selected');

  const validCached = resolve('valid-cached-invalid-setup', {}, () => ({ token: 'cached-fresh' }));
  const fromCached = resolve(
    'valid-cached-invalid-setup',
    { 'valid-cached-invalid-setup': { token: '', createdAt: now } },
    () => {
      refreshCalls++;
      return { token: 'unused' };
    }
  );
  assert(fromCached === validCached && refreshCalls === 0, 'valid cached session was not selected');

  for (const createdAt of [NaN, Infinity, -1, now + 60000]) {
    const username = `invalid-created-at-${String(createdAt)}`;
    const refreshed = resolve(
      username,
      { [username]: { token: 'invalid-created-at', createdAt } },
      () => ({ token: 'refreshed' })
    );
    assert(refreshed.token === 'refreshed', `invalid createdAt was accepted: ${createdAt}`);
  }

  const poisonedSetupCached = resolve('setup-fallback', {}, () => ({ token: 'poisoned-cached' }));
  poisonedSetupCached.token = '';
  const setupFallback = { token: 'setup-fallback', createdAt: now - 7 * 60 * 1000 };
  const fallback = resolve(
    'setup-fallback',
    { 'setup-fallback': setupFallback },
    throwValue(null)
  );
  assert(fallback === setupFallback, 'valid expiring setup fallback was rejected');

  const cachedFallback = resolve('cached-fallback', {}, () => ({ token: 'cached-fallback' }));
  cachedFallback.createdAt = now - 7 * 60 * 1000;
  const fromCachedFallback = resolve(
    'cached-fallback',
    { 'cached-fallback': { token: 'expired-setup', createdAt: now - 11 * 60 * 1000 } },
    throwValue(undefined)
  );
  assert(fromCachedFallback === cachedFallback, 'valid cached fallback was rejected');

  const invalidFallback = resolve(
    'invalid-fallback',
    { 'invalid-fallback': { token: 'token', createdAt: NaN } },
    () => null
  );
  assert(invalidFallback === null, 'invalid fallback was selected');

  assertError(() => resolve('invalid-authorize', {}, null), 'authorizeFn');
  assertError(() => handleAuthError({ status: 401 }, 'user', 'secret', {}, null), 'authorizeFn');

  const refreshed = handleAuthError(
    { status: 401 },
    'handled-success',
    'secret',
    {},
    () => ({ token: 'handled-token' })
  );
  assert(refreshed && refreshed.token === 'handled-token', 'valid auth refresh was rejected');
  assert(
    resolve('handled-success', {}, () => ({ token: 'unused' })) === refreshed,
    'auth refresh was not cached'
  );

  for (const [res, authorize, message] of [
    [null, () => ({ token: 'unused' }), 'null response was not ignored'],
    [{ status: 401 }, () => null, 'null refresh result was accepted'],
    [{ status: 403 }, () => ({ token: ' ' }), 'blank refresh token was accepted'],
    [{ status: 401 }, throwValue(undefined), 'undefined refresh error escaped'],
    [{ status: 500 }, () => ({ token: 'unused' }), 'non-auth response triggered refresh'],
  ]) {
    assert(handleAuthError(res, 'user', 'secret', {}, authorize) === null, message);
  }

  const publicHeaders = getBaseHeaders();
  assert(publicHeaders.Authorization === undefined, 'missing token emitted Authorization');
  assert(getBaseHeaders('token').Authorization === 'Bearer token', 'valid token changed');
  for (const token of ['', ' ', 'token value', null, 1]) {
    assertError(() => getBaseHeaders(token), 'token');
  }
}

function withProfileEnv(values, callback) {
  const names = ['VUS', 'ITERATIONS', 'DURATION'];
  const previous = {};

  for (const name of names) {
    previous[name] = {
      exists: Object.prototype.hasOwnProperty.call(__ENV, name),
      value: __ENV[name],
    };
    if (Object.prototype.hasOwnProperty.call(values, name)) __ENV[name] = values[name];
    else delete __ENV[name];
  }

  try {
    return callback();
  } finally {
    for (const name of names) {
      if (previous[name].exists) __ENV[name] = previous[name].value;
      else delete __ENV[name];
    }
  }
}

function assertInvalidProfile(name, value) {
  withProfileEnv({ [name]: value }, () => {
    let error;
    try {
      getK6OptionsWithEnv('smoke');
    } catch (caught) {
      error = caught;
    }
    assert(error, `${name}=${value} accepted`);
    assert(error.message.indexOf(name) !== -1, `${name} error does not name the field`);
  });
}

function validateProfiles() {
  withProfileEnv({ VUS: '1', ITERATIONS: '1' }, () => {
    const profile = getK6OptionsWithEnv('smoke');
    assert(profile.vus === 1 && profile.iterations === 1, 'minimum integer boundary was rejected');
  });
  withProfileEnv({ VUS: '12' }, () => {
    assert(getK6OptionsWithEnv('smoke').vus === 12, 'VUS was not parsed exactly');
  });
  withProfileEnv({ VUS: '9007199254740991' }, () => {
    assert(
      getK6OptionsWithEnv('smoke').vus === Number.MAX_SAFE_INTEGER,
      'MAX_SAFE_INTEGER VUS was rejected'
    );
  });
  withProfileEnv({ ITERATIONS: '7', DURATION: '1m30s' }, () => {
    const profile = getK6OptionsWithEnv('smoke');
    assert(profile.iterations === 7, 'ITERATIONS was not parsed exactly');
    assert(profile.duration === undefined, 'ITERATIONS did not remove duration');
  });

  for (const name of ['VUS', 'ITERATIONS']) {
    for (const value of ['12abc', '1.5', '1e2', '0', '-1', '9007199254740992', '']) {
      assertInvalidProfile(name, value);
    }
  }

  for (const value of ['1m30s', '500ms', '1.5m']) {
    withProfileEnv({ DURATION: value }, () => {
      assert(getK6OptionsWithEnv('smoke').duration === value, `DURATION=${value} was normalized`);
    });
  }
  for (const value of ['0s', '0m0s', '00.00s', '', '30sec']) {
    assertInvalidProfile('DURATION', value);
  }

  withProfileEnv({ VUS: '99', ITERATIONS: '77', DURATION: '9m' }, () => {
    const stages = getK6OptionsWithEnv('stress');
    const scenariosProfile = getK6OptionsWithEnv('constantRate');
    assert(stages.stages.length === 5 && stages.vus === undefined, 'stages profile was overridden');
    assert(
      scenariosProfile.scenarios.constant_request_rate.rate === 10 &&
        scenariosProfile.vus === undefined,
      'scenarios profile was overridden'
    );
  });
}

function validateAttachmentSources(value, files) {
  if (!value || typeof value !== 'object') return 0;

  let count = 0;
  if (Array.isArray(value.attachments)) {
    for (const attachment of value.attachments) {
      const key = `allure-results/${attachment.source}`;
      assert(Object.prototype.hasOwnProperty.call(files, key), `missing attachment: ${attachment.source}`);
      count++;
    }
  }

  for (const key in value) count += validateAttachmentSources(value[key], files);
  return count;
}

function validateArtifacts(files, expectedScenarios) {
  const htmlKeys = [];
  const attachmentKeys = [];
  const containerKeys = [];
  const resultKeys = [];
  const json = {};

  for (const key in files) {
    if (key.indexOf('reports/') === 0 && key.endsWith('.html')) htmlKeys.push(key);
    if (key.indexOf('allure-results/') === 0 && key.endsWith('-attachment.html')) attachmentKeys.push(key);
    if (key.indexOf('allure-results/') === 0 && key.endsWith('-container.json')) containerKeys.push(key);
    if (key.indexOf('allure-results/') === 0 && key.endsWith('-result.json')) resultKeys.push(key);
    if (key.endsWith('.json')) json[key] = JSON.parse(files[key]);
  }

  assert(htmlKeys.length > 0, 'missing HTML report');
  assert(attachmentKeys.length > 0, 'missing Allure attachment');
  assert(containerKeys.length > 0, 'missing Allure container');
  assert(
    resultKeys.length === expectedScenarios.length,
    `expected ${expectedScenarios.length} result, got ${resultKeys.length}`
  );

  const resultUuids = {};
  const resultNames = {};
  for (const key of resultKeys) {
    const result = json[key];
    const uuid = result.uuid;
    assert(typeof uuid === 'string' && uuid.length > 0, `missing result UUID: ${key}`);
    assert(!resultUuids[uuid], `duplicate result UUID: ${uuid}`);
    assert(!resultNames[result.name], `duplicate result name: ${result.name}`);
    resultUuids[uuid] = true;
    resultNames[result.name] = true;
  }
  for (const scenario of expectedScenarios) {
    assert(resultNames[scenario.name], `missing result: ${scenario.name}`);
  }

  let attachmentRefs = 0;
  for (const key in json) attachmentRefs += validateAttachmentSources(json[key], files);

  for (const key of containerKeys) {
    const container = json[key];
    assert(Array.isArray(container.children), `invalid container children: ${key}`);
    assert(container.children.length === resultKeys.length, 'container/result count mismatch');
    const children = {};
    for (const child of container.children) {
      assert(resultUuids[child], `missing result UUID: ${child}`);
      assert(!children[child], `duplicate child UUID: ${child}`);
      children[child] = true;
    }
  }
  assert(attachmentRefs > 0, 'missing attachment reference');
}

function validConfig(overrides) {
  return Object.assign({ reportName: 'SelfCheck', env: 'local', scenarios }, overrides || {});
}

function assertInvalidSummary(data, config, path) {
  let error;
  try {
    generateSummary(data, config);
  } catch (caught) {
    error = caught;
  }
  assert(error, `${path} accepted`);
  assert(error.message === `generateSummary: invalid ${path}`, `${path} error does not name the field`);
}

function validateInvalidSummaries() {
  const cases = [
    [null, validConfig(), 'data'],
    [{ root_group: syntheticData.root_group }, validConfig(), 'data.metrics'],
    [{ metrics: syntheticData.metrics }, validConfig(), 'data.root_group'],
    [syntheticData, null, 'config'],
    [syntheticData, validConfig({ reportName: ' ' }), 'config.reportName'],
    [syntheticData, validConfig({ env: 1 }), 'config.env'],
    [syntheticData, validConfig({ scenarios: [] }), 'config.scenarios'],
    [syntheticData, validConfig({ scenarios: [null] }), 'config.scenarios[0]'],
    [syntheticData, validConfig({ scenarios: [{ name: 'invalid', suite: 'Self-check' }] }), 'config.scenarios[0].name'],
    [syntheticData, validConfig({ scenarios: [{ name: scenarios[0].name, suite: ' ' }] }), 'config.scenarios[0].suite'],
    [syntheticData, validConfig({ scenarios: [{ name: scenarios[0].name, suite: 'Self-check', subSuite: '' }] }), 'config.scenarios[0].subSuite'],
    [syntheticData, validConfig({ scenarios: [scenarios[0], scenarios[0]] }), 'config.scenarios[1].name'],
    [
      syntheticData,
      validConfig({
        scenarios: [
          scenarios[0],
          { name: 'GET /api/ok — another description', suite: 'Self-check' },
        ],
      }),
      'config.scenarios[1].name',
    ],
  ];

  for (const testCase of cases) assertInvalidSummary(testCase[0], testCase[1], testCase[2]);
}

function htmlKey(files) {
  return Object.keys(files).find((key) => key.indexOf('reports/') === 0 && key.endsWith('.html'));
}

function container(files) {
  const key = Object.keys(files).find((name) => name.endsWith('-container.json'));
  return JSON.parse(files[key]);
}

function results(files) {
  const byName = {};
  for (const key in files) {
    if (key.endsWith('-result.json')) {
      const result = JSON.parse(files[key]);
      byName[result.name] = result;
    }
  }
  return byName;
}

function assertAllResultsStatus(files, status) {
  const byName = results(files);
  assert(Object.keys(byName).length > 0, 'missing Allure results');
  for (const name in byName) assert(byName[name].status === status, `${name} is not ${status}`);
}

function validateSummaryArtifacts() {
  const unsafeConfig = validConfig({
    reportName: '../<Report>' + 'x'.repeat(300),
    env: '..\\prod/dev',
  });
  const first = generateSummary(syntheticData, unsafeConfig);
  const second = generateSummary(syntheticData, unsafeConfig);
  const firstHtmlKey = htmlKey(first);
  const basename = firstHtmlKey.slice('reports/'.length);
  assert(/^[A-Za-z0-9_-]+\.html$/.test(basename), `unsafe HTML basename: ${basename}`);
  assert(basename.length <= 255, `HTML basename is too long: ${basename.length}`);
  assert(firstHtmlKey !== htmlKey(second), 'HTML paths collided');
  assert(container(first).befores[0].status === 'passed', 'successful HTML fixture is not passed');
  const parameterNames = results(first)[scenarios[0].name].parameters.map((item) => item.name);
  for (const name of [
    'global.http_req_duration.avg',
    'global.http_req_duration.p90',
    'global.http_req_duration.p95',
  ]) {
    assert(parameterNames.indexOf(name) !== -1, `missing Allure parameter: ${name}`);
  }
  assert(parameterNames.indexOf('avg') === -1, 'aggregate latency is labeled as scenario latency');

  let reads = 0;
  const metrics = Object.assign({}, syntheticData.metrics);
  Object.defineProperty(metrics, 'http_req_duration', {
    enumerable: true,
    get() {
      reads++;
      if (reads === 3) throw new Error(`<script>alert("x")</script> & 'boom'`);
      return syntheticData.metrics.http_req_duration;
    },
  });
  const failed = generateSummary(Object.assign({}, syntheticData, { metrics }), validConfig());
  const html = failed[htmlKey(failed)];
  assert(html.indexOf('<script>') === -1, 'reporter markup was not escaped');
  assert(html.indexOf('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;boom&#39;') !== -1, 'escaped reporter message is missing');
  assert(container(failed).befores[0].status === 'broken', 'failed HTML fixture is not broken');
  validateArtifacts(failed, scenarios);
}

function validateStatusBoundaries() {
  const missingIterations = Object.assign({}, syntheticData.metrics);
  delete missingIterations.iterations;
  const missing = generateSummary(
    Object.assign({}, syntheticData, { metrics: missingIterations }),
    validConfig()
  );
  assertAllResultsStatus(missing, 'broken');

  const zeroIterations = Object.assign({}, syntheticData.metrics, {
    iterations: { type: 'counter', values: { count: 0, rate: 0 } },
    selfcheck_threshold: {
      type: 'trend',
      values: { avg: 2 },
      thresholds: { 'avg<1': { ok: false } },
    },
  });
  const zero = generateSummary(
    Object.assign({}, syntheticData, { metrics: zeroIterations }),
    validConfig({ scenarios: prefixScenarios })
  );
  assertAllResultsStatus(zero, 'broken');
}

function validateGateSummary(data, files) {
  for (const name of ['checks', 'iterations', 'dropped_iterations']) {
    if (data.metrics[name]) assert(files.stdout.indexOf(`${name}:`) !== -1, `${name} is missing from stdout`);
  }

  for (const metricName in data.metrics) {
    const thresholds = data.metrics[metricName].thresholds || {};
    for (const expression in thresholds) {
      const status = thresholds[expression] && thresholds[expression].ok === true ? 'PASS' : 'FAIL';
      assert(
        files.stdout.indexOf(`${metricName} threshold "${expression}": ${status}`) !== -1,
        `${metricName} ${expression} is missing from stdout`
      );
    }
  }
}

function validateRuntimeSummary(data, files) {
  assert(data.metrics.iterations.values.count > 0, 'runtime lifecycle has no iterations');
  validateArtifacts(files, runtimeScenarios);
  validateGateSummary(data, files);

  const byName = results(files);
  if (selfcheckCase === 'prefix-isolation') {
    assert(byName[prefixScenarios[0].name].status === 'passed', 'exact prefix scenario did not pass');
    assert(byName[prefixScenarios[1].name].status === 'failed', 'longer prefix scenario did not fail');
    assert(byName[prefixScenarios[2].name].status === 'failed', 'colon prefix scenario did not fail');
  } else if (
    selfcheckCase === 'failed-check' ||
    selfcheckCase === 'failed-threshold' ||
    selfcheckCase === 'auth-refresh-failure'
  ) {
    assertAllResultsStatus(files, 'failed');
  } else {
    assertAllResultsStatus(files, 'passed');
  }
}

export function setup() {
  return {
    prototypeSessions: preAuthenticateUsers(
      {},
      [{ username: '__proto__', password: 'secret' }],
      () => ({ token: 'prototype-token' })
    ),
  };
}

function validateVuBoundaries(data) {
  assert(
    Object.prototype.hasOwnProperty.call(data.prototypeSessions, '__proto__'),
    '__proto__ session was lost in setup transport'
  );
  let refreshCalls = 0;
  const prototypeSession = getValidSession(
    '__proto__',
    data.prototypeSessions,
    {},
    () => {
      refreshCalls++;
      return { token: 'unexpected-refresh' };
    },
    'secret'
  );
  assert(
    prototypeSession.token === 'prototype-token' && refreshCalls === 0,
    '__proto__ setup session triggered refresh'
  );

  const jar = http.cookieJar();
  const future = Date.now() + 60 * 60 * 1000;
  applySessionCookies(
    {
      cookies: {
        session: [
          {
            name: 'session',
            value: 'root-cookie',
            domain: 'example.test',
            path: '/',
            max_age: 3600,
            http_only: true,
          },
          {
            name: 'session',
            value: 'private-cookie',
            domain: 'example.test',
            path: '/private',
            expires: future,
            secure: true,
          },
        ],
        sentinel: [
          { value: 'sentinel-zero', domain: 'example.test', path: '/', expires: 0 },
        ],
        negative: [
          { value: 'sentinel-negative', domain: 'example.test', path: '/', expires: -1 },
        ],
        stringExpiry: [
          {
            name: 'string-expiry',
            value: 'string-expiry',
            domain: 'example.test',
            path: '/',
            expires: new Date(future).toUTCString(),
          },
        ],
        isoExpiry: [
          {
            name: 'iso-expiry',
            value: 'iso-expiry',
            domain: 'example.test',
            path: '/',
            expires: new Date(future).toISOString(),
          },
        ],
        outOfRangeExpiry: [
          {
            name: 'out-of-range-expiry',
            value: 'out-of-range-expiry',
            domain: 'example.test',
            path: '/',
            expires: 8640000000000000,
          },
        ],
        'max-age': [
          { name: 'max-age', value: 'active', domain: 'example.test', path: '/' },
        ],
        numericExpiry: [
          { name: 'numeric-expiry', value: 'active', domain: 'example.test', path: '/' },
        ],
      },
    },
    jar,
    'https://example.test/'
  );
  applySessionCookies(
    {
      cookies: {
        'max-age': [
          { name: 'max-age', value: 'deleted', domain: 'example.test', path: '/', max_age: -1 },
        ],
        numericExpiry: [
          {
            name: 'numeric-expiry',
            value: 'deleted',
            domain: 'example.test',
            path: '/',
            expires: Date.now() - 1000,
          },
        ],
      },
    },
    jar,
    'https://example.test/'
  );
  applySessionCookies({ token: 'bearer-only' }, jar, 'https://example.test/');

  const publicCookies = jar.cookiesForURL('https://example.test/public');
  const privateCookies = jar.cookiesForURL('https://example.test/private/item');
  const insecureCookies = jar.cookiesForURL('http://example.test/private/item');
  assert(
    (publicCookies.session || []).length === 1 && publicCookies.session[0] === 'root-cookie',
    'cookie path scope was lost'
  );
  assert(
    (privateCookies.session || []).indexOf('root-cookie') !== -1 &&
      privateCookies.session.indexOf('private-cookie') !== -1,
    'duplicate scoped cookie was lost'
  );
  assert(
    !insecureCookies.session || insecureCookies.session.indexOf('private-cookie') === -1,
    'secure cookie option was lost'
  );
  assert(
    (publicCookies.sentinel || [])[0] === 'sentinel-zero' &&
      (publicCookies.negative || [])[0] === 'sentinel-negative',
    'non-positive expires sentinel was not omitted'
  );
  assert((publicCookies['string-expiry'] || [])[0] === 'string-expiry', 'string expiry changed');
  assert((publicCookies['iso-expiry'] || [])[0] === 'iso-expiry', 'ISO expiry was not normalized');
  assert(
    (publicCookies['out-of-range-expiry'] || [])[0] === 'out-of-range-expiry',
    'out-of-range expiry was not omitted'
  );
  assert(!publicCookies['max-age'], 'negative max_age did not delete cookie');
  assert(!publicCookies['numeric-expiry'], 'numeric past expiry did not delete cookie');
}

export default function (data) {
  ignoredChecksMetric.add(false);
  thresholdMetric.add(selfcheckCase === 'failed-threshold' ? 2 : 0);
  validateVuBoundaries(data);

  if (selfcheckCase === 'prefix-isolation') {
    check(true, { 'GET /api/data: status 200': (value) => value });
    check(false, { 'GET /api/data/extra: deliberate failure': (value) => value });
    check(false, { 'GET /api/data:archive: deliberate failure': (value) => value });
  } else if (selfcheckCase === 'failed-threshold') {
    check(true, { 'GET /api/data: status 200': (value) => value });
    check(true, { 'GET /api/data/extra: status 200': (value) => value });
    check(true, { 'GET /api/data:archive: status 200': (value) => value });
  } else if (selfcheckCase === 'failed-check') {
    check(false, { 'GET /api/unmatched: deliberate failure': (value) => value });
  } else if (selfcheckCase === 'auth-refresh-failure') {
    const session = getValidSession(
      'auth-refresh-failure',
      {},
      {},
      () => null,
      'secret'
    );
    check(session, { 'AUTH /session: available': (value) => value !== null });
  } else {
    check(true, { 'GET /api/ok: status 200': (value) => value });
  }
}

export function handleSummary(data) {
  validateProfiles();
  validateAuthState();
  validateDebugAndHealthBoundaries();

  if (selfcheckCase === 'invalid-config') {
    validateInvalidSummaries();
    assertInvalidSummary(data, validConfig({ reportName: ' ' }), 'config.reportName');
    console.log('SELFCHECK PASSED');
    return {};
  }

  validateSummaryArtifacts();
  validateStatusBoundaries();

  const files = generateSummary(data, {
    reportName: 'SelfCheck',
    env: 'local',
    scenarios: runtimeScenarios,
  });

  validateRuntimeSummary(data, files);
  console.log('SELFCHECK PASSED');
  return files;
}
