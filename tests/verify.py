import argparse
import contextlib
from html import unescape
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import uuid


ROOT = Path(__file__).resolve().parents[1]
IMAGE = 'grafana/k6:1.0.0-rc2'
EXPECTED_LOCAL_VERSION = 'v0.57.0'
EXPECTED_DOCKER_VERSION = 'v1.0.0-rc2'
FIXTURE_NAME = 'Grafana k6 HTML-отчёт'
REQUIRED_LABELS = {'parentSuite', 'suite', 'framework', 'language'}

SINGLE_SCENARIO = 'GET /api/ok — self-check'
AUTH_SCENARIO = 'AUTH /session — available session'
MISSING_SCENARIO = 'GET / — not executed'
PREFIX_SCENARIOS = (
    'GET /api/data — exact prefix',
    'GET /api/data/extra — longer prefix',
    'GET /api/data:archive — colon boundary',
)
ISOLATED_CHECK_STATUSES = {
    PREFIX_SCENARIOS[0]: 'passed',
    PREFIX_SCENARIOS[1]: 'failed',
    PREFIX_SCENARIOS[2]: 'passed',
}

CASES = {
    'pass': (0, {SINGLE_SCENARIO: 'passed'}),
    'failed-check': (99, {SINGLE_SCENARIO: 'failed'}),
    'failed-threshold': (99, {name: 'failed' for name in PREFIX_SCENARIOS}),
    'failed-check-threshold': (99, {SINGLE_SCENARIO: 'failed'}),
    'mixed-failures': (99, {name: 'failed' for name in PREFIX_SCENARIOS}),
    'checks-threshold-with-fails': (99, {name: 'failed' for name in PREFIX_SCENARIOS}),
    'threshold-isolation': (99, ISOLATED_CHECK_STATUSES),
    'threshold-literals': (99, ISOLATED_CHECK_STATUSES),
    'auth-refresh-failure': (99, {AUTH_SCENARIO: 'failed'}),
    'prefix-isolation': (
        0,
        {
            PREFIX_SCENARIOS[0]: 'passed',
            PREFIX_SCENARIOS[1]: 'failed',
            PREFIX_SCENARIOS[2]: 'failed',
        },
    ),
    'missing-check': (0, {SINGLE_SCENARIO: 'passed', MISSING_SCENARIO: 'broken'}),
    'no-checks': (0, {SINGLE_SCENARIO: 'broken'}),
    'no-checks-no-threshold': (0, {SINGLE_SCENARIO: 'broken'}),
    'invalid-config': (0, {}),
}


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def files(folder):
    require(folder.is_dir(), f'Missing directory: {folder}')
    try:
        entries = [p for p in folder.iterdir() if p.name not in ('.gitkeep', '.DS_Store')]
    except OSError as err:
        require(False, f'Failed to list {folder}: {err}')
    for entry in entries:
        require(entry.is_file(), f'Unexpected non-file entry: {entry}')
    return entries


def read_bytes_safe(path):
    try:
        return path.read_bytes()
    except OSError as err:
        require(False, f'Failed to read {path.name}: {err}')


def load_json(path):
    raw = read_bytes_safe(path)
    try:
        data = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, json.JSONDecodeError) as err:
        require(False, f'Invalid JSON in {path.name}: {err}')
    require(isinstance(data, dict), f'Expected JSON object in {path.name}')
    return data


def non_empty_str(value):
    return isinstance(value, str) and bool(value.strip())


def valid_timestamps(obj, label):
    start = obj.get('start')
    stop = obj.get('stop')
    ok = (
        isinstance(start, int) and not isinstance(start, bool)
        and isinstance(stop, int) and not isinstance(stop, bool)
        and 0 <= start <= stop
    )
    require(ok, f'Invalid timestamps in {label}')


def verify_html(html_text, container_uuid, statuses, smoke):
    blocks = re.findall(r'<pre data-container-uuid="([^"]+)">([^<]*)</pre>', html_text)
    require(len(blocks) == 1, 'Missing or duplicate HTML scenario block')
    run_id, contents = blocks[0]
    require(run_id == container_uuid, 'HTML belongs to a different Allure run')
    expected = [
        f"{name.partition(' — ')[0]}: {status.upper()}"
        for name, status in statuses.items()
    ]
    require(sorted(unescape(contents).split('\n')) == sorted(expected), 'HTML and Allure scenario statuses differ')
    if smoke:
        gates = re.findall(r'<pre id="k6-gates">([^<]*)</pre>', html_text)
        require(len(gates) == 1 and gates[0], 'Missing or duplicate HTML gates')
        require(not any(line.endswith(': FAIL') for line in gates[0].splitlines()), 'Failed threshold in HTML')


