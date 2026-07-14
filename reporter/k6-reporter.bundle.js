/**
 * Минимальный локальный k6 HTML reporter.
 * Legacy filename сохранён для совместимости импортов.
 */

export function htmlReport(data, opts) {
  var metrics = data && data.metrics || {};
  var httpDuration = metrics['http_req_duration'];
  var httpReqs = metrics['http_reqs'];

  var rows = '';
  if (httpDuration && httpDuration.values) {
    var v = httpDuration.values;
    rows += '<tr><td>http_req_duration avg</td><td>' + (typeof v.avg === 'number' ? v.avg.toFixed(2) + 'ms' : 'N/A') + '</td></tr>';
    rows += '<tr><td>http_req_duration p(90)</td><td>' + (typeof v['p(90)'] === 'number' ? v['p(90)'].toFixed(2) + 'ms' : 'N/A') + '</td></tr>';
    rows += '<tr><td>http_req_duration p(95)</td><td>' + (typeof v['p(95)'] === 'number' ? v['p(95)'].toFixed(2) + 'ms' : 'N/A') + '</td></tr>';
  }
  if (httpReqs && httpReqs.values) {
    rows += '<tr><td>http_reqs</td><td>' + (httpReqs.values.count || 0) + '</td></tr>';
  }

  return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>k6 Report</title>' +
    '<style>body{font-family:sans-serif;margin:40px}table{border-collapse:collapse;width:100%}' +
    'td,th{border:1px solid #ddd;padding:8px;text-align:left}th{background:#f4f4f4}' +
    'h1{color:#333}.note{color:#999;font-style:italic}</style></head>' +
    '<body><h1>k6 Load Test Report</h1>' +
    '<p class="note">Минимальный локальный отчёт по aggregate-метрикам k6.</p>' +
    '<table><tr><th>Metric</th><th>Value</th></tr>' + rows + '</table>' +
    '</body></html>';
}
