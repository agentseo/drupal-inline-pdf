# Inline PDF

Инлайн-просмотрщик PDF для Drupal 10/11: каждая страница рендерится в `<canvas>`,
поверх — прозрачный текстовый слой (работает выделение и поиск браузера), сверху
тулбар: зум, «по ширине», номер страницы с навигацией, поворот на 90°, полный экран.

Без `<iframe>`, без CDN, без каталога `/libraries`: PDF.js 4.10.38 вендорен внутри
модуля и грузится `import()` относительно `import.meta.url`, поэтому модуль работает
из любого каталога (`modules/custom`, `modules/contrib`, профиль) без настроек путей.

## Установка

Composer (VCS-репозиторий):

```bash
composer config repositories.drupal-inline-pdf vcs https://github.com/agentseo/drupal-inline-pdf
composer require agentseo/inline_pdf:dev-main
drush en inline_pdf
```

Или просто скопировать каталог модуля в `web/modules/custom/inline_pdf` и:

```bash
drush en inline_pdf
```

## Использование

### 1. Формат отображения поля (без кода)

Manage display у поля типа **File** → формат **Inline PDF viewer (with toolbar)**.
В настройках формата можно задать подпись над просмотрщиком. Не-PDF значения
(архив, DWG) формат пропускает — они не превращаются в просмотрщик.

### 2. Из Twig

```twig
{{ attach_library('inline_pdf/viewer') }}
<div class="inline-pdf" data-pdf-url="{{ file_url(node.field_pdf.entity.fileUri) }}">
  <div class="inline-pdf__loading">Загрузка документа…</div>
</div>
```

### 3. Из PHP (render array)

```php
$build['doc'] = [
  '#theme' => 'inline_pdf',
  '#url' => $file->createFileUrl(),
  '#label' => 'Паспорт изделия',
  '#attached' => ['library' => ['inline_pdf/viewer']],
];
```

### Подписи кнопок

Дефолты английские и проходят через `t()`. На сайте без модуля `locale` перевода не
будет, поэтому любую подпись можно передать данными — атрибутом `data-labels`
(ключи: `toolbar`, `prev`, `next`, `pageInput`, `zoomOut`, `zoomIn`, `fit`, `rotate`,
`full`, `error`, `download`; битый JSON игнорируется, остаются дефолты):

```twig
<div class="inline-pdf" data-pdf-url="{{ url }}"
     data-labels='{"prev":"Предыдущая страница","full":"Во весь экран"}'></div>
```

Через theme hook — переменной `labels`:

```php
'#labels' => ['prev' => 'Предыдущая страница', 'full' => 'Во весь экран'],
```

## Разметка и классы

| Класс | Назначение |
|---|---|
| `.inline-pdf[data-pdf-url]` | контейнер, который ищет behavior `Drupal.behaviors.inlinePdf` |
| `.inline-pdf__loading` | серверный плейсхолдер; удаляется после первой страницы |
| `.inline-pdf__error` | появляется при ошибке рендера, со ссылкой на скачивание |
| `.inline-pdf__toolbar` | тулбар: `__group`, `__btn`, `__counter`, `__pageinput`, `__zoom` |
| `.inline-pdf__pages` / `.inline-pdf__page` | контейнер страниц и отдельная страница |

CSS берёт цвета из переменных темы (`--acc`, `--line`, `--ink`, `--mut`, `--bg`, `--r`)
с нейтральными фолбэками, поэтому в своей теме тулбар наследует акцентный цвет.

Тулбар липкий (`position: sticky`) — на документе из 20+ страниц к нужной странице
иначе не перейти, не прокрутив обратно наверх. Номер страницы — поле ввода: «15» +
Enter прыгает на 15-ю. Если в теме есть липкая шапка, её высоту нужно отдать
переменной, иначе тулбар уедет под шапку:

```css
:root { --inline-pdf-sticky-top: 56px; }
```

## Ограничения

- Сканы без текстового слоя рендерятся, но поиска по ним нет — в PDF нет текста (OCR модуль не делает).
- Перерисовка при смене зума/поворота линейна по числу страниц: на очень больших PDF заметна задержка.
- `requestFullscreen` поддержан не везде (iOS Safari для не-video) — там кнопка просто не срабатывает.
- Расширение вендора — `.js`, а не `.mjs`: часть nginx-сборок отдаёт `.mjs` как
  `application/octet-stream`, и браузер отклоняет ES-модуль по strict MIME.

## Большие сканы: Range-запросы и линеаризация

Модуль запрашивает PDF с `disableAutoFetch` — PDF.js качает через HTTP Range только
те диапазоны байт, что нужны видимым страницам. Два условия сервера:

1. **Не сжимать PDF.** nginx по умолчанию иногда отдаёт `application/pdf` с
   `Content-Encoding: gzip` — при любом не-identity кодировании PDF.js обязан
   отключить Range-запросы и скачивает файл целиком. Для сканов gzip даёт ~5%,
   а постраничную загрузку убивает полностью:

   ```nginx
   location ~* \.pdf$ { gzip off; }
   ```

2. **Линеаризованный PDF** («fast web view»): служебные таблицы первой страницы
   в начале файла. Нелинеаризованный скан рендерится только после полной загрузки,
   линеаризованный — после первых сотен килобайт:

   ```bash
   qpdf --linearize input.pdf output.pdf
   # или python: pikepdf.open(src).save(dst, linearize=True)
   ```

Пока файл качается, плейсхолдер показывает прогресс («Загрузка 3,2 / 12,6 MB»).

## Почему не contrib

- [`pdf`](https://www.drupal.org/project/pdf) (8.x-1.3, ^10||^11, ~8400 сайтов) показывает
  штатный `viewer.html` из дистрибутива PDF.js **в iframe** и требует вручную положить
  сборку в `/libraries`. Текст документа не попадает в DOM страницы.
- [`pdf_to_canvas`](https://www.drupal.org/project/pdf_to_canvas) (1.0.3, до ^10, 40 сайтов,
  **не покрыт** security advisory policy) тянет `pdf.js` с CDN и не даёт ни тулбара,
  ни текстового слоя.
- `viewerjs_formatter` — тоже iframe-обёртка вокруг ViewerJS.

Этот модуль нужен, когда важны инлайн-текст в DOM (поиск браузером по документу),
отсутствие iframe, self-host без внешних запросов и тулбар в стиле темы.