def verify_artifacts(root, expected=None):
    reports = files(root / 'reports')
    artifacts = files(root / 'allure-results')
    if expected == {}:
        require(not reports and not artifacts, 'Unexpected files after invalid configuration')
        return

    def single(paths, suffix):
        matches = [path for path in paths if path.name.endswith(suffix)]
        require(len(matches) == 1, f'Expected one *{suffix} in {root}, found {len(matches)}')
        return matches[0]

    report = single(reports, '.html')
    require(len(reports) == 1, f'Unexpected extra files in {root / "reports"}')
    container = single(artifacts, '-container.json')
    attachment = single(artifacts, '-attachment.html')
    results = [p for p in artifacts if p.name.endswith('-result.json')]
    require(results and len(artifacts) == len(results) + 2, 'Missing results or unexpected files')

    html = read_bytes_safe(report)
    attachment_bytes = read_bytes_safe(attachment)
    require(html and html == attachment_bytes, 'Invalid HTML attachment')
    try:
        html_text = html.decode('utf-8')
    except UnicodeDecodeError as err:
        require(False, f'Invalid UTF-8 HTML report: {err}')
    lower_html = html_text.lower()
    require(
        '<!doctype html>' in lower_html and '<html' in lower_html and '</html>' in lower_html,
        'Incomplete or malformed HTML report',
    )

    data = load_json(container)
    container_uuid = data.get('uuid')
    require(non_empty_str(container_uuid) and container.name == container_uuid + '-container.json', 'Invalid container UUID')
    valid_timestamps(data, container.name)

    befores = data.get('befores')
    require(isinstance(befores, list) and len(befores) == 1 and isinstance(befores[0], dict), 'Invalid container befores')
    fixture = befores[0]
    valid_timestamps(fixture, f'{container.name} fixture')
    attachments = fixture.get('attachments')
    require(isinstance(attachments, list) and len(attachments) == 1 and isinstance(attachments[0], dict), 'Invalid fixture attachments')
    ref = attachments[0]
    require(
        fixture.get('name') == FIXTURE_NAME
        and fixture.get('status') == 'passed'
        and ref.get('source') == attachment.name
        and ref.get('type') == 'text/html',
        'Broken report fixture',
    )

    children = data.get('children')
    require(isinstance(children, list) and all(non_empty_str(c) for c in children), 'Invalid container children')

    by_uuid = {}
    by_name = {}
    selectors = set()
    for path in results:
        result = load_json(path)
        result_uuid = result.get('uuid')
        name = result.get('name')
        full_name = result.get('fullName')
        status = result.get('status')
        require(non_empty_str(result_uuid) and path.name == result_uuid + '-result.json', f'Invalid result UUID in {path.name}')
        require(non_empty_str(result.get('historyId')), f'Invalid historyId in {path.name}')
        require(non_empty_str(result.get('testCaseId')), f'Invalid testCaseId in {path.name}')
        require(non_empty_str(name) and name not in by_name, f'Invalid or duplicate result name in {path.name}')
        require(non_empty_str(full_name), f'Invalid fullName in {path.name}')
        require(non_empty_str(status), f'Invalid status in {path.name}')
        valid_timestamps(result, path.name)

        labels = result.get('labels')
        require(isinstance(labels, list) and labels, f'Missing labels in {path.name}')
        label_map = {}
        for item in labels:
            require(
                isinstance(item, dict) and non_empty_str(item.get('name')) and non_empty_str(item.get('value')),
                f'Invalid label in {path.name}',
            )
            label_map[item['name']] = item['value']
        require(REQUIRED_LABELS.issubset(label_map), f'Missing required labels in {path.name}')

        steps = result.get('steps')
        require(isinstance(steps, list) and steps, f'Missing steps in {path.name}')
        for step in steps:
            require(
                isinstance(step, dict) and non_empty_str(step.get('name')) and step.get('status') == status,
                f'Invalid step in {path.name}',
            )
            valid_timestamps(step, f'{path.name} step')

        by_uuid[result_uuid] = status
        by_name[name] = status
        selectors.add(full_name)

    require(len(selectors) == len(results), 'Duplicate fullName')
    require(sorted(by_uuid) == sorted(children), 'Container children mismatch')
    verify_html(html_text, container_uuid, by_name, smoke=expected is None)
    if expected is None:
        require(all(status == 'passed' for status in by_name.values()), f'Unexpected statuses: {by_name}')
    else:
        require(by_name == expected, f'Unexpected statuses: got {by_name}, expected {expected}')


