import { check, group } from 'k6';
import http from 'k6/http';
import { Rate, Trend } from 'k6/metrics';
import { generateSummary } from '../utils/handle-summary.js';
import { htmlReport } from '../reporter/k6-reporter.bundle.js';
import { getK6OptionsWithEnv } from '../config/profiles.js';
import { getEnvironment, requireTarget } from '../config/environments.js';
import { getBaseHeaders } from '../utils/base-headers.js';
import {
  applySessionCookies,
  preAuthenticateUsers,
  getValidSession,
  handleAuthError,
  invalidateSession,
} from '../utils/auth-store.js';
import { debugLog } from '../utils/debug-log.js';
import { healthcheck, isHealthyStatus } from '../utils/healthcheck.js';

const selfcheckCase = __ENV.SELFCHECK_CASE || 'pass';
const selfcheckCases = [
  'pass',
  'failed-check',
  'failed-threshold',
  'failed-check-threshold',
  'mixed-failures',
  'checks-threshold-with-fails',
  'missing-check',
  'no-checks',
  'no-checks-no-threshold',
  'prefix-isolation',
  'threshold-isolation',
  'threshold-literals',
  'invalid-config',
  'auth-refresh-failure',
];
if (selfcheckCases.indexOf(selfcheckCase) === -1) {
  throw new Error(`Unknown SELFCHECK_CASE: ${selfcheckCase}`);
}

const checkIsolation = selfcheckCase === 'threshold-isolation' || selfcheckCase === 'threshold-literals';
const thresholds = {
  'failed-check-threshold': { checks: ['rate<1'] },
  'mixed-failures': { checks: ['rate==1'], 'checks{route:extra}': ['rate<1'] },
  'checks-threshold-with-fails': { 'checks{route:extra}': ['rate<0.5'] },
  'failed-threshold': { selfcheck_threshold: ['avg<1'] },
  'prefix-isolation': {},
  'threshold-isolation': { checks: ['rate==1'] },
  'threshold-literals': {
    checks: [
      'rate===1',
      'rate>=9e-1',
      'rate==1e0',
      'rate>=1.',
      'rate>=+0.9',
      'rate>=9_0e-2',
      'rate==0x1p0',
      'rate>0x1.8p-1',
    ],
    'checks{route:extra}': ['rate!=0'],
  },
  'missing-check': { 'checks{check:absent}': ['rate==1'] },
  'no-checks-no-threshold': {},
};
export const options = {
  vus: 1,
  iterations: 1,
  thresholds: thresholds[selfcheckCase] || { checks: ['rate==1'] },
};

