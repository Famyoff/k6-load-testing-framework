# Минимальный локальный k6 HTML Reporter

`k6-reporter.bundle.js` — legacy filename текущей минимальной локальной реализации. Она строит простой HTML из aggregate-метрик k6 и входит в mandatory offline flow. Файл не является full third-party reporter.

## Использование

```js
import { htmlReport } from '../reporter/k6-reporter.bundle.js';
```

Файл импортируется как ES-модуль в k6 runtime без npm, build step и сетевых зависимостей.

## Optional full reporter

Full reporter остаётся отдельным upgrade. При его внедрении рядом с кодом обязательно фиксируются exact upstream release URL, version, SHA-256 и license notice; checksum проверяется до commit. Текущий mandatory flow не требует этого upgrade.
