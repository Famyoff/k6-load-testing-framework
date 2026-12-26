/**
 * Минимальный локальный k6 HTML reporter.
 * Legacy filename сохранён для совместимости импортов.
 */

export function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function htmlReport(data, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const title = escapeHtml(options.title || 'k6 Load Test Report');
  var metrics = data && data.metrics || {};
  var httpDuration = metrics['http_req_duration'];
  var httpReqs = metrics['http_reqs'];

  var rows = '';
  if (httpDuration && httpDuration.values) {
    var v = httpDuration.values;
    rows += '<tr><td>http_req_duration avg</td><td>' + (Number.isFinite(v.avg) ? v.avg.toFixed(2) + 'ms' : 'N/A') + '</td></tr>';
    rows += '<tr><td>http_req_duration p(90)</td><td>' + (Number.isFinite(v['p(90)']) ? v['p(90)'].toFixed(2) + 'ms' : 'N/A') + '</td></tr>';
    rows += '<tr><td>http_req_duration p(95)</td><td>' + (Number.isFinite(v['p(95)']) ? v['p(95)'].toFixed(2) + 'ms' : 'N/A') + '</td></tr>';
  }
  if (httpReqs && httpReqs.values) {
    rows += '<tr><td>http_reqs</td><td>' + (Number.isFinite(httpReqs.values.count) ? httpReqs.values.count : 'N/A') + '</td></tr>';
  }

  return '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><title>' + title + '</title>' +
    '<style>body{font-family:sans-serif;margin:40px}table{border-collapse:collapse;width:100%}' +
    'td,th{border:1px solid #ddd;padding:8px;text-align:left}th{background:#f4f4f4}' +
    'h1{color:#333}pre{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.5}</style></head>' +
    '<body><h1>' + title + '</h1>' +
    (options.gates ? '<pre id="k6-gates">' + escapeHtml(options.gates) + '</pre>' : '') +
    (options.scenarios
      ? '<pre data-container-uuid="' + escapeHtml(options.containerUuid) + '">' + escapeHtml(options.scenarios) + '</pre>'
      : '') +
    (rows ? '<table><caption>Метрики за весь прогон</caption><tr><th>Метрика</th><th>Значение</th></tr>' + rows + '</table>' : '') +
    '</body></html>';
}
