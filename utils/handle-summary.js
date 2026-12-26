/**
 * Генерация отчётов: HTML (k6-reporter) + Allure container + Allure results.
 *
 * Один модуль, один handleSummary() — всё в одном месте.
 * HTML-отчёт прикрепляется к Allure как container befores фикстура
 * с именем "Grafana k6 HTML-отчёт".
 *
 * Использование:
 *   import { generateSummary } from '../utils/handle-summary.js';
 *   export function handleSummary(data) {
 *     return generateSummary(data, {
 *       reportName: 'My Load Test',
 *       env: 'dev',
 *       scenarios: [
 *         { name: 'GET /api/data — Получение данных', suite: 'API Tests', subSuite: 'data' },
 *       ],
 *     });
 *   }
 */

import { escapeHtml, htmlReport } from '../reporter/k6-reporter.bundle.js';
import { sanitizeUrls } from './debug-log.js';

let summarySequence = 0;

function invalid(path) {
  throw new Error(`generateSummary: invalid ${path}`);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateSummaryInput(data, config) {
  if (!isObject(data)) invalid('data');
  if (!isObject(data.metrics)) invalid('data.metrics');
  if (!isObject(data.root_group)) invalid('data.root_group');
  if (!isObject(config)) invalid('config');
  if (!isNonEmptyString(config.reportName)) invalid('config.reportName');
  if (!isNonEmptyString(config.env)) invalid('config.env');
  if (!Array.isArray(config.scenarios) || config.scenarios.length === 0) invalid('config.scenarios');

  if (config.requireScenarioChecks !== undefined && typeof config.requireScenarioChecks !== 'boolean') {
    invalid('config.requireScenarioChecks');
  }

  const identities = Object.create(null);
  for (let i = 0; i < config.scenarios.length; i++) {
    const scenario = config.scenarios[i];
    const path = `config.scenarios[${i}]`;
    if (!isObject(scenario)) invalid(path);
    if (!isNonEmptyString(scenario.name) || !/^[A-Z]+ \/\S* \u2014 \S.*$/.test(scenario.name)) {
      invalid(`${path}.name`);
    }
    const identity = scenarioKey(scenario);
    if (identities[identity]) invalid(`${path}.name`);
    identities[identity] = true;
    if (!isNonEmptyString(scenario.suite)) invalid(`${path}.suite`);
    if (scenario.subSuite !== undefined && !isNonEmptyString(scenario.subSuite)) {
      invalid(`${path}.subSuite`);
    }
  }
}

function safeFilenamePart(value) {
  return value.replace(/[^A-Za-z0-9_-]/g, '_');
}

function scenarioKey(scenario) {
  return scenario.name.split(' — ', 1)[0];
}

/**
 * Генерирует UUID v4 (упрощённая реализация для k6 runtime).
 */
function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    var r = (Math.random() * 16) | 0;
    var v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Генерирует простой хеш-строку для historyId/testCaseId.
 */
function simpleHash(str) {
  var hash = 0;
  for (var i = 0; i < str.length; i++) {
    var char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return Math.abs(hash).toString(16).padStart(8, '0');
}

/**
 * Основная функция генерации отчётов.
 *
 * @param {object} data - k6 summary data (передаётся k6 автоматически)
 * @param {object} config - Конфигурация отчёта
 * @param {string} config.reportName - Название отчёта (parentSuite в Allure)
 * @param {string} config.env - Имя окружения
 * @param {boolean} [config.requireScenarioChecks=false] - Отмечать сценарий без проверок как broken.
 * @param {Array} config.scenarios - Массив сценариев для Allure
 * @param {string} config.scenarios[].name - Имя тест-кейса ('GET /endpoint — Описание')
 * @param {string} config.scenarios[].suite - Suite (группа)
 * @param {string} [config.scenarios[].subSuite] - SubSuite (подгруппа)
 * @returns {object} Объект для k6 handleSummary
 */
export function generateSummary(data, config) {
  validateSummaryInput(data, config);

  const reportName = config.reportName;
  const env = config.env;
  const scenarios = config.scenarios;
  const now = Date.now();
  const rawDuration = data.state && data.state.testRunDurationMs;
  const testDurationMs = Number.isFinite(rawDuration) && rawDuration >= 0 ? Math.round(rawDuration) : 0;
  const testStart = Math.max(0, now - Math.min(testDurationMs, now));
  const dateStr = new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19);

  const result = {};

  // 1. Текстовый отчёт в stdout
  const summary = textSummary(data);
  const gates = evaluateGates(data.metrics);
  const statuses = getScenarioStatuses(data, config, gates);
  const statusLines = Array.from(statuses, ([key, status]) => `${key}: ${status.toUpperCase()}`);
  result.stdout = summary + gates.lines.concat(statusLines).join('\n') + '\n';

  // 2. HTML-отчёт
  const containerUuid = uuid();
  const htmlFilePrefix = `${safeFilenamePart(reportName)}-${safeFilenamePart(env)}`.slice(0, 160);
  const htmlFileName = `${htmlFilePrefix}-${dateStr}-${++summarySequence}-${uuid()}.html`;
  let htmlContent;
  let htmlStatus = 'passed';
  try {
    htmlContent = htmlReport(data, {
      title: `${reportName} · ${env}`,
      containerUuid,
      gates: gates.lines.join('\n'),
      scenarios: statusLines.join('\n'),
    });
  } catch (e) {
    let rawMessage = 'unknown error';
    try {
      rawMessage = e && e.message !== undefined ? String(e.message) : String(e);
    } catch (_) {}
    const message = sanitizeUrls(rawMessage);
    console.warn(`HTML report generation failed: ${message}`);
    htmlContent = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><title>Report generation failed</title></head><body><h1>Report generation failed</h1><p>${escapeHtml(message)}</p></body></html>`;
    htmlStatus = 'broken';
  }
  result[`reports/${htmlFileName}`] = htmlContent;

  // 3. Allure results
  const htmlAttachmentUuid = uuid();
  const childUuids = [];

  const parameters = extractMetricParameters(data);

  // Allure result для каждого сценария
  for (const scenario of scenarios) {
    const resultUuid = uuid();
    childUuids.push(resultUuid);

    const hashId = simpleHash(reportName + '.' + scenario.name);
    const key = scenarioKey(scenario);
    const scenarioStatus = statuses.get(key);

    const allureResult = {
      uuid: resultUuid,
      historyId: hashId,
      testCaseId: hashId,
      fullName: `k6.${reportName}.${key}`,
      name: scenario.name,
      status: scenarioStatus,
      start: testStart,
      stop: now,
      labels: [
        { name: 'parentSuite', value: reportName },
        { name: 'suite', value: scenario.suite },
        { name: 'framework', value: 'k6' },
        { name: 'language', value: 'javascript' },
      ],
      parameters,
      steps: [
        {
          name: scenario.name.slice(key.length + ' — '.length),
          status: scenarioStatus,
          start: testStart,
          stop: now,
        },
      ],
    };

    if (scenario.subSuite) {
      allureResult.labels.push({ name: 'subSuite', value: scenario.subSuite });
    }

    result['allure-results/' + resultUuid + '-result.json'] = JSON.stringify(allureResult, null, 2);
  }

  // HTML как Allure attachment
  result['allure-results/' + htmlAttachmentUuid + '-attachment.html'] = htmlContent;

  // Allure container с befores фикстурой
  const container = {
    uuid: containerUuid,
    start: testStart,
    stop: now,
    children: childUuids,
    befores: [
      {
        name: 'Grafana k6 HTML-отчёт',
        status: htmlStatus,
        start: testStart,
        stop: now,
        attachments: [
          {
            name: 'k6 HTML Report',
            source: htmlAttachmentUuid + '-attachment.html',
            type: 'text/html',
          },
        ],
      },
    ],
  };

  result['allure-results/' + containerUuid + '-container.json'] = JSON.stringify(container, null, 2);

  return result;
}

function getScenarioStatuses(data, config, gates) {
  const statuses = new Map(config.scenarios.map((scenario) => [scenarioKey(scenario), null]));
  let anyCheck = false;
  let failedCheck = false;
  let runWideFailure = gates.runWideFailure;

  function visit(group) {
    if (!group || typeof group !== 'object') return;
    const checkList = Array.isArray(group.checks) ? group.checks : [];
    for (const check of checkList) {
      if (!check || typeof check.name !== 'string') continue;
      if (check.passes > 0 || check.fails > 0) anyCheck = true;
      const key = check.name.split(': ', 1)[0];
      const matched = check.name.includes(': ') && statuses.has(key);
      if (check.fails > 0) {
        failedCheck = true;
        if (matched) statuses.set(key, 'failed');
        else runWideFailure = true;
      } else if (matched && check.passes > 0 && !statuses.get(key)) {
        statuses.set(key, 'passed');
      }
    }
    const childGroups = Array.isArray(group.groups) ? group.groups : [];
    for (const child of childGroups) visit(child);
  }
  visit(data.root_group);

  const executed = data.metrics.iterations?.values?.count > 0;
  const checks = data.metrics.checks?.values;
  const emptyChecks = !anyCheck && (!checks || ((checks.passes || 0) === 0 && (checks.fails || 0) === 0));
  if (gates.failedCheckMetric && !failedCheck) runWideFailure = true;
  for (const [key, status] of statuses) {
    if (!executed) statuses.set(key, 'broken');
    else if (runWideFailure) statuses.set(key, 'failed');
    else if (!status) {
      const fallback = failedCheck ? 'failed' : 'passed';
      statuses.set(key, config.requireScenarioChecks || emptyChecks ? 'broken' : fallback);
    }
  }
  return statuses;
}

/**
 * Извлекает ключевые метрики для Allure parameters.
 */
function extractMetricParameters(data) {
  var params = [];
  var httpDuration = data.metrics && data.metrics['http_req_duration'];

  if (httpDuration && httpDuration.values) {
    var v = httpDuration.values;
    if (Number.isFinite(v.avg)) params.push({ name: 'global.http_req_duration.avg', value: v.avg.toFixed(2) + 'ms' });
    if (Number.isFinite(v['p(90)'])) params.push({ name: 'global.http_req_duration.p90', value: v['p(90)'].toFixed(2) + 'ms' });
    if (Number.isFinite(v['p(95)'])) params.push({ name: 'global.http_req_duration.p95', value: v['p(95)'].toFixed(2) + 'ms' });
  }

  return params;
}

/**
 * Минимальный текстовый summary для stdout.
 */
function textSummary(data) {
  var lines = ['\n=== k6 Test Summary ===\n'];

  if (data.metrics) {
    var httpDuration = data.metrics['http_req_duration'];
    if (httpDuration && httpDuration.values) {
      var v = httpDuration.values;
      lines.push('http_req_duration:');
      if (Number.isFinite(v.avg)) lines.push('  avg=' + v.avg.toFixed(2) + 'ms');
      if (Number.isFinite(v.min)) lines.push('  min=' + v.min.toFixed(2) + 'ms');
      if (Number.isFinite(v.max)) lines.push('  max=' + v.max.toFixed(2) + 'ms');
      if (Number.isFinite(v['p(90)'])) lines.push('  p(90)=' + v['p(90)'].toFixed(2) + 'ms');
      if (Number.isFinite(v['p(95)'])) lines.push('  p(95)=' + v['p(95)'].toFixed(2) + 'ms');
    }

    var httpReqs = data.metrics['http_reqs'];
    if (httpReqs && httpReqs.values) {
      lines.push('http_reqs: ' + (httpReqs.values.count || 0));
    }

    var httpFailed = data.metrics['http_req_failed'];
    if (httpFailed && httpFailed.values && Number.isFinite(httpFailed.values.rate)) {
      lines.push('http_req_failed: ' + (httpFailed.values.rate * 100).toFixed(2) + '%');
    }
  }

  return lines.join('\n') + '\n';
}

function thresholdValue(literal) {
  const normalized = literal.replace(/_/g, '');
  const hex = /^([+-]?)0x([\da-f]*)(?:\.([\da-f]*))?p([+-]?\d+)$/i.exec(normalized);
  if (!hex) return Number(normalized);

  const [, sign, whole, fraction = '', exponent] = hex;
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return 0;
  const mantissa = digits.slice(0, 15) + (/[1-9a-f]/i.test(digits.slice(15)) ? '1' : '');
  const shift = Number(exponent) + 4 * (digits.length - fraction.length - mantissa.length);
  return (sign === '-' ? -1 : 1) * parseInt(mantissa, 16) * 2 ** shift;
}

function isCheckFailureThreshold(expression) {
  const rateMatch = /^\s*rate\s*(===|==|>=|>|!=)\s*(\S+)\s*$/.exec(expression);
  if (rateMatch) {
    const op = rateMatch[1];
    const value = thresholdValue(rateMatch[2]);
    if (!Number.isFinite(value)) return false;
    if (op === '==' || op === '===') return value === 1;
    if (op === '!=') return value === 0;
    return op === '>=' ? value <= 1 : value < 1;
  }
  const failsMatch = /^\s*fails\s*(===|==|<=|<)\s*(\d+)\s*$/.exec(expression);
  if (failsMatch) {
    const value = Number(failsMatch[2]);
    return failsMatch[1] === '==' || failsMatch[1] === '==='
      ? value === 0
      : failsMatch[1] === '<='
        ? value >= 0
        : value > 0;
  }
  return false;
}

function evaluateGates(metrics) {
  const lines = [];
  const checks = metrics.checks?.values;
  if (checks) lines.push(`checks: ${checks.passes || 0} passed, ${checks.fails || 0} failed`);
  for (const name of ['iterations', 'dropped_iterations']) {
    if (metrics[name]?.values) lines.push(`${name}: ${metrics[name].values.count || 0}`);
  }

  let failedCheckMetric = false;
  let runWideFailure = false;
  for (const [name, metric] of Object.entries(metrics)) {
    if (!metric || typeof metric !== 'object') continue;
    const isChecks = name === 'checks' || (name.startsWith('checks{') && name.endsWith('}'));
    if (isChecks && metric.values && typeof metric.values === 'object') {
      const { rate, passes, fails } = metric.values;
      if (
        fails > 0 ||
        (Number.isFinite(rate) && rate < 1 && !((passes || 0) === 0 && (fails || 0) === 0))
      ) {
        failedCheckMetric = true;
      }
    }
    for (const [expression, threshold] of Object.entries(metric.thresholds || {})) {
      const passed = threshold?.ok === true;
      lines.push(`${name} threshold "${expression}": ${passed ? 'PASS' : 'FAIL'}`);
      if (!passed && !(isChecks && metric.values?.fails > 0 && isCheckFailureThreshold(expression))) {
        runWideFailure = true;
      }
    }
  }
  return { lines, failedCheckMetric, runWideFailure };
}
