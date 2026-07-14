import { generateSummary } from '../utils/handle-summary.js';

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

export default function () {}

export function handleSummary() {
  const files = generateSummary(fakeData, {
    reportName: 'SelfCheck',
    env: 'local',
    scenarios,
  });

  validateArtifacts(files);
  console.log('SELFCHECK PASSED');
  return files;
}