const scenarios = [{ name: 'GET /api/ok — self-check', suite: 'Self-check' }];
const authScenarios = [{ name: 'AUTH /session — available session', suite: 'Self-check' }];
const missingScenarios = [...scenarios, { name: 'GET / — not executed', suite: 'Self-check' }];
const prefixScenarios = [
  { name: 'GET /api/data — exact prefix', suite: 'Self-check' },
  { name: 'GET /api/data/extra — longer prefix', suite: 'Self-check' },
  { name: 'GET /api/data:archive — colon boundary', suite: 'Self-check' },
];
const runtimeScenarios =
  checkIsolation ||
  ['prefix-isolation', 'failed-threshold', 'mixed-failures', 'checks-threshold-with-fails'].includes(selfcheckCase)
    ? prefixScenarios
    : selfcheckCase === 'auth-refresh-failure'
      ? authScenarios
      : selfcheckCase === 'missing-check'
        ? missingScenarios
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
  const secrets = debugLog('headers', {
    'X-API-Key': 'header-leak',
    api_key: 'field-leak',
    'https://u:key-leak@example.test/path?q=query-leak': true,
    url: "https://a:p'ass-leak@example.test/health?q=query-leak",
    get password() {
      reads++;
      return 'getter-leak';
    },
  });
  assert(reads === 0 && !secrets.includes('-leak'), 'sensitive property was read or exposed');
  assert(secrets.includes('https://example.test/health'), 'login URL lost its host or path');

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
    ['http=(http://http-user:http-password@example.test/path?http-query#http-fragment)', 'http=(http://example.test/path)'],
    ['https="https://https-user:https-password@example.test/path?https-query#https-fragment"', 'https="https://example.test/path"'],
    ['credentials=https://credential-user:credential-password@example.test/path', 'credentials=https://example.test/path'],
    ['ws:[ws://ws-user:ws-password@example.test/socket?ws-query#ws-fragment]', 'ws:[ws://example.test/socket]'],
    ["wss='wss://wss-user:wss-password@example.test/socket?wss-query#wss-fragment'", "wss='wss://example.test/socket'"],
    ['protocol|//protocol-user:protocol-password@example.test/path?protocol-query#protocol-fragment,', 'protocol|//example.test/path,'],
    ['root&/root/path?root-query#root-fragment;', 'root&/root/path;'],
    ['path=relative/path?path-query#path-fragment,', 'path=relative/path,'],
    ['dot=(../relative/path?dot-query#dot-fragment)', 'dot=(../relative/path)'],
    ['dotted|api.example.com/path?dotted-query#dotted-fragment,', 'dotted|api.example.com/path,'],
    ['dotted-amp&edge.example.org?amp-query#amp-fragment;', 'dotted-amp&edge.example.org;'],
    ['ipv4=127.0.0.1:8080/path?ipv4-query#ipv4-fragment', 'ipv4=127.0.0.1:8080/path'],
    ['localhost=localhost:8080/path?local-query#local-fragment', 'localhost=localhost:8080/path'],
    ['unicode=сервис.рф/path?unicode-query#unicode-fragment', 'unicode=сервис.рф/path'],
    ['userinfo=user:password@api.example.com/path?userinfo-query', 'userinfo=api.example.com/path'],
    ['query=?query-only#query-fragment', 'query='],
    ['qpass=https://qpass-user:pa?ss-password@example.test/health?qpass-query', 'qpass=https://example.test/health'],
    ['hpass=https://hpass-user:pa#ss-password@example.test/health#hpass-fragment', 'hpass=https://example.test/health'],
    ['dquote=https://dq-user:p"ass-password@example.test/health', 'dquote=https://example.test/health'],
    ["adjacent='https://a.test/1','https://adj-user:adj-password@b.test/2?adj-query'", "adjacent='https://a.test/1','https://b.test/2'"],
    ['emailq=https://example.test?email=leak-user@b.test', 'emailq=https://example.test'],
    ['portq=https://api.example.com:8443?email=leak-user@private-customer.com', 'portq=https://api.example.com:8443'],
    ['ipv6q=https://[::1]?email=leak-user@private-customer.com', 'ipv6q=https://[::1]'],
    ['keylessq=https://api.example.com?leak-user@private-customer.com', 'keylessq=https://api.example.com'],
    ['fragat=https://api.example.com#section@leak-fragment', 'fragat=https://api.example.com'],
    ['bothat=https://both-user:both-password@api.test?email=a@domain.test&n=1', 'bothat=https://api.test'],
    ['otp=https://h.test:443?otp=a@leak-otp', 'otp=https://h.test:443'],
    ['k8sport=http://api-svc:8080?email=leak-user@corp.internal', 'k8sport=http://api-svc:8080'],
    ['k8sfrag=http://api-svc#sec@secret.corp', 'k8sfrag=http://api-svc'],
    ['fqdnq=https://example.test:8443?a@secret.corp/private/path', 'fqdnq=https://example.test:8443'],
    ['fqdnfrag=https://example.test:8443#sec@secret.corp/private/path', 'fqdnfrag=https://example.test:8443'],
    ['ipv6slash=https://[::1]?a@secret.corp/private/path', 'ipv6slash=https://[::1]'],
    ['ipv6wrap=[item, https://[::1]/p?q=1]', 'ipv6wrap=[item, https://[::1]/p]'],
    ['qpassboth=https://q-user:p?wd-password@api.internal?email=a@domain.test', 'qpassboth=https://api.internal'],
    ['pgscheme=https://a.test/1,postgres://pg-user:pg-password@db.internal/app?ssl=1', 'pgscheme=https://a.test/1,postgres://db.internal/app'],
    ['nested=Get "https://example.test/login?next=https://other.test/secret-path?token=leak-query": fail', 'nested=Get "https://example.test/login": fail'],
    ['parenpass=(https://paren-user:pa)ss-password@h.test/api?paren-query=1)', 'parenpass=(https://h.test/api)'],
    ['parencomma=(https://pc-user:pa),x-password@h.test/api?pc-query=1)', 'parencomma=(https://h.test/api)'],
    ['json={"url":"https://json-user:json-password@example.test/health?json-query=1"}', 'json={"url":"https://example.test/health"}'],
    ['bracket=[item, https://bracket-user:bracket-password@example.test/path?bracket-query=1]', 'bracket=[item, https://example.test/path]'],
    ['commarel=https://a.test/1,//rel-user:rel-password@b.test/2?rel-query=1', 'commarel=https://a.test/1,//b.test/2'],
    ['relparen=/api(id)#leak-fragment', 'relparen=/api(id)'],
    ['ref=/page;a=b#access_token=CANARY', 'ref=/page;a=b'],
    ['GET /items;v=2?private-query', 'GET /items;v=2'],
    ['GET /api?id=o\'connor&token=CANARY', 'GET /api'],
    ['request+//alice:CANARY@test.local/', 'request+//test.local/'],
    ['https://foo:000080?email=u@hidden.example/next', 'https://foo:000080'],
    ['https://host:?email=u@hidden.example/next', 'https://host:'],
    ['(https://svc/file?sig=a(123),CANARY)', '(https://svc/file)'],
    ['[https://svc/file?ids[]=a[1],CANARY]', '[https://svc/file]'],
  ];
  for (const [input, expected] of urlCases) {
    const sanitized = debugLog(`url-case ${input}`);
    assert(sanitized.indexOf(expected) !== -1, `URL reference changed: ${input} -> ${sanitized}`);
    for (const marker of [
      '-user',
      '-password',
      '-query',
      '-fragment',
      'query-only',
      'pa?ss',
      'pa#ss',
      'pa)ss',
      'private-customer.com',
      'corp.internal',
      'secret.corp',
      'private/path',
      'domain.test',
      'leak-otp',
      'other.test',
      'secret-path',
      'CANARY',
      'hidden.example',
    ]) {
      assert(sanitized.indexOf(marker) === -1, `URL reference leaked ${marker}: ${input} -> ${sanitized}`);
    }
  }
  const urlPropSpecial = debugLog('special-url', {
    url: 'https://q-user:pa?ss-password@example.test/health?secret-query',
    hashUrl: 'https://h-user:pa#ss-password@example.test/health#secret-fragment',
    bothUrl: 'https://b-user:CANARY@api.test?email=a@domain.test&n=1',
    portUrl: 'https://api.example.com:8443?email=alice@private-customer.com',
    paddedUrl: 'http://127.0.0.1:000001?email=u@hidden.example/next',
    k8sUrl: 'http://api-svc:8080?email=alice@corp.internal',
    redirectUrl: 'https://a.test/1 -> https://u2:p2-secret@b.test/2?q=1',
    callbackUrl: 'https://a.test/1,https://u3:p3-secret@b.test/3?q=2',
    ampUrl: 'https://a.test/1&https://u4:p4-secret@b.test/4?q=3',
  });
  assert(
    urlPropSpecial.includes('"url":"https://example.test/health"') &&
      urlPropSpecial.includes('"hashUrl":"https://example.test/health"') &&
      urlPropSpecial.includes('"bothUrl":"https://api.test"') &&
      urlPropSpecial.includes('"portUrl":"https://api.example.com:8443"') &&
      urlPropSpecial.includes('"paddedUrl":"http://127.0.0.1:000001"') &&
      urlPropSpecial.includes('"k8sUrl":"http://api-svc:8080"') &&
      urlPropSpecial.includes('"redirectUrl":"https://a.test/1 -> https://b.test/2"') &&
      urlPropSpecial.includes('"callbackUrl":"https://a.test/1,https://b.test/3"') &&
      urlPropSpecial.includes('"ampUrl":"https://a.test/1&https://b.test/4"') &&
      !urlPropSpecial.includes('q-user') &&
      !urlPropSpecial.includes('h-user') &&
      !urlPropSpecial.includes('CANARY') &&
      !urlPropSpecial.includes('private-customer.com') &&
      !urlPropSpecial.includes('corp.internal') &&
      !urlPropSpecial.includes('p2-secret') &&
      !urlPropSpecial.includes('p3-secret') &&
      !urlPropSpecial.includes('p4-secret') &&
      !urlPropSpecial.includes('pa?ss') &&
      !urlPropSpecial.includes('pa#ss'),
    `URL field special cases failed: ${urlPropSpecial}`
  );
  const collidingKeys = debugLog('key-collision', {
    ['k'.repeat(700)]: 'long-key-value',
    'https://u1:p1@example.test/same?a=1': 'first',
    'https://u2:p2@example.test/same?b=2': 'second',
    __truncated__: 'reserved-key',
  });
  assert(
    collidingKeys.includes('...[TRUNCATED]') &&
      collidingKeys.includes('"first"') &&
      collidingKeys.includes('"second"') &&
      collidingKeys.includes('"reserved-key"') &&
      !collidingKeys.includes('u1') &&
      !collidingKeys.includes('u2'),
    'debugLog key truncation or collision handling failed'
  );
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
  assert(!isHealthyStatus('200') && !isHealthyStatus(200.5), 'invalid health status was accepted');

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
  for (const token of [' ', 'token value', 'token\x00']) {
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
  const redacted = assertError(
    () => preAuthenticateUsers({}, [validUser], throwValue(validUser.password)),
    'all 1 authentication attempts failed'
  );
  assert(!redacted.message.includes(validUser.password), 'pre-auth exposed a password');
  const urlNetErr = assertError(
    () =>
      preAuthenticateUsers(
        {},
        [{ username: 'u', password: 'p@ss word' }],
        throwValue(new Error('Post "https://auth.internal/login?k=1": dial tcp: refused'))
      ),
    'all 1 authentication attempts failed'
  );
  assert(
    urlNetErr.message.includes('https://auth.internal/login') &&
      urlNetErr.message.includes('refused') &&
      !urlNetErr.message.includes('k=1'),
    'safe URL network error was over-redacted or leaked query'
  );
  for (const [password, representation] of [
    ['p@ss word', 'p%40ss%20word'],
    ['p/ss word', 'p%2fss+word'],
    ["p'ass(1)!", 'p%27ass%281%29%21'],
    ['p"ss\\w', 'p\\"ss\\\\w'],
    ['abc.def?1', 'abc.def?1'],
    ['abc.def#2', 'abc.def#2'],
    ['abcdef~gh*', 'abcdef%7Egh*'],
    ["x ~!'()*", 'x+%7e%21%27%28%29*'],
  ]) {
    const err = assertError(
      () =>
        preAuthenticateUsers(
          {},
          [{ username: 'u', password }],
          throwValue('failed with ' + representation)
        ),
      'all 1 authentication attempts failed'
    );
    assert(err.message.endsWith('[REDACTED]'), 'pre-auth error exposed password details');
  }
  const urlWithPwdErr = assertError(
    () =>
      preAuthenticateUsers(
        {},
        [{ username: 'u', password: 'p@ssword123' }],
        throwValue(new Error('Post "https://u:p@ssword123@auth.internal/login": dial tcp: refused'))
      ),
    'all 1 authentication attempts failed'
  );
  assert(
    urlWithPwdErr.message.includes('https://auth.internal/login') &&
      urlWithPwdErr.message.includes('refused') &&
      !urlWithPwdErr.message.includes('p@ssword123'),
    'sanitized URL error lost diagnostic context or leaked password'
  );
  const basicAuthErr = assertError(
    () => preAuthenticateUsers({}, [validUser], throwValue('header Basic dXNlcjpwYXNz')),
    'all 1 authentication attempts failed'
  );
  assert(basicAuthErr.message.includes('[REDACTED]'), 'Basic auth header was not redacted');

  const sourceCookies = { sid: [{ name: 'sid', value: 'orig', path: '/' }] };
  const copiedSessions = preAuthenticateUsers(
    {},
    [{ username: 'cookie-iso', password: 'secret' }],
    () => ({ token: 'tok', cookies: sourceCookies })
  );
  sourceCookies.sid[0].value = 'mutated';
  assert(copiedSessions['cookie-iso'].cookies.sid[0].value === 'orig', 'copyCookies shared mutable cookie');
  const badCookiesSessions = preAuthenticateUsers(
    {},
    [
      { username: 'str-cookie', password: 'secret' },
      { username: 'arr-cookie', password: 'secret' },
    ],
    (u) => ({ token: 'tok', cookies: u === 'str-cookie' ? 'a=1' : [] })
  );
  assert(
    badCookiesSessions['str-cookie'].cookies === null && badCookiesSessions['arr-cookie'].cookies === null,
    'non-map cookies were not normalized to null'
  );

  const directSetup = preAuthenticateUsers({}, [{ username: 'inv-user', password: 'secret' }], () => ({ token: 'tok-1' }));
  assert(getValidSession('inv-user', directSetup, {}, () => null, 'secret')?.token === 'tok-1', 'setup session unavailable');
  invalidateSession('inv-user', {});
  assert(getValidSession('inv-user', directSetup, {}, () => null, 'secret') === null, 'invalidateSession did not block setup fallback');
  assert(getValidSession(['inv-user'], directSetup, {}, () => null, 'secret') === null, 'array username bypassed invalidateSession');
  assert(getValidSession(123, null, {}, () => ({ token: 'num-tok' }), 'secret')?.token === 'num-tok', 'numeric username failed');
  assert(getValidSession('123', null, {}, () => null, 'secret') === null, 'non-string username collided with string key');
  assert(getValidSession(BigInt(1), null, {}, () => ({ token: 'big-tok' }), 'secret')?.token === 'big-tok', 'BigInt username failed');
  assert(getValidSession(NaN, null, {}, () => ({ token: 'nan-tok' }), 'secret')?.token === 'nan-tok', 'NaN username failed');
  assert(getValidSession(Infinity, null, {}, () => null, 'secret') === null, 'Infinity username collided with NaN');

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

  assert(resolve(validUser.username, partial, throwValue(null)) === partial.valid, 'missing setup session');
  for (const [res, authorize, message] of [
    [null, () => ({ token: 'unused' }), 'null response was not ignored'],
    [{ status: 401 }, () => null, 'null refresh result was accepted'],
    [{ status: 403 }, () => ({ token: ' ' }), 'blank refresh token was accepted'],
    [{ status: 401 }, throwValue(undefined), 'undefined refresh error escaped'],
    [{ status: 500 }, () => ({ token: 'unused' }), 'non-auth response triggered refresh'],
  ]) {
    assert(handleAuthError(res, validUser.username, validUser.password, {}, authorize) === null, message);
    if (res && [401, 403].includes(res.status)) {
      assert(resolve(validUser.username, partial, authorize) === null, 'rejected session reused');
    }
  }

  const publicHeaders = getBaseHeaders();
  assert(publicHeaders.Authorization === undefined, 'missing token emitted Authorization');
  assert(getBaseHeaders('token').Authorization === 'Bearer token', 'valid token changed');
  for (const token of ['', ' ', 'token value', 'token\x00', 'token\x7f', 'tok\x80en', 'токен', null, 1]) {
    assertError(() => getBaseHeaders(token), 'token');
  }
}