def run_k6(work, docker, *args):
    container_name = None
    if docker:
        container_name = f'k6-verify-{uuid.uuid4().hex[:12]}'
        command = [
            'docker', 'run', '--rm', '--name', container_name, '--pull=never', '--network=none',
            '--user', f'{os.getuid()}:{os.getgid()}', '-v', f'{ROOT}:/src:ro',
            '-v', f'{work}:/out', '-w', '/out', IMAGE,
        ]
        source = Path('/src')
    else:
        command = ['k6']
        source = ROOT
    args = [str(source / arg) if arg.startswith('tests/') else arg for arg in args]
    env = {k: v for k, v in os.environ.items() if not k.startswith('K6_')}
    try:
        return subprocess.run(
            command + args,
            cwd=work,
            env=env,
            text=True,
            encoding='utf-8',
            errors='replace',
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=60,
        )
    except subprocess.TimeoutExpired:
        if container_name:
            with contextlib.suppress(OSError, subprocess.TimeoutExpired):
                subprocess.run(
                    ['docker', 'rm', '-f', container_name],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=10,
                )
        require(False, f'Timed out running: {" ".join(command + args)}')
    except OSError as err:
        require(False, f'Failed to run {command[0]}: {err}')


def verify_placeholder(work, docker):
    out = work / 'no-setup'
    for folder in ('reports', 'allure-results'):
        (out / folder).mkdir(parents=True)
    result = run_k6(
        out, docker, 'run', '-q', '--no-usage-report', '--include-system-env-vars=false',
        '--no-setup', '--block-hostnames=*', '-e', 'BASE_URL=https://dev.api.example.com',
        '-e', 'ITERATIONS=1', 'tests/example-simple.test.js',
    )
    require(
        result.returncode == 108 and 'Set BASE_URL' in result.stdout and 'http_reqs:' not in result.stdout,
        f'Placeholder without setup exited {result.returncode}\n{result.stdout}',
    )
    verify_artifacts(out, {'GET /api/v1/health — Проверка доступности': 'broken'})
    print('OK placeholder rejected without setup or HTTP')


def verify_report_isolation(work):
    mixed = work / 'mixed-reports'
    verify_artifacts(work / 'pass')
    shutil.copytree(work / 'pass', mixed)
    for folder in ('reports', 'allure-results'):
        source = next((work / 'failed-check' / folder).glob('*.html'))
        shutil.copyfile(source, next((mixed / folder).glob('*.html')))
    try:
        verify_artifacts(mixed)
    except SystemExit as error:
        if str(error) != 'HTML belongs to a different Allure run':
            raise
    else:
        require(False, 'Accepted HTML from a different run')
    print('OK mixed reports rejected')


def verify_framework(docker):
    for keep in ('reports/.gitkeep', 'allure-results/.gitkeep'):
        require((ROOT / keep).is_file(), f'Missing placeholder file: {keep}')

    expected_version = EXPECTED_DOCKER_VERSION if docker else EXPECTED_LOCAL_VERSION
    with tempfile.TemporaryDirectory(prefix='k6-verify-') as tmp:
        work = Path(tmp)
        version = run_k6(work, docker, 'version')
        require(version.returncode == 0, version.stdout)
        k6_lines = [
            line.strip()
            for line in version.stdout.splitlines()
            if re.match(r'^k6 v\S+', line.strip())
        ]
        version_line = k6_lines[-1] if k6_lines else version.stdout.strip()
        tokens = version_line.split()
        actual_version = tokens[1] if len(tokens) >= 2 else ''
        require(
            actual_version == expected_version,
            f'Expected k6 {expected_version}, got: {version_line}',
        )
        print(version_line)
        for script in ['tests/example-simple.test.js', 'tests/example-auth.test.js']:
            inspect = run_k6(work, docker, 'inspect', '--execution-requirements', script)
            require(inspect.returncode == 0, inspect.stdout)
        verify_placeholder(work, docker)
        for case, (code, statuses) in CASES.items():
            out = work / case
            for folder in ['reports', 'allure-results']:
                (out / folder).mkdir(parents=True)
            result = run_k6(
                out, docker, 'run', '-q', '--no-usage-report', '--include-system-env-vars=false',
                '-e', f'SELFCHECK_CASE={case}', 'tests/framework-selfcheck.test.js',
            )
            require(
                result.returncode == code and 'SELFCHECK PASSED' in result.stdout
                and 'SELFCHECK FAILED' not in result.stdout and 'source=stacktrace' not in result.stdout,
                f'{case} exited {result.returncode}, expected {code}\n{result.stdout}',
            )
            verify_artifacts(out, statuses)
            print(f'OK {case} (k6 exit {code})')
        verify_report_isolation(work)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Verify k6 self-checks or one isolated smoke run.')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--docker', action='store_true', help=f'Run with local image {IMAGE}')
    mode.add_argument('--artifacts', help='Check one run with reports/ and allure-results/')
    options = parser.parse_args()
    if options.artifacts is not None:
        require(non_empty_str(options.artifacts), 'Empty --artifacts path')
        verify_artifacts(Path(options.artifacts))
        print('OK artifacts')
    else:
        verify_framework(options.docker)
