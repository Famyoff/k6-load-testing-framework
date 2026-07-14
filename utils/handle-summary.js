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
  const reportName = config.reportName || 'k6 Load Test';
  const env = config.env || 'unknown';
  const scenarios = config.scenarios || [];
  const now = Date.now();
  const testDurationMs = Math.round((data.state && data.state.testRunDurationMs) || 0);
  const testStart = now - testDurationMs;
  const dateStr = new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19);

  const result = {};

  // 1. Текстовый отчёт в stdout
  result['stdout'] = textSummary(data);

  // 2. HTML-отчёт
  const htmlFileName = `${reportName.replace(/[^a-zA-Z0-9_\-]/g, '_')}-${env}-${dateStr}.html`;
  let htmlContent;
  try {
    htmlContent = htmlReport(data);
    result[`reports/${htmlFileName}`] = htmlContent;
  } catch (e) {
    console.warn(`HTML report generation failed: ${e.message}`);
    htmlContent = `<html><body><h1>Report generation failed</h1><p>${e.message}</p></body></html>`;
    result[`reports/${htmlFileName}`] = htmlContent;
  }

  // 3. Allure results
  if (scenarios.length === 0) {
    console.warn('generateSummary: config.scenarios is empty — Allure results will not be generated. Add scenarios to enable Allure/ТестОпс integration.');
  }
  if (scenarios.length > 0) {
    const containerUuid = uuid();
    const htmlAttachmentUuid = uuid();
    const childUuids = [];

    const overallStatus = getOverallStatus(data);
    const allChecks = collectChecks(data.root_group, []);

    // Allure result для каждого сценария
    for (var i = 0; i < scenarios.length; i++) {
      var scenario = scenarios[i];
      var resultUuid = uuid();
      childUuids.push(resultUuid);

      var hashId = simpleHash(reportName + '.' + scenario.name);
      var scenarioStatus = getScenarioStatus(allChecks, scenario.name, overallStatus);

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
          status: 'passed',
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

  for (var key in data.metrics) {
    var metric = data.metrics[key];
    if (key.indexOf('checks') === 0 && metric.values) {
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
function getScenarioStatus(allChecks, scenarioName, fallbackStatus) {
  var prefix = scenarioName.split(' \u2014 ')[0].trim();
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
    if (typeof v.avg === 'number') params.push({ name: 'avg', value: v.avg.toFixed(2) + 'ms' });
    if (typeof v['p(90)'] === 'number') params.push({ name: 'p(90)', value: v['p(90)'].toFixed(2) + 'ms' });
    if (typeof v['p(95)'] === 'number') params.push({ name: 'p(95)', value: v['p(95)'].toFixed(2) + 'ms' });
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
  }

  return lines.join('\n') + '\n';
}