function withProfileEnv(values, callback) {
  const names = ['VUS', 'ITERATIONS', 'DURATION', 'PROFILE', 'ENV', 'BASE_URL', 'AUTH_URL'];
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
  for (const name of ['constructor', 'toString', '__proto__', '']) {
    withProfileEnv({ ENV: name, PROFILE: name }, () => {
      assertError(getEnvironment, 'Unknown environment');
      assertError(getK6OptionsWithEnv, 'Unknown profile');
    });
  }
  for (const name of ['BASE_URL', 'AUTH_URL']) {
    for (const value of [
      '',
      'host',
      'https://h?x',
      'https://h#x',
      'https://u:p@h',
      'http://h:65536',
      'https://h/\x00',
      'https://h/\x7f',
      'https://[not-ipv6!]/api',
      'https://[:]/api',
      'https://[:::]/api',
      'https://[1:2:3]/api',
      'https://[::1::2]/api',
      'https://foo"bar/api',
      'https://foo|bar',
      'http://foo{bar}',
      'https://foo}bar',
      'https://foo^bar/',
      'https://example.com../api',
      'https://api-.example.internal/api',
      'https://api.-dev.internal/api',
      'https://site/%zz',
    ]) {
      withProfileEnv({ [name]: value }, () => assertError(getEnvironment, name));
    }
  }
  for (const badTarget of [
    undefined,
    null,
    '',
    '   ',
    123,
    'https://example.com',
    'https://example.com..',
    'https://example.com?x=1',
    'https://example.com#x',
    'https://dev.api.example.com',
    'https://user@example.com',
  ]) {
    assertError(() => requireTarget('BASE_URL', badTarget), 'BASE_URL');
  }
  requireTarget('BASE_URL', 'https://api.internal.local');
  withProfileEnv({ BASE_URL: 'http://[::1]:8080/prefix/' }, () => {
    assert(getEnvironment().baseUrl === 'http://[::1]:8080/prefix', 'base URL prefix changed');
  });
  getK6OptionsWithEnv('stress').stages[0].target = 1;
  getK6OptionsWithEnv('constantRate').scenarios.constant_request_rate.rate = 1;
  assert(getK6OptionsWithEnv('stress').stages[0].target === 10, 'mutated shared stages');
  assert(getK6OptionsWithEnv('constantRate').scenarios.constant_request_rate.rate === 10, 'mutated shared scenarios');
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

  for (const value of ['1m30s', '500ms', '1.5m', '1d1h', '106751d23h46m46.854775807s']) {
    withProfileEnv({ DURATION: value }, () => {
      assert(getK6OptionsWithEnv('smoke').duration === value, `DURATION=${value} was normalized`);
    });
  }
  for (const value of [
    '0s',
    '0m0s',
    '00.00s',
    '0.0000001ms',
    '',
    '30sec',
    '1.5d',
    '1h1d',
    '214000d',
    '106751d23h46m46.854775807999999999s',
    '106751d23h46m46.854775808s',
    '106751d23h47m16.854775807s',
  ]) {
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
  const selectors = new Set();
  for (const key of resultKeys) {
    const result = json[key];
    const uuid = result.uuid;
    assert(typeof uuid === 'string' && uuid.length > 0, `missing result UUID: ${key}`);
    assert(!resultUuids[uuid], `duplicate result UUID: ${uuid}`);
    assert(!resultNames[result.name], `duplicate result name: ${result.name}`);
    assert(result.fullName && !selectors.has(result.fullName), `invalid fullName: ${result.fullName}`);
    selectors.add(result.fullName);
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
    [syntheticData, validConfig({ requireScenarioChecks: 1 }), 'config.requireScenarioChecks'],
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
  assert(first[firstHtmlKey].includes('&lt;Report&gt;'), 'HTML title was not escaped');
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
  assert(html.indexOf('<meta charset="utf-8">') !== -1, 'fallback HTML is missing utf-8 charset');
  assert(html.indexOf('<script>') === -1, 'reporter markup was not escaped');
  assert(html.indexOf('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;boom&#39;') !== -1, 'escaped reporter message is missing');
  assert(container(failed).befores[0].status === 'broken', 'failed HTML fixture is not broken');
  validateArtifacts(failed, scenarios);

  const nullOptsHtml = htmlReport(
    {
      metrics: {
        http_req_duration: { values: { avg: NaN, 'p(90)': Infinity, 'p(95)': -Infinity } },
        http_reqs: { values: { count: Infinity } },
      },
    },
    null
  );
  assert(
    nullOptsHtml.includes('k6 Load Test Report') &&
      !nullOptsHtml.includes('NaN') &&
      !nullOptsHtml.includes('Infinity'),
    'htmlReport failed on null opts or non-finite numbers'
  );
  const sparseSummary = generateSummary(
    {
      state: { testRunDurationMs: 1e20 },
      metrics: {
        brokenMetric: null,
        iterations: { type: 'counter', values: { count: 1 } },
        checks: { type: 'rate', values: { rate: null, passes: 1, fails: 0 } },
        'checks{empty:true}': { type: 'rate', values: { rate: 0 } },
      },
      root_group: {
        checks: [null, { name: 123 }, { name: 'GET /api/ok: status 200', passes: 1, fails: 0 }],
        groups: [null, { checks: {}, groups: {} }],
      },
    },
    validConfig()
  );
  assertAllResultsStatus(sparseSummary, 'passed');
  const sparseResult = results(sparseSummary)[scenarios[0].name];
  assert(sparseResult.start >= 0 && sparseResult.start <= sparseResult.stop, 'duration produced invalid start timestamp');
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
  if (selfcheckCase === 'no-checks' || selfcheckCase === 'no-checks-no-threshold') {
    assertAllResultsStatus(files, 'broken');
  } else if (selfcheckCase === 'missing-check') {
    assert(byName[scenarios[0].name].status === 'passed', 'empty submetric failed a measured scenario');
    assert(byName[missingScenarios[1].name].status === 'broken', 'unmeasured scenario is not broken');
    assertAllResultsStatus(generateSummary(data, validConfig({ scenarios: missingScenarios })), 'passed');
  } else if (checkIsolation) {
    for (const [metric, expressions] of Object.entries(thresholds[selfcheckCase])) {
      for (const expr of expressions) {
        assert(data.metrics[metric]?.thresholds?.[expr]?.ok === false, `expected failed ${metric} threshold ${expr}`);
      }
    }
    assert(byName[prefixScenarios[0].name].status === 'passed', 'checks threshold failed a passing scenario');
    assert(byName[prefixScenarios[1].name].status === 'failed', 'failed scenario was not detected');
    assert(byName[prefixScenarios[2].name].status === 'passed', 'checks threshold failed a passing sibling');
  } else if (selfcheckCase === 'prefix-isolation') {
    assert(byName[prefixScenarios[0].name].status === 'passed', 'exact prefix scenario did not pass');
    assert(byName[prefixScenarios[1].name].status === 'failed', 'longer prefix scenario did not fail');
    assert(byName[prefixScenarios[2].name].status === 'failed', 'colon prefix scenario did not fail');
  } else if (
    selfcheckCase === 'failed-check' ||
    selfcheckCase === 'failed-threshold' ||
    selfcheckCase === 'failed-check-threshold' ||
    selfcheckCase === 'mixed-failures' ||
    selfcheckCase === 'checks-threshold-with-fails' ||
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
  const other = getValidSession('__proto__', null, { name: 'other' }, () => null, 'secret');
  assert(other === null, 'session reused across environments');
  const foreign = getValidSession('__proto__', data.prototypeSessions, { name: 'other' }, () => null, 'secret');
  assert(foreign === null, 'setup session reused across environments');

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
  const isolated = new http.CookieJar();
  isolated.set('https://login.example.test/', 'nearlyExpired', 'old', { path: '/' });
  applySessionCookies(
    {
      createdAt: Date.now() - 2250,
      cookies: {
        expired: [{ value: 'past', max_age: 1, path: '/' }],
        nearlyExpired: [{ value: 'last-fraction', max_age: 3, expires: future, path: '/' }],
        active: [{ value: 'active', max_age: 60, path: '/' }],
        negInf: [{ value: 'gone', max_age: -Infinity, path: '/' }],
        subSecond: [{ value: 'sub', max_age: 0.5, path: '/' }],
        hugeMaxAge: [{ value: 'huge', max_age: 1e20, path: '/' }],
        hostOnly: [{ value: 'local', domain: '', path: '', max_age: 0, expires: 0 }],
        infMaxAge: [{ value: 'inf', path: '/', max_age: Infinity }],
      },
    },
    isolated,
    'https://login.example.test/login'
  );
  const login = isolated.cookiesForURL('https://login.example.test/');
  assert(!login.nearlyExpired && login.active, 'cookie transfer extended a fractional Max-Age');
  assert(
    login.hostOnly && login.infMaxAge && login.hugeMaxAge && !login.expired && !login.negInf && !login.subSecond,
    'cookie origin or Max-Age was lost'
  );
  assert(!isolated.cookiesForURL('https://api.example.test/').hostOnly, 'host-only cookie escaped');
}

export default function (data) {
  ignoredChecksMetric.add(false);
  thresholdMetric.add(selfcheckCase === 'failed-threshold' ? 2 : 0);
  validateVuBoundaries(data);

  if (selfcheckCase === 'no-checks' || selfcheckCase === 'no-checks-no-threshold') return;
  if (selfcheckCase === 'prefix-isolation') {
    check(true, { 'GET /api/data: status 200': (value) => value });
    check(false, { 'GET /api/data/extra: deliberate failure': (value) => value });
    check(false, { 'GET /api/data:archive: deliberate failure': (value) => value });
  } else if (checkIsolation || selfcheckCase === 'checks-threshold-with-fails') {
    check(true, { 'GET /api/data: status 200': (value) => value });
    if (selfcheckCase === 'checks-threshold-with-fails') {
      check(true, { 'GET /api/data/extra: status 200': (value) => value }, { route: 'extra' });
      check(true, { 'GET /api/data/extra: body valid': (value) => value }, { route: 'extra' });
    }
    check(false, { 'GET /api/data/extra: deliberate failure': (value) => value }, { route: 'extra' });
    check(true, { 'GET /api/data:archive: status 200': (value) => value });
  } else if (selfcheckCase === 'failed-threshold' || selfcheckCase === 'mixed-failures') {
    check(selfcheckCase === 'failed-threshold', { 'GET /api/data: status 200': (value) => value });
    check(true, { 'GET /api/data/extra: status 200': (value) => value }, { route: 'extra' });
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
    group('nested', () => check(true, { 'GET /api/ok: status 200': (value) => value }));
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
    requireScenarioChecks: selfcheckCase === 'missing-check',
    scenarios: runtimeScenarios,
  });

  validateRuntimeSummary(data, files);
  console.log('SELFCHECK PASSED');
  return files;
}
