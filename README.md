# k6 Load Testing Framework

Шаблон нагрузочных тестов HTTP/1.1 и HTTP/2 для проектов ДРП. Скрипты выполняет Grafana k6. Runtime remote imports запрещены: все импорты локальные или встроенные, сборка и npm не нужны.

## С чего начать

Проверяем две версии k6 — [v0.57.0](https://github.com/grafana/k6/releases/tag/v0.57.0) и [v1.0.0-rc2](https://github.com/grafana/k6/releases/tag/v1.0.0-rc2). Вторая версия — релиз-кандидат. Остальные версии не проверены. k6 v2 пока не поддерживается: в v2 меняется default summary schema, поэтому текущий legacy-парсер `handleSummary()` несовместим с v2 — обновление на k6 v2 оформляется как отдельный future upgrade risk и требует отдельной `upgrade-spec`.

**Предварительные требования (macOS):** локальный `k6 v0.57.0`, Python 3.9+ (только стандартная библиотека) и Docker Desktop с локальным образом `grafana/k6:1.0.0-rc2` для проверки второй версии.

Из корня проекта запусти самопроверку без HTTP-запросов к стенду.

```bash
k6 version
python3 tests/verify.py
```

`python3 tests/verify.py` проверяет точную версию `k6`, наличие плейсхолдеров `reports/.gitkeep` и `allure-results/.gitkeep`, запускает `k6 inspect --execution-requirements` для обоих примеров, сверяет ожидаемые коды выхода k6 (`0` и `99`) и проверяет записанные артефакты (`reports/*.html`, `*-result.json`, `*-container.json`, `*-attachment.html`) в отдельных временных каталогах. При любом расхождении или отсутствующем файле проверка завершается ненулевым кодом. Ранее созданные отчёты сохраняются. Команда `python3 tests/verify.py --docker` проверяет `v1.0.0-rc2`, не скачивает образ и запускает контейнеры без сети.

Для быстрой диагностики одного случая есть `k6 run --no-usage-report tests/framework-selfcheck.test.js`. Он пишет в текущий каталог. Код выхода k6 сам по себе не подтверждает успешное выполнение `handleSummary()` и запись файлов.

## Первый запрос к стенду

1. Задай `BASE_URL` для своего сервиса и проверь путь `/api/v1/health` в [простом примере](tests/example-simple.test.js). Адреса на `example.com` в конфигурации служат заглушками.
2. Запусти одну итерацию. Отдельный каталог исключает попадание в отчёт результатов прошлых запусков.

```bash
root="$PWD"
run_dir="$(mktemp -d)" &&
mkdir "$run_dir/reports" "$run_dir/allure-results" &&
(
  cd "$run_dir" &&
  k6 run --no-usage-report --include-system-env-vars=false \
    -e PROFILE=smoke -e BASE_URL="${BASE_URL:?}" -e VUS=1 -e ITERATIONS=1 \
    "$root/tests/example-simple.test.js"
) &&
python3 tests/verify.py --artifacts "$run_dir"
```

Флаг `--include-system-env-vars=false` и явный `-e PROFILE=smoke` защищают сценарий от унаследованных переменных shell вроде `PROFILE=stress`. Отдельно проверь, что в окружении не экспортированы `K6_*`. Простой пример проверяет адрес и в `setup()`, и при первом входе каждого VU, поэтому пропуск `setup()` не разрешает нагрузку на заглушку.

Успешный smoke требует нулевого кода k6, пройденных порогов и `OK artifacts`. Режим `--artifacts` проверяет один прогон, требует статуса `passed` у всех результатов и сверяет HTML с вложением. UUID контейнера и статусы сценариев в HTML должны совпасть с JSON. Для старых отчётов без UUID в HTML потребуется новый прогон. Отчёты остаются в `$run_dir`.

## Структура проекта

| Путь | Назначение |
| --- | --- |
| [config/environments.js](config/environments.js) | Окружения `dev` и `test`, адреса API и авторизации |
| [config/profiles.js](config/profiles.js) | Профили нагрузки и обработка параметров |
| [tests/](tests/) | Два примера, самопроверка k6 и проверка файлов |
| [utils/check-response.js](utils/check-response.js), [utils/base-headers.js](utils/base-headers.js) | Проверки HTTP-статуса и JSON/Bearer-заголовки |
| [utils/healthcheck.js](utils/healthcheck.js), [utils/debug-log.js](utils/debug-log.js) | Проверка доступности и диагностика |
| [utils/auth-store.js](utils/auth-store.js), [data/users.json](data/users.json) | Сессии и пример формата учётных записей |
| [utils/handle-summary.js](utils/handle-summary.js), [reporter/](reporter/) | Консоль, HTML и результаты Allure для ТестОпс |

## Окружения и нагрузка

`ENV` выбирает окружение, по умолчанию `dev`. `BASE_URL` и `AUTH_URL` переопределяют его адреса. Допустимы HTTP(S), порт и префикс пути. Завершающие слеши снимаются. Логин с паролем в адресе, query и fragment отклоняются.

| `PROFILE` | Нагрузка | Можно задать `VUS`, `DURATION`, `ITERATIONS` |
| --- | --- | --- |
| `smoke` по умолчанию | 1 VU, 30 с | Да |
| `load` | 10 VU, 5 мин | Да |
| `stress` | Рост до 100 VU и снижение до нуля за 16 мин | Нет |
| `spike` | Всплеск до 100 VU, всего 2 мин 20 с | Нет |
| `soak` | 10 VU, 30 мин | Да |
| `constantRate` | 10 стартов итераций в секунду, 5 мин, от 10 до 50 VU | Нет |

`VUS` и `ITERATIONS` принимают положительные целые числа. `ITERATIONS` задаёт общее число итераций для всех VU и имеет приоритет над корректной `DURATION`. Число итераций должно быть не меньше числа VU. Примеры длительности — `30s`, `1m30s`, `1.5m`. Парсер принимает `500ms`, но у `constant-vus` минимальная длительность запуска на проверенных версиях — `1s`.

```bash
k6 inspect --execution-requirements -e PROFILE=stress tests/example-simple.test.js
k6 run -e ENV=test -e BASE_URL="${BASE_URL:?}" -e PROFILE=load -e VUS=10 -e DURATION=5m tests/example-simple.test.js
```

[Constant arrival rate](https://grafana.com/docs/k6/latest/using-k6/scenarios/executors/constant-arrival-rate/) управляет стартами итераций. В примере с авторизацией одна успешная итерация делает GET и POST. При 10 итерациях/с это около 20 прикладных запросов/с плюс авторизация и повторы. Следи за `dropped_iterations`. Добавлять паузу в конце итерации для этого профиля не нужно.

При фиксированном числе VU примеры выполняют следующую итерацию сразу. Для имитации действий человека добавь между ними `sleep(1 + Math.random() * 2)` с импортом `import { sleep } from 'k6'`. Даже один VU без пауз может дать заметную нагрузку.

## Проверки и пороги

`checkResponse(res, 200, 'GET /path')` записывает check и возвращает boolean. Оба примера требуют хотя бы одну завершённую итерацию и успешность всех checks. При исключении в VU они регистрируют провал проверки перед повторным выбросом ошибки. Сами [checks без thresholds](https://grafana.com/docs/k6/latest/using-k6/thresholds/) не определяют код выхода.

Пороги задержек и ошибок выбирай по требованиям сервиса. Например, для конкретного endpoint в примере с авторизацией можно задать такие параметры.

```js
export const options = Object.assign(getK6OptionsWithEnv(), {
  thresholds: {
    checks: ['rate==1'],
    iterations: ['count>0'],
    'http_req_duration{endpoint:/api/v1/data}': ['p(95)<500'],
    'http_req_failed{endpoint:/api/v1/data}': ['rate<0.01'],
  },
});
```

Общие HTTP-метрики включают запросы из `setup()`, авторизацию и повторы. При успешном повторе GET проверяется итоговый ответ, а исходный 401/403 остаётся в HTTP-метриках. Если используешь `execution.test.fail()`, дополнительно запиши failed check или метрику с порогом, чтобы причина попала в отчёт.

## Авторизация

[Полный пример](tests/example-auth.test.js) создаёт записи через `POST /api/v1/records`. Перед запуском проверь стенд, контракт логина и допустимость записи. Задай `BASE_URL`, `AUTH_URL` и `USERS_FILE`. Удобно передавать абсолютный путь к секрету, смонтированному в среде запуска. Относительный путь разрешается от тестового файла.

В Git лежит только [формат данных](data/users.json). Не подставляй пароли в отслеживаемый файл. При пустом массиве или пароле `changeme` пример останавливается до HTTP.

Если используешь локальные credentials, создай исключённый из Git файл и задай путь из корня проекта командой `USERS_FILE="$PWD/data/users.local.json"`. Для смонтированного секрета оставь заданный в окружении `USERS_FILE`.

```bash
root="$PWD"
run_dir="$(mktemp -d)" &&
mkdir "$run_dir/reports" "$run_dir/allure-results" &&
(
  cd "$run_dir" &&
  k6 run --no-usage-report --include-system-env-vars=false \
    -e PROFILE=smoke -e BASE_URL="${BASE_URL:?}" -e AUTH_URL="${AUTH_URL:?}" \
    -e USERS_FILE="${USERS_FILE:?}" -e VUS=1 -e ITERATIONS=1 \
    "$root/tests/example-auth.test.js"
) &&
python3 tests/verify.py --artifacts "$run_dir"
```

- `setup()` проверяет доступность, затем авторизует пользователей последовательно. Healthcheck принимает 200–399. Бюджет по умолчанию составляет 40 с на healthcheck, по 10 с на логин и 10 с запаса. Для своего сервиса настрой таймауты по его SLO.
- При полном отказе логина запуск останавливается. При частичном отказе затронутый VU пробует войти сам. Пользователи распределяются по кругу. Если сервис допускает одну сессию на пользователя, обеспечь отдельную учётную запись на каждый VU.
- `getValidSession()` возвращает сессию или `null`. При `null` зафиксируй failed check и заверши итерацию до защищённого запроса. Кэш изолирован по VU, окружению и логину. Сессии из `preAuthenticateUsers()` содержат `scope`. Если создаёшь сессии вручную без `scope`, за выбор окружения отвечает вызывающий код.
- После 6 минут начинается обновление. До 10 минут разрешён запасной вариант с прежней сессией, если сервер её не отклонял. При 401/403 сессия отзывается. GET повторяется максимум один раз. При повторном отказе или неудачном обновлении POST пропускается. Автоматического повтора POST и других non-idempotent запросов нет: retry допустим только если стабильный `idempotency key` создан до первого запроса и без изменений используется на повторе.
- При переносе cookies вызови `applySessionCookies(session, jar, loginUrl)` с исходным URL логина. Тот же `jar` передай в параметры защищённых запросов. Cookie без `Domain` остаётся на хосте логина. Между разными хостами работают только подходящие доменные cookies. Остаток положительного `Max-Age` округляется вниз до целых секунд. Если осталось меньше секунды, cookie удаляется. При нестандартной дате в `Expires` проверь `res.cookies` в своей версии k6. Например, обе проверенные версии проигнорировали двузначный год в `26-Dec-26` от nginx.
- `DEBUG=true` включает диагностику. Не помещай секреты в путь URL, текст сообщений, имена checks или теги. Фильтрация логов не распространяется на сырую трассировку HTTP.

## Отчёты и ТестОпс

[generateSummary()](utils/handle-summary.js) требует `reportName`, `env` и непустой список `scenarios`. Для каждого сценария задай `name` в формате `METHOD /path — Описание` и `suite`. Поле `subSuite` необязательно. Пара `METHOD /path` должна быть уникальна и точно совпадать с именем в `checkResponse()`.

- Без выполненных итераций все сценарии получают `broken`. Если k6 показал `checks: 0 passed, 0 failed`, порог `rate==1` может выглядеть пройденным. В таком прогоне отсутствие проверок даёт `broken` даже без строгого режима.
- Провал порога производительности, непривязанная ошибка check или нарушение порога по `checks`/`checks{...}`, не сводящегося к доле/числу ошибок проверок (например, `rate<0.5` или `rate<1`, даже при наличии неуспешных проверок), дают `failed` всем сценариям. В остальных случаях учитываются проверки конкретного сценария.
- В обоих примерах включено `requireScenarioChecks: true`. При отсутствии проверок сценарий получает `broken`, если нет общего сбоя. Для совместимости при отключённой опции сценарий без проверок наследует общий статус. Опция влияет на отчёт, код выхода k6 задают пороги.

Каталоги `reports/` и `allure-results/` отслеживаются в Git через `.gitkeep` (содержимое отчётов игнорируется). Каталог `reports/` содержит [минимальный локальный HTML-отчёт](reporter/README.md). В `allure-results/` записываются JSON на каждый сценарий, общий контейнер и HTML-вложение. Гарантия наличия валидных Allure-артефактов распространяется только на запуски с валидной непустой конфигурацией `generateSummary()`, прошедшие post-run проверку файлов (`python3 tests/verify.py --artifacts "$run_dir"`). Параметры `global.http_req_duration.*` относятся ко всему прогону. Время начала и конца у сценариев также общее.

Теперь `fullName` имеет вид `k6.<reportName>.<METHOD /path>`. Ранее у разных путей с одним методом и группой мог быть одинаковый селектор. Алгоритм `historyId` и `testCaseId` сохранён. При обновлении проверь привязку существующих тест-кейсов в [ТестОпс](https://docs.qatools.ru/troubleshooting/).

Для загрузки задай `ALLURE_ENDPOINT`, `ALLURE_PROJECT_ID` и `ALLURE_TOKEN` через секреты CI. Передавай только каталог текущего запуска. В CI сохраняй исходный код выхода k6, даже если публикация выполняется после падения теста.

```bash
testopsctl upload "${run_dir:?}/allure-results"
```

См. [справочник testopsctl](https://docs.qatools.ru/ecosystem/testopsctl/reference) и [параметры существующей интеграции allurectl](https://docs.qatools.ru/ecosystem/allurectl/import/parameters/).

## Параллельные сценарии

Для параллельного запуска внутри одного файла задай `options.scenarios` с отдельными функциями `exec`. Пример конфигурации для двух уже объявленных экспортируемых функций `getData` и `postRecords`.

```js
export const options = {
  scenarios: {
    get_data: { executor: 'constant-vus', exec: 'getData', vus: 5, duration: '5m' },
    post_records: { executor: 'constant-vus', exec: 'postRecords', vus: 3, duration: '5m' },
  },
  thresholds: { checks: ['rate==1'], iterations: ['count>0'] },
};
```

`options.scenarios` задаёт исполнителей k6. Список `scenarios` в `generateSummary()` определяет тест-кейсы для отчёта. Они могут различаться.

## Обновления

Фреймворк используется как шаблон. После форка проект развивается самостоятельно, нужные изменения переносятся выборочно через `git cherry-pick`.
