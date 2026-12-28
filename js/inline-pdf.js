/**
 * inline-pdf.js — постраничный рендер PDF в браузере (canvas + textLayer) с тулбаром.
 *
 * Для каждого контейнера `.inline-pdf[data-pdf-url]` грузим PDF через self-hosted
 * PDF.js и рисуем страницы рядом с экраном в <canvas>, поверх у всех страниц —
 * textLayer (прозрачный выделяемый/находимый Ctrl+F текст). Никакого iframe: документ живёт в DOM
 * страницы, поиск браузера работает по нему, оформление наследует тему.
 *
 * Тулбар (свой, НЕ штатный viewer.html из дистрибутива PDF.js — тот требует iframe
 * и лишает страницу текстового слоя): зум −/+ с индикатором, «по ширине»,
 * поворот на 90°, навигация «‹ N / M ›», полноэкранный режим.
 *
 * Вендор грузится dynamic import() относительно import.meta.url, поэтому модуль
 * работает из любого каталога без drupalSettings и без хардкода путей.
 *
 * Drupal/once берём из глобалей (window): в ES-module они не импортируются, но
 * присутствуют на странице (зависимости core/drupal, core/once).
 */

(function (Drupal, once) {
  "use strict";

  // Максимальный масштаб режима «по ширине» (чтобы не раздувать canvas на
  // крупных PDF при широком контейнере).
  var MAX_FIT_SCALE = 1.5;

  // Ступени зума — МНОЖИТЕЛИ к масштабу «по ширине». FIT_INDEX = 1.0 (= по ширине).
  var ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3];
  var FIT_INDEX = 2;

  // Абсолютный потолок масштаба рендера: canvas шире этого при devicePixelRatio 2
  // начинает упираться в лимиты площади canvas в мобильных браузерах.
  var MAX_ABS_SCALE = 4;

  // Ленивая загрузка вендора: один общий промис на страницу.
  var pdfjsPromise = null;

  /**
   * Загрузить PDF.js относительно текущего файла (import.meta.url) и настроить
   * worker. Повторные вызовы переиспользуют промис.
   *
   * @return {Promise<Object>} модуль pdfjsLib
   */
  function loadPdfjs() {
    if (!pdfjsPromise) {
      var libUrl = new URL("./vendor/pdfjs/pdf.js", import.meta.url).href;
      var workerUrl = new URL(
        "./vendor/pdfjs/pdf.worker.js",
        import.meta.url
      ).href;
      pdfjsPromise = import(libUrl).then(function (lib) {
        lib.GlobalWorkerOptions.workerSrc = workerUrl;
        return lib;
      });
    }
    return pdfjsPromise;
  }

  /**
   * Состояние одного просмотрщика.
   *
   * @typedef {Object} ViewerState
   * @property {HTMLElement} root — .inline-pdf
   * @property {HTMLElement} pagesEl — .inline-pdf__pages
   * @property {Object} lib — модуль pdfjsLib
   * @property {Object} pdf — PDFDocumentProxy
   * @property {number} zoomIndex — индекс в ZOOM_STEPS
   * @property {number} rotation — 0 | 90 | 180 | 270
   * @property {number} current — текущая страница (1-based)
   * @property {number} token — счётчик раскладок (отмена устаревших)
   * @property {number} width — ширина, под которую сделана раскладка
   * @property {Object} sizes — размеры прочитанных страниц без масштаба
   * @property {Object} texts — прочитанный текст страниц
   * @property {HTMLElement[]} pages — места страниц по номерам
   * @property {Set<number>} near — страницы рядом с экраном
   * @property {Map<number, Object>} drawn — нарисованные: canvas и RenderTask
   * @property {Set<number>} failed — страницы, которые не удалось нарисовать
   * @property {boolean} painting — идёт рисование
   * @property {Object} ui — ссылки на элементы тулбара
   * @property {IntersectionObserver} observer — текущая страница
   * @property {IntersectionObserver} nearby — страницы рядом с экраном
   */

  /**
   * Размер страницы на экране: масштаб «по ширине» × зум, с учётом поворота.
   *
   * @param {ViewerState} st
   * @param {number} num — номер страницы (1-based)
   * @return {{scale: number, width: number, height: number}}
   */
  function pageBox(st, num) {
    // Пока страница не прочитана, она считается такой же, как первая.
    var size = st.sizes[num] || st.sizes[1];
    var turned = st.rotation % 180 !== 0;
    var w = turned ? size.height : size.width;
    var h = turned ? size.width : size.height;
    var scale = Math.min(
      MAX_ABS_SCALE,
      Math.min(MAX_FIT_SCALE, st.width / w) * ZOOM_STEPS[st.zoomIndex]
    );
    return {
      scale: scale,
      width: Math.floor(w * scale),
      height: Math.floor(h * scale),
    };
  }

  /**
   * Прочитать страницу и запомнить её размер.
   *
   * @param {ViewerState} st
   * @param {number} num
   * @return {Promise<Object>} PDFPageProxy
   */
  async function readPage(st, num) {
    var page = await st.pdf.getPage(num);
    if (!st.sizes[num]) {
      var view = page.getViewport({ scale: 1, rotation: 0 });
      st.sizes[num] = { width: view.width, height: view.height };
    }
    return page;
  }

  /**
   * Подогнать место страницы под её размер.
   *
   * @param {ViewerState} st
   * @param {number} num
   */
  function fitPage(st, num) {
    var box = pageBox(st, num);
    var el = st.pages[num];
    if (el.style.width !== box.width + "px") {
      el.style.width = box.width + "px";
    }
    if (el.style.height !== box.height + "px") {
      el.style.height = box.height + "px";
    }
  }

  /**
   * Нарисовать страницу на canvas.
   *
   * @param {ViewerState} st
   * @param {number} num
   * @param {number} token — раскладка, для которой начат рендер
   */
  async function drawPage(st, num, token) {
    var page = await readPage(st, num);
    if (token !== st.token || !st.near.has(num)) {
      return;
    }
    fitPage(st, num);
    var viewport = page.getViewport({
      scale: pageBox(st, num).scale,
      rotation: st.rotation,
    });
    var dpr = window.devicePixelRatio || 1;
    var canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);
    canvas.style.width = Math.floor(viewport.width) + "px";
    canvas.style.height = Math.floor(viewport.height) + "px";
    var ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);

    var task = page.render({ canvasContext: ctx, viewport: viewport });
    st.drawn.set(num, { canvas: canvas, task: task });
    st.pages[num].prepend(canvas);
    try {
      await task.promise;
    } catch (err) {
      // Отмена при смене раскладки или уходе страницы с экрана — ожидаема.
      if (!err || err.name !== "RenderingCancelledException") {
        throw err;
      }
    }
  }

  /**
   * Убрать canvas страницы и сразу отдать его память.
   *
   * @param {ViewerState} st
   * @param {number} num
   */
  function releasePage(st, num) {
    var item = st.drawn.get(num);
    if (!item) {
      return;
    }
    st.drawn.delete(num);
    item.task.cancel();
    item.canvas.remove();
    item.canvas.width = 0;
    item.canvas.height = 0;
  }

  /**
   * Рисовать по одной странице рядом с экраном, ближайшие к текущей — первыми.
   *
   * @param {ViewerState} st
   */
  async function paint(st) {
    if (st.painting) {
      return;
    }
    st.painting = true;
    for (;;) {
      var queue = Array.from(st.near).filter(function (num) {
        return !st.drawn.has(num) && !st.failed.has(num);
      });
      if (!queue.length) {
        break;
      }
      queue.sort(function (a, b) {
        return Math.abs(a - st.current) - Math.abs(b - st.current);
      });
      try {
        await drawPage(st, queue[0], st.token);
      } catch (err) {
        st.failed.add(queue[0]);
        if (window.console && console.error) {
          console.error("[inlinePdf] page " + queue[0] + " failed:", err);
        }
      }
    }
    st.painting = false;
  }

  /**
   * Текстовый слой всех страниц: по нему ищет браузер (Ctrl+F).
   *
   * @param {ViewerState} st
   * @param {number} token
   */
  async function fillText(st, token) {
    for (var num = 1; num <= st.pdf.numPages; num++) {
      // Пауза между страницами: прокрутка и рисование важнее.
      await new Promise(function (resolve) {
        window.setTimeout(resolve, st.painting ? 60 : 0);
      });
      var page = await readPage(st, num);
      if (token !== st.token) {
        return;
      }
      fitPage(st, num);
      if (!st.texts[num]) {
        st.texts[num] = await page.getTextContent();
        if (token !== st.token) {
          return;
        }
      }
      var viewport = page.getViewport({
        scale: pageBox(st, num).scale,
        rotation: st.rotation,
      });
      var layer = document.createElement("div");
      layer.className = "textLayer";
      // PDF.js v4 textLayer требует CSS-переменную масштаба.
      layer.style.setProperty("--scale-factor", viewport.scale);
      st.pages[num].appendChild(layer);
      var options = {
        textContentSource: st.texts[num],
        container: layer,
        viewport: viewport,
      };
      // v4 API; старый renderTextLayer — если в вендоре нового нет.
      if (typeof st.lib.TextLayer === "function") {
        await new st.lib.TextLayer(options).render();
      } else if (typeof st.lib.renderTextLayer === "function") {
        await st.lib.renderTextLayer(options).promise;
      }
      if (token !== st.token) {
        return;
      }
    }
  }

  /**
   * Разложить страницы заново (первый показ, зум, поворот, ширина): места под
   * все страницы сразу, рисуются только те, что рядом с экраном.
   *
   * @param {ViewerState} st
   * @param {number} [keepPage] — страница, к которой вернуть скролл
   */
  function rerender(st, keepPage) {
    st.token++;
    st.observer.disconnect();
    st.nearby.disconnect();
    st.near.clear();
    st.failed.clear();
    Array.from(st.drawn.keys()).forEach(function (num) {
      releasePage(st, num);
    });

    // Тема может отдать увеличенному документу больше места.
    st.root.classList.toggle("inline-pdf--zoomed", st.zoomIndex > FIT_INDEX);
    // Полезная ширина — ширина контейнера страниц: тема может её ограничить.
    st.width = st.pagesEl.clientWidth || st.width || 800;
    st.pages = [];
    var list = document.createDocumentFragment();
    for (var num = 1; num <= st.pdf.numPages; num++) {
      var el = document.createElement("div");
      el.className = "inline-pdf__page";
      el.dataset.page = String(num);
      st.pages[num] = el;
      fitPage(st, num);
      list.appendChild(el);
    }
    st.pagesEl.replaceChildren(list);
    if (keepPage) {
      goToPage(st, keepPage, false);
    }
    st.pages.forEach(function (el) {
      st.observer.observe(el);
      st.nearby.observe(el);
    });
    fillText(st, st.token).catch(function (err) {
      // Без текстового слоя документ всё равно читается.
      if (window.console && console.error) {
        console.error("[inlinePdf] text layer failed:", err);
      }
    });
  }

  /**
   * Проскроллить к странице.
   *
   * @param {ViewerState} st
   * @param {number} num
   * @param {boolean} smooth
   */
  function goToPage(st, num, smooth) {
    var clamped = Math.min(Math.max(num, 1), st.pdf.numPages);
    var target = st.pagesEl.querySelector(
      '.inline-pdf__page[data-page="' + clamped + '"]'
    );
    if (!target) {
      return;
    }
    target.scrollIntoView({
      block: "start",
      behavior: smooth ? "smooth" : "auto",
    });
    setCurrent(st, clamped);
  }

  /**
   * Обновить индикатор текущей страницы.
   *
   * @param {ViewerState} st
   * @param {number} num
   */
  function setCurrent(st, num) {
    st.current = num;
    if (st.ui.pageNow && document.activeElement !== st.ui.pageNow) {
      st.ui.pageNow.value = String(num);
    }
  }

  /**
   * Обновить индикатор зума и доступность кнопок.
   *
   * @param {ViewerState} st
   */
  function setZoomLabel(st) {
    if (st.ui.zoomLabel) {
      st.ui.zoomLabel.textContent =
        Math.round(ZOOM_STEPS[st.zoomIndex] * 100) + "%";
    }
    if (st.ui.zoomOut) {
      st.ui.zoomOut.disabled = st.zoomIndex === 0;
    }
    if (st.ui.zoomIn) {
      st.ui.zoomIn.disabled = st.zoomIndex === ZOOM_STEPS.length - 1;
    }
  }

  /**
   * Кнопка тулбара.
   *
   * @param {string} label — видимый текст/символ ('' для SVG-кнопки)
   * @param {string} title — tooltip + aria-label
   * @param {Function} onClick
   * @return {HTMLButtonElement}
   */
  function button(label, title, onClick) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = "inline-pdf__btn";
    b.textContent = label;
    b.title = title;
    b.setAttribute("aria-label", title);
    b.addEventListener("click", onClick);
    return b;
  }

  /**
   * Кнопка с inline-SVG вместо символа. Нужна там, где Unicode-глиф ненадёжен:
   * ⛶ (U+26F6) отсутствует в системных шрифтах Windows/Android и отрисовывается
   * «тофу»-прямоугольником.
   *
   * @param {string} paths — разметка путей внутри <svg>
   * @param {string} title — tooltip + aria-label
   * @param {Function} onClick
   * @return {HTMLButtonElement}
   */
  function iconButton(paths, title, onClick) {
    var b = button("", title, onClick);
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("width", "14");
    svg.setAttribute("height", "14");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.6");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.innerHTML = paths;
    b.appendChild(svg);
    return b;
  }

  // Подписи по умолчанию (английские, как принято для контриба). Сайт без
  // модуля locale ничего не переведёт, поэтому любую подпись можно
  // переопределить атрибутом data-labels на контейнере:
  //   data-labels='{"prev":"Предыдущая страница","full":"Во весь экран"}'
  var DEFAULT_LABELS = {
    toolbar: "Document view controls",
    prev: "Previous page",
    next: "Next page",
    pageInput: "Page number",
    zoomOut: "Zoom out",
    zoomIn: "Zoom in",
    fit: "Fit width",
    rotate: "Rotate 90°",
    full: "Full screen",
    error: "Unable to display the PDF.",
    download: "Download the file",
  };

  /**
   * Подписи для одного просмотрщика: дефолт → Drupal.t() → data-labels.
   *
   * @param {HTMLElement} el — .inline-pdf
   * @return {Object} карта подписей
   */
  function resolveLabels(el) {
    var labels = {};
    Object.keys(DEFAULT_LABELS).forEach(function (key) {
      labels[key] = Drupal.t(DEFAULT_LABELS[key]);
    });
    if (el.dataset.labels) {
      try {
        var custom = JSON.parse(el.dataset.labels);
        Object.keys(custom).forEach(function (key) {
          if (custom[key]) {
            labels[key] = String(custom[key]);
          }
        });
      } catch (e) {
        // Битый JSON не должен ломать просмотрщик — остаются дефолты.
        if (window.console && console.warn) {
          console.warn("[inlinePdf] invalid data-labels JSON:", e);
        }
      }
    }
    return labels;
  }

  /**
   * Построить тулбар и привесить обработчики.
   *
   * @param {ViewerState} st
   */
  function buildToolbar(st) {
    var bar = document.createElement("div");
    bar.className = "inline-pdf__toolbar";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", st.labels.toolbar);

    // ── Навигация по страницам ──
    var nav = document.createElement("div");
    nav.className = "inline-pdf__group";
    var prev = button("‹", st.labels.prev, function () {
      goToPage(st, st.current - 1, true);
    });
    var next = button("›", st.labels.next, function () {
      goToPage(st, st.current + 1, true);
    });
    // Номер страницы — редактируемое поле: ввод «15» + Enter прыгает на 15-ю
    // страницу. Только кнопки ‹ › на документе из 20+ страниц бесполезны.
    var counter = document.createElement("span");
    counter.className = "inline-pdf__counter";
    var now = document.createElement("input");
    now.className = "inline-pdf__pageinput";
    now.type = "number";
    now.min = "1";
    now.max = String(st.pdf.numPages);
    now.step = "1";
    now.inputMode = "numeric";
    now.value = "1";
    now.title = st.labels.pageInput;
    now.setAttribute("aria-label", st.labels.pageInput);
    var commit = function () {
      var num = parseInt(now.value, 10);
      if (isNaN(num)) {
        now.value = String(st.current);
        return;
      }
      goToPage(st, num, true);
      now.value = String(st.current);
    };
    now.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
        now.blur();
      }
    });
    now.addEventListener("change", commit);
    now.addEventListener("blur", commit);
    now.addEventListener("focus", function () {
      now.select();
    });
    counter.appendChild(now);
    counter.appendChild(document.createTextNode("/ " + st.pdf.numPages));
    nav.appendChild(prev);
    nav.appendChild(counter);
    nav.appendChild(next);

    // ── Зум ──
    var zoom = document.createElement("div");
    zoom.className = "inline-pdf__group";
    var zoomOut = button("−", st.labels.zoomOut, function () {
      if (st.zoomIndex > 0) {
        st.zoomIndex--;
        setZoomLabel(st);
        rerender(st, st.current);
      }
    });
    var zoomLabel = document.createElement("span");
    zoomLabel.className = "inline-pdf__zoom";
    var zoomIn = button("+", st.labels.zoomIn, function () {
      if (st.zoomIndex < ZOOM_STEPS.length - 1) {
        st.zoomIndex++;
        setZoomLabel(st);
        rerender(st, st.current);
      }
    });
    var fit = button("⤢", st.labels.fit, function () {
      st.zoomIndex = FIT_INDEX;
      setZoomLabel(st);
      rerender(st, st.current);
    });
    zoom.appendChild(zoomOut);
    zoom.appendChild(zoomLabel);
    zoom.appendChild(zoomIn);
    zoom.appendChild(fit);

    // ── Поворот + полный экран ──
    var view = document.createElement("div");
    view.className = "inline-pdf__group";
    var rotate = button("⟳", st.labels.rotate, function () {
      st.rotation = (st.rotation + 90) % 360;
      rerender(st, st.current);
    });
    var full = iconButton(
      '<path d="M6 2H2v4M10 2h4v4M6 14H2v-4M10 14h4v-4"/>',
      st.labels.full,
      function () {
        if (document.fullscreenElement === st.root) {
          document.exitFullscreen();
        } else if (st.root.requestFullscreen) {
          st.root.requestFullscreen().then(function () {
            // В полном экране полезная ширина иная — пересчитать «по ширине».
            rerender(st, st.current);
          });
        }
      }
    );
    view.appendChild(rotate);
    view.appendChild(full);

    bar.appendChild(nav);
    bar.appendChild(zoom);
    bar.appendChild(view);
    st.root.insertBefore(bar, st.pagesEl);

    st.ui = {
      pageNow: now,
      zoomLabel: zoomLabel,
      zoomIn: zoomIn,
      zoomOut: zoomOut,
    };
    setZoomLabel(st);

    // Выход из полного экрана — тоже требует пересчёта масштаба.
    document.addEventListener("fullscreenchange", function () {
      if (document.fullscreenElement !== st.root) {
        rerender(st, st.current);
      }
    });
  }

  /**
   * Следить за текущей страницей: активна та, что пересекает середину вьюпорта.
   *
   * @param {ViewerState} st
   */
  function watchCurrentPage(st) {
    st.observer = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (e) {
          if (e.isIntersecting) {
            setCurrent(st, parseInt(e.target.dataset.page, 10));
          }
        });
      },
      // Узкая полоса по центру экрана — в неё попадает одна страница.
      { rootMargin: "-45% 0px -45% 0px", threshold: 0 }
    );
  }

  /**
   * Рисовать страницы в пределах полутора экранов, дальние — освобождать.
   *
   * @param {ViewerState} st
   */
  function watchNearby(st) {
    st.nearby = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (e) {
          var num = parseInt(e.target.dataset.page, 10);
          // Запись о странице прежней раскладки.
          if (st.pages[num] !== e.target) {
            return;
          }
          if (e.isIntersecting) {
            st.near.add(num);
          } else {
            st.near.delete(num);
            releasePage(st, num);
          }
        });
        paint(st);
      },
      { rootMargin: "150% 0px 150% 0px", threshold: 0 }
    );
  }

  /**
   * Пересчёт масштаба при изменении ширины контейнера (debounce 250 мс).
   *
   * Скрытый контейнер (вкладка) имеет нулевую ширину: раскладка остаётся.
   *
   * @param {ViewerState} st
   */
  function watchResize(st) {
    var timer = null;
    window.addEventListener("resize", function () {
      window.clearTimeout(timer);
      timer = window.setTimeout(function () {
        var width = st.pagesEl.clientWidth;
        if (width && width !== st.width) {
          rerender(st, st.current);
        }
      }, 250);
    });
  }

  /**
   * Загрузить и отрендерить документ постранично.
   *
   * @param {HTMLElement} el — .inline-pdf[data-pdf-url]
   */
  async function renderDoc(el) {
    var url = el.dataset.pdfUrl;
    if (!url) {
      return;
    }

    var loading = el.querySelector(".inline-pdf__loading");
    var labels = resolveLabels(el);

    try {
      var lib = await loadPdfjs();
      var pdf = await lib.getDocument(url).promise;

      var pagesEl = document.createElement("div");
      pagesEl.className = "inline-pdf__pages";
      el.appendChild(pagesEl);

      /** @type {ViewerState} */
      var st = {
        root: el,
        pagesEl: pagesEl,
        lib: lib,
        pdf: pdf,
        zoomIndex: FIT_INDEX,
        rotation: 0,
        current: 1,
        token: 0,
        width: 0,
        sizes: {},
        texts: {},
        pages: [],
        near: new Set(),
        drawn: new Map(),
        failed: new Set(),
        painting: false,
        ui: {},
        observer: null,
        nearby: null,
        labels: labels,
      };

      await readPage(st, 1);
      watchCurrentPage(st);
      watchNearby(st);
      buildToolbar(st);
      watchResize(st);
      rerender(st);
      if (loading) {
        loading.remove();
      }
    } catch (err) {
      // НЕ молча падать — показать сообщение с ссылкой на скачивание файла.
      if (loading) {
        loading.remove();
      }
      var errEl = document.createElement("div");
      errEl.className = "inline-pdf__error";
      errEl.appendChild(document.createTextNode(labels.error + " "));
      var link = document.createElement("a");
      link.href = url;
      link.textContent = labels.download;
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener noreferrer");
      errEl.appendChild(link);
      el.appendChild(errEl);
      if (window.console && console.error) {
        console.error("[inlinePdf] render failed:", err);
      }
    }
  }

  Drupal.behaviors.inlinePdf = {
    attach: function (context) {
      // once гарантирует один проход на контейнер (идемпотентность).
      once("inline-pdf", ".inline-pdf[data-pdf-url]", context).forEach(
        function (el) {
          renderDoc(el);
        }
      );
    },
  };
})(window.Drupal, window.once);
