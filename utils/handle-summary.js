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

import { htmlReport } from '../reporter/k6-reporter.bundle.js';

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

  const names = Object.create(null);
  const identities = Object.create(null);
  for (let i = 0; i < config.scenarios.length; i++) {
    const scenario = config.scenarios[i];
    const path = `config.scenarios[${i}]`;
    if (!isObject(scenario)) invalid(path);
    if (!isNonEmptyString(scenario.name) || !/^[A-Z]+ \/\S+ \u2014 \S.*$/.test(scenario.name)) {
      invalid(`${path}.name`);
    }
    if (names[scenario.name]) invalid(`${path}.name`);
    names[scenario.name] = true;
    const identity = scenario.name.split(' \u2014 ')[0].trim();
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

function escapeHtml(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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
  const testDurationMs = Math.round((data.state && data.state.testRunDurationMs) || 0);
  const testStart = now - testDurationMs;
  const dateStr = new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19);

  const result = {};

  // 1. Текстовый отчёт в stdout
  result['stdout'] = textSummary(data);

  // 2. HTML-отчёт
  const htmlFilePrefix = `${safeFilenamePart(reportName)}-${safeFilenamePart(env)}`.slice(0, 160);
  const htmlFileName = `${htmlFilePrefix}-${dateStr}-${++summarySequence}-${uuid()}.html`;
  let htmlContent;
  let htmlStatus = 'passed';
  try {
    htmlContent = htmlReport(data);
    result[`reports/${htmlFileName}`] = htmlContent;
  } catch (e) {
    const message = e && e.message !== undefined ? String(e.message) : String(e);
    console.warn(`HTML report generation failed: ${message}`);
    htmlContent = `<html><body><h1>Report generation failed</h1><p>${escapeHtml(message)}</p></body></html>`;
    htmlStatus = 'broken';
    result[`reports/${htmlFileName}`] = htmlContent;
  }

  // 3. Allure results
  if (scenarios.length > 0) {
    const containerUuid = uuid();
    const htmlAttachmentUuid = uuid();
    const childUuids = [];

    const overallStatus = getOverallStatus(data);
    const allChecks = collectChecks(data.root_group, []);
    const runWideFailure = hasFailedNonCheckThreshold(data) || hasUnmatchedFailedCheck(allChecks, scenarios);

    // Allure result для каждого сценария
    for (var i = 0; i < scenarios.length; i++) {
      var scenario = scenarios[i];
      var resultUuid = uuid();
      childUuids.push(resultUuid);

      var hashId = simpleHash(reportName + '.' + scenario.name);
      var scenarioStatus = getScenarioStatus(allChecks, scenario.name, overallStatus, runWideFailure);

      var allureResult = {
        uuid: resultUuid,
        historyId: hashId,
        testCaseId: hashId,
        fullName: 'k6.' + reportName.toLowerCase().replace(/\s+/g, '_') + '.' +
          scenario.name.split(' ')[0].toLowerCase() + '_' +
          (scenario.subSuite || scenario.suite).toLowerCase().replace(/\s+/g, '_'),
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
        parameters: extractMetricParameters(data),
        steps: [
          {
            name: scenario.name.split(' \u2014 ').pop() + ': completed',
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
    var container = {
      uuid: containerUuid,
      start: testStart,
      stop: now,
      children: childUuids,
      befores: [
        {
          name: 'Grafana k6 HTML-\u043E\u0442\u0447\u0451\u0442',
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
  }

  return result;
}

/**
 * Определяет общий статус теста: провален любой check или пересечён любой threshold.
 */
function getOverallStatus(data) {
  if (!data || !data.metrics) return 'broken';

  var iterations = data.metrics['iterations'];
  if (!iterations || !iterations.values || !(iterations.values.count > 0)) return 'broken';

  for (var key in data.metrics) {
    var metric = data.metrics[key];
    if (isChecksMetric(key) && metric.values) {
      var rate = metric.values.rate;
      if (typeof rate === 'number' && rate < 1) return 'failed';
    }
    if (metric.thresholds) {
      for (var t in metric.thresholds) {
        if (metric.thresholds[t] && metric.thresholds[t].ok === false) return 'failed';
      }
    }
  }

  return 'passed';
}

function isChecksMetric(name) {
  return name === 'checks' || (name.indexOf('checks{') === 0 && name.endsWith('}'));
}

function hasFailedNonCheckThreshold(data) {
  for (var key in data.metrics) {
    if (isChecksMetric(key)) continue;
    var thresholds = data.metrics[key].thresholds || {};
    for (var expression in thresholds) {
      if (thresholds[expression] && thresholds[expression].ok === false) return true;
    }
  }
  return false;
}

function hasUnmatchedFailedCheck(allChecks, scenarios) {
  for (var i = 0; i < allChecks.length; i++) {
    if (!(allChecks[i].fails > 0)) continue;
    var matched = false;
    for (var j = 0; j < scenarios.length; j++) {
      var prefix = scenarios[j].name.split(' \u2014 ')[0].trim() + ': ';
      if (allChecks[i].name.indexOf(prefix) === 0) matched = true;
    }
    if (!matched) return true;
  }
  return false;
}

/**
 * Рекурсивно собирает все checks из дерева групп k6 (data.root_group).
 */
function collectChecks(groupNode, acc) {
  if (!groupNode) return acc;
  var checks = groupNode.checks || [];
  for (var i = 0; i < checks.length; i++) acc.push(checks[i]);
  var groups = groupNode.groups || [];
  for (var j = 0; j < groups.length; j++) collectChecks(groups[j], acc);
  return acc;
}

/**
 * Статус конкретного сценария по его checks.
 *
 * Сопоставление по соглашению: имя check начинается с части имени сценария
 * до " — " (т.е. 'METHOD /endpoint'). Пример: сценарий 'GET /api/v1/data — Получение данных'
 * матчится с check 'GET /api/v1/data: status 200'.
 * Если подходящих checks нет — используется общий статус теста (fallbackStatus).
 */
function getScenarioStatus(allChecks, scenarioName, fallbackStatus, runWideFailure) {
  if (fallbackStatus === 'broken') return 'broken';
  if (runWideFailure) return 'failed';

  var prefix = scenarioName.split(' \u2014 ')[0].trim() + ': ';
  var matched = false;

  for (var i = 0; i < allChecks.length; i++) {
    if (allChecks[i].name.indexOf(prefix) === 0) {
      matched = true;
      if (allChecks[i].fails > 0) return 'failed';
    }
  }

  return matched ? 'passed' : fallbackStatus;
}

/**
 * Извлекает ключевые метрики для Allure parameters.
 */
function extractMetricParameters(data) {
  var params = [];
  var httpDuration = data.metrics && data.metrics['http_req_duration'];

  if (httpDuration && httpDuration.values) {
    var v = httpDuration.values;
    if (typeof v.avg === 'number') params.push({ name: 'global.http_req_duration.avg', value: v.avg.toFixed(2) + 'ms' });
    if (typeof v['p(90)'] === 'number') params.push({ name: 'global.http_req_duration.p90', value: v['p(90)'].toFixed(2) + 'ms' });
    if (typeof v['p(95)'] === 'number') params.push({ name: 'global.http_req_duration.p95', value: v['p(95)'].toFixed(2) + 'ms' });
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
      if (typeof v.avg === 'number') lines.push('  avg=' + v.avg.toFixed(2) + 'ms');
      if (typeof v.min === 'number') lines.push('  min=' + v.min.toFixed(2) + 'ms');
      if (typeof v.max === 'number') lines.push('  max=' + v.max.toFixed(2) + 'ms');
      if (typeof v['p(90)'] === 'number') lines.push('  p(90)=' + v['p(90)'].toFixed(2) + 'ms');
      if (typeof v['p(95)'] === 'number') lines.push('  p(95)=' + v['p(95)'].toFixed(2) + 'ms');
    }

    var httpReqs = data.metrics['http_reqs'];
    if (httpReqs && httpReqs.values) {
      lines.push('http_reqs: ' + (httpReqs.values.count || 0));
    }

    var httpFailed = data.metrics['http_req_failed'];
    if (httpFailed && httpFailed.values && typeof httpFailed.values.rate === 'number') {
      lines.push('http_req_failed: ' + (httpFailed.values.rate * 100).toFixed(2) + '%');
    }

    var checks = data.metrics['checks'];
    if (checks && checks.values) {
      lines.push('checks: ' + (checks.values.passes || 0) + ' passed, ' + (checks.values.fails || 0) + ' failed');
    }

    for (var gateName of ['iterations', 'dropped_iterations']) {
      var gate = data.metrics[gateName];
      if (gate && gate.values) lines.push(gateName + ': ' + (gate.values.count || 0));
    }

    for (var metricName in data.metrics) {
      var thresholds = data.metrics[metricName].thresholds || {};
      for (var expression in thresholds) {
        lines.push(
          metricName + ' threshold "' + expression + '": ' +
          (thresholds[expression] && thresholds[expression].ok === true ? 'PASS' : 'FAIL')
        );
      }
    }
  }

  return lines.join('\n') + '\n';
}
