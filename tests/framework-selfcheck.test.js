import { generateSummary } from '../utils/handle-summary.js';
import { getK6OptionsWithEnv } from '../config/profiles.js';

export const options = { vus: 1, iterations: 1 };

const scenarios = [{ name: 'GET /api/ok — self-check', suite: 'Self-check' }];

const fakeData = {
  state: { testRunDurationMs: 5000 },
  metrics: {
    checks: { type: 'rate', values: { rate: 1, passes: 1, fails: 0 } },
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

function validateArtifacts(files) {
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
  assert(resultKeys.length === scenarios.length, `expected ${scenarios.length} result, got ${resultKeys.length}`);

  const resultUuids = {};
  for (const key of resultKeys) {
    const uuid = json[key].uuid;
    assert(typeof uuid === 'string' && uuid.length > 0, `missing result UUID: ${key}`);
    assert(!resultUuids[uuid], `duplicate result UUID: ${uuid}`);
    resultUuids[uuid] = true;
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
    [{ root_group: fakeData.root_group }, validConfig(), 'data.metrics'],
    [{ metrics: fakeData.metrics }, validConfig(), 'data.root_group'],
    [fakeData, null, 'config'],
    [fakeData, validConfig({ reportName: ' ' }), 'config.reportName'],
    [fakeData, validConfig({ env: 1 }), 'config.env'],
    [fakeData, validConfig({ scenarios: [] }), 'config.scenarios'],
    [fakeData, validConfig({ scenarios: [null] }), 'config.scenarios[0]'],
    [fakeData, validConfig({ scenarios: [{ name: 'invalid', suite: 'Self-check' }] }), 'config.scenarios[0].name'],
    [fakeData, validConfig({ scenarios: [{ name: scenarios[0].name, suite: ' ' }] }), 'config.scenarios[0].suite'],
    [fakeData, validConfig({ scenarios: [{ name: scenarios[0].name, suite: 'Self-check', subSuite: '' }] }), 'config.scenarios[0].subSuite'],
    [fakeData, validConfig({ scenarios: [scenarios[0], scenarios[0]] }), 'config.scenarios[1].name'],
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

function validateSummaryArtifacts() {
  const unsafeConfig = validConfig({
    reportName: '../<Report>' + 'x'.repeat(300),
    env: '..\\prod/dev',
  });
  const first = generateSummary(fakeData, unsafeConfig);
  const second = generateSummary(fakeData, unsafeConfig);
  const firstHtmlKey = htmlKey(first);
  const basename = firstHtmlKey.slice('reports/'.length);
  assert(/^[A-Za-z0-9_-]+\.html$/.test(basename), `unsafe HTML basename: ${basename}`);
  assert(basename.length <= 255, `HTML basename is too long: ${basename.length}`);
  assert(firstHtmlKey !== htmlKey(second), 'HTML paths collided');
  assert(container(first).befores[0].status === 'passed', 'successful HTML fixture is not passed');

  let reads = 0;
  const metrics = Object.assign({}, fakeData.metrics);
  Object.defineProperty(metrics, 'http_req_duration', {
    enumerable: true,
    get() {
      reads++;
      if (reads === 2) throw new Error(`<script>alert("x")</script> & 'boom'`);
      return fakeData.metrics.http_req_duration;
    },
  });
  const failed = generateSummary(Object.assign({}, fakeData, { metrics }), validConfig());
  const html = failed[htmlKey(failed)];
  assert(html.indexOf('<script>') === -1, 'reporter markup was not escaped');
  assert(html.indexOf('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;boom&#39;') !== -1, 'escaped reporter message is missing');
  assert(container(failed).befores[0].status === 'broken', 'failed HTML fixture is not broken');
  validateArtifacts(failed);
}

export default function () {}

export function handleSummary() {
  validateProfiles();

  if (__ENV.SELFCHECK_CASE === 'invalid-config') {
    validateInvalidSummaries();
    console.log('SELFCHECK PASSED');
    return {};
  }

  validateSummaryArtifacts();

  const files = generateSummary(fakeData, {
    reportName: 'SelfCheck',
    env: 'local',
    scenarios,
  });

  validateArtifacts(files);
  console.log('SELFCHECK PASSED');
  return files;
}
