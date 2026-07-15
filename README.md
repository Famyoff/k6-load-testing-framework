# k6 Load Testing Framework

Универсальный фреймворк для нагрузочного тестирования проектов ДРП на базе [Grafana k6](https://k6.io/).

> **поддерживает только HTTP/1.1 и HTTP/2**

## Quick Start

Команды выполняются из корня repository на macOS. Перед стартом установи точно k6 v0.57.0 из [pinned official release](https://github.com/grafana/k6/releases/tag/v0.57.0) или корпоративного mirror, а также Python >=3.9. Для v1.0.0-rc2 matrix acceptance нужен Docker Desktop.

```bash
set -e
test -z "${PYTHONOPTIMIZE:-}"
python3 -c 'import sys; assert sys.version_info >= (3, 9)'
test "$(k6 version | awk '{print $2}')" = "v0.57.0"
find reports allure-results -maxdepth 1 -type f ! -name .gitkeep -delete
k6 run --env SELFCHECK_CASE=pass tests/framework-selfcheck.test.js
test -s "$(find reports -maxdepth 1 -type f -name '*.html' -print -quit)"
python3 - <<'PY'
import json
from pathlib import Path

root = Path('allure-results')
results = {p.stem.removesuffix('-result'): p for p in root.glob('*-result.json')}
containers = list(root.glob('*-container.json'))
attachments = {p.name for p in root.glob('*-attachment.html')}
assert results and containers and attachments
for path in [*results.values(), *containers]:
    json.loads(path.read_text())
for path in containers:
    data = json.loads(path.read_text())
    assert all(child in results for child in data.get('children', []))
    for fixture in data.get('befores', []):
        for attachment in fixture.get('attachments', []):
            assert attachment['source'] in attachments
PY
```

Это offline self-check: он не делает project HTTP requests. Success — все команды дали exit code `0`, k6 показал threshold `PASS`, а integrity gate подтвердил связанные HTML, result, container и attachment. Любая ошибка останавливает flow; одного exit code k6 недостаточно.

До smoke замени endpoint paths в копии example-теста, подготовь реальные `BASE_URL`, `AUTH_URL` и users. `data/users.json` — только placeholder, его credentials не используются в реальном прогоне. Передай secrets через ignored/mounted `data/users.json` или environment-specific корпоративный secret mechanism, затем:

```bash
set -e
test -n "${BASE_URL:-}"
test -n "${AUTH_URL:-}"
python3 - <<'PY'
import json

with open('data/users.json') as source:
    users = json.load(source)
invalid = any(
    not user.get('username') or not user.get('password') or user['password'] == 'changeme'
    for user in users
)
if not users or invalid:
    raise SystemExit('replace placeholder users before smoke')
PY
k6 run --env ENV=dev --env PROFILE=smoke --env BASE_URL="$BASE_URL" --env AUTH_URL="$AUTH_URL" tests/example-auth.test.js
```

Недоступный endpoint, failed threshold/check или неполные artifacts — это failed smoke, а не допустимый success.

## Поддерживаемые runtime

- k6 v0.57.0 — обязательный локальный runtime.
- k6 v1.0.0-rc2 — поддерживаемый RC server runtime; для matrix acceptance нужен Docker Desktop.

Другие версии unsupported до отдельного matrix-run. k6 v2 меняет default summary schema; текущий legacy parser считается несовместимым до отдельной upgrade-spec и regression matrix.

## Структура проекта

```
k6-framework/
├── config/
│   ├── environments.js      — окружения (dev/test) + __ENV перезапись
│   └── profiles.js          — 6 профилей нагрузки
├── tests/
│   ├── example-simple.test.js   — минимальный пример (без авторизации)
│   ├── example-auth.test.js     — полный пример (с авторизацией)
│   ├── framework-selfcheck.test.js — самопроверка фреймворка (без HTTP)
│   └── domain/                  — вложенность по доменам (при необходимости)
│       └── endpoint.test.js
├── utils/
│   ├── check-response.js    — проверка HTTP-ответа через k6 check()
│   ├── debug-log.js         — логирование при DEBUG=true
│   ├── healthcheck.js       — проверка доступности перед тестом
│   ├── handle-summary.js    — HTML-отчёт + Allure результаты
│   ├── base-headers.js      — базовые HTTP-заголовки
│   └── auth-store.js        — управление сессиями (опциональный)
├── data/
│   └── users.json           — тестовые данные (SharedArray)
├── reporter/
│   └── k6-reporter.bundle.js   — минимальный локальный HTML-репортер
├── reports/                 — сгенерированные HTML-отчёты
├── allure-results/          — результаты для ТестОпс (генерируются автоматически)
└── README.md
```

## Профили нагрузки

Фреймворк включает 6 базовых профилей. Выбор через `--env PROFILE=<name>`:

| Профиль | Назначение | CLI-перезапись VUS/DURATION |
|---------|-----------|:--------------------------:|
| `smoke` | Быстрая проверка работоспособности (1 VU, 30s) | Да |
| `load` | Стандартная нагрузка (10 VU, 5m) | Да |
| `stress` | Ступенчатый рост до предела (до 100 VU) | Нет |
| `spike` | Резкий всплеск нагрузки | Нет |
| `soak` | Длительный тест на стабильность (10 VU, 30m) | Да |
| `constantRate` | Фиксированная частота запросов (10 rps) | Нет |

```bash
# Smoke-тест (по умолчанию)
k6 run --env ENV=dev tests/my-test.js

# Load-тест с кастомными параметрами
k6 run --env ENV=test --env PROFILE=load --env VUS=50 --env DURATION=10m tests/my-test.js

# Stress-тест (stages фиксированы)
k6 run --env ENV=test --env PROFILE=stress tests/my-test.js
```

## Конфигурация окружений

Файл `config/environments.js` содержит настройки для `dev` и `test`. Добавляй свои окружения по аналогии.

CLI-перезапись отдельных полей:
```bash
k6 run --env ENV=test --env BASE_URL=https://custom.api.com tests/my-test.js
```

## Thresholds

Пороговые значения **зависят от проекта** — заполняй из ТЗ. k6 checks сами по себе не меняют exit code; поэтому examples содержат обязательный gate `checks: ['rate==1']`. Performance thresholds задаёт проект. Примеры в `options`:

```js
export const options = Object.assign(getK6OptionsWithEnv(), {
  thresholds: {
    http_req_duration: ['p(95)<500'],    // 95% запросов быстрее 500ms
    http_req_failed: ['rate<0.01'],       // Менее 1% ошибок
    checks: ['rate>0.99'],                // Более 99% проверок пройдено
  },
});
```

Документация k6: https://grafana.com/docs/k6/latest/using-k6/thresholds/

## Авторизация (auth-store)

Опциональный модуль. Подключай только если проект требует авторизации.

### Как использовать

1. Реализуй функцию `authorize(username, password, env)` — специфичную логику входа в твой сервис
2. Вызови `preAuthenticateUsers()` в `setup()` — преавторизация всех пользователей
3. В VU-коде используй `getValidSession()` — автоматически проверяет TTL и рефрешит
4. При 401/403 используй `handleAuthError()` — автоматический refresh
5. Перенеси cookies из setup/refresh-сессии в `http.cookieJar()` для `env.baseUrl` до защищённого запроса; для bearer-only сессии это no-op

```js
import http from 'k6/http';
import { check } from 'k6';
import {
  applySessionCookies,
  preAuthenticateUsers,
  getValidSession,
} from '../utils/auth-store.js';

export function setup() {
  return { sessions: preAuthenticateUsers(env, users, authorize) };
}

export default function (data) {
  const session = getValidSession(user.username, data.sessions, env, authorize, user.password);
  if (!check(session, { 'AUTH /session: available': (value) => value !== null })) return;
  applySessionCookies(session, http.cookieJar(), env.baseUrl);
  const headers = getBaseHeaders(session.token);
  // ... запросы с headers
}
```

Настраиваемые константы в `auth-store.js`:
- `SESSION_LIFETIME_MINUTES = 10` — время жизни сессии
- `SESSION_REFRESH_THRESHOLD_MINUTES = 6` — порог обновления

`POST` и другие non-idempotent запросы после 401/403 автоматически не повторяй. Retry допустим только если стабильный idempotency key создан до первого запроса и без изменений используется при каждой попытке.

Tracked `data/users.json` содержит только placeholder credentials. Реальные credentials загружай из ignored/mounted data или через environment-specific secret mechanism.

Значения `setupTimeout` и `timeout` auth-запроса выбирай по числу пользователей, последовательной преавторизации и auth SLO конкретного проекта. `setupTimeout` должен покрывать healthcheck, суммарное время pre-auth и запас, а request `timeout` — допустимую длительность одной попытки; универсальных значений у framework нет.

Полный пример: `tests/example-auth.test.js`

## ТестОпс интеграция (Allure)

Фреймворк генерирует HTML минимальным локальным reporter и Allure-результаты только для runs с валидным `generateSummary()` config: `reportName`, `env` и непустой `scenarios`. Гарантия действует только после прохождения post-run artifact integrity gate из Quick Start. Output-каталоги tracked через `.gitkeep`.

### Что генерируется

- `*-result.json` — тест-кейс на каждый сценарий; при наличии `http_req_duration` его параметры называются `global.http_req_duration.*`. Это aggregate latency всего run, а не endpoint/test case; endpoint-level latency без tagged submetrics не публикуется.
- `*-container.json` — container с HTML-отчётом как setup-фикстура
- `*-attachment.html` — HTML-отчёт k6 (прикреплён к каждому тест-кейсу)

### Имена тест-кейсов

Формат: `METHOD /endpoint — Описание`

Пример: `GET /station_data — Получение данных станции`

Настраивается в `handleSummary()` через массив `scenarios`.

**Статус тест-кейса** определяется по checks самого сценария, если run-wide status не `broken`, non-check threshold не провален и нет unmatched failed check: часть имени до « — »
(`GET /station_data`) сопоставляется с именами checks (`GET /station_data: status 200`).
Поэтому имя сценария и `name` в `checkResponse()` должны начинаться одинаково.
Часть `METHOD /path` должна быть уникальна среди `scenarios`, даже если описания после `—` различаются.
Если подходящих checks нет — берётся общий статус прогона.

### Самопроверка фреймворка

После изменений в `utils/` прогони самопроверку (без HTTP-запросов):

```bash
k6 run tests/framework-selfcheck.test.js
```

### Загрузка результатов

**Локально (IDE плагин):**
Установи плагин Allure для IDE → открой папку `allure-results/`.

**CI (Jenkins):**
```bash
# Добавь в Jenkinsfile после запуска k6:
allurectl upload --project-id $ALLURE_PROJECT_ID allure-results/
```

Документация ТестОпс: https://docs.qatools.ru/

## Think time

Think time имитирует паузу пользователя между действиями.

| Профиль | Think time |
|---------|-----------|
| `load`, `soak` | Рекомендуется (реалистичная нагрузка) |
| `stress`, `spike` | НЕ использовать (нужна максимальная нагрузка) |
| `smoke` | Не критично |
| `constantRate` | Не применимо (частота задаётся executor) |

```js
function randomIntBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

sleep(randomIntBetween(1, 3));
```

Runtime remote imports запрещены: offline flow использует локальный helper или vendored code.

## Параллельные сценарии

Каждый тест-файл автономен и запускается отдельно. Для параллельного запуска — используй `options.scenarios`:

```js
export const options = {
  scenarios: {
    get_data: {
      executor: 'constant-vus',
      exec: 'getData',
      vus: 5,
      duration: '5m',
    },
    post_records: {
      executor: 'constant-vus',
      exec: 'postRecords',
      vus: 3,
      duration: '5m',
    },
  },
};

export function getData() { /* ... */ }
export function postRecords() { /* ... */ }
```

## Версионирование

Фреймворк — шаблонный репозиторий: **fork once, own forever**.

1. Клонируй/форкни фреймворк как стартовую точку
2. Далее проект живёт самостоятельно
3. Обновления — осознанные cherry-pick из тегированных релизов

Версии фиксируются через git tags (`v1.0`, `v1.1`).
