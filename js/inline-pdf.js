/**
 * inline-pdf.js — постраничный рендер PDF в браузере (canvas + textLayer) с тулбаром.
 *
 * Для каждого контейнера `.inline-pdf[data-pdf-url]` грузим PDF через self-hosted
 * PDF.js и рендерим КАЖДУЮ страницу в <canvas>, поверх — textLayer (прозрачный
 * выделяемый/находимый Ctrl+F текст). Никакого iframe: документ живёт в DOM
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
   * @property {number} token — счётчик перерисовок (отмена устаревших)
   * @property {Array} tasks — активные RenderTask (для cancel)
   * @property {Object} ui — ссылки на элементы тулбара
   * @property {IntersectionObserver|null} observer
   */

  /**
   * Масштаб «по ширине» для страницы с учётом поворота.
   *
   * @param {Object} page — PDFPageProxy
   * @param {ViewerState} st
   * @return {number}
   */
  function fitScale(page, st) {
    var unscaled = page.getViewport({ scale: 1, rotation: st.rotation });
    // Полезная ширина — реальная ширина контейнера страниц, а не окна: контейнер
    // может быть ограничен max-width темы.
    var avail = st.pagesEl.clientWidth || 800;
    return Math.min(MAX_FIT_SCALE, avail / unscaled.width);
  }

  /**
   * Отрендерить одну страницу: canvas (с учётом devicePixelRatio) + textLayer.
   *
   * @param {ViewerState} st
   * @param {number} pageNum — номер страницы (1-based)
   * @param {number} token — токен перерисовки, с которым начат рендер
   */
  async function renderPage(st, pageNum, token) {
    var page = await st.pdf.getPage(pageNum);
    if (token !== st.token) {
      return;
    }

    var scale = Math.min(
      MAX_ABS_SCALE,
      fitScale(page, st) * ZOOM_STEPS[st.zoomIndex]
    );
    var viewport = page.getViewport({ scale: scale, rotation: st.rotation });

    var dpr = window.devicePixelRatio || 1;

    var pageEl = document.createElement("div");
    pageEl.className = "inline-pdf__page";
    pageEl.dataset.page = String(pageNum);
    pageEl.style.width = Math.floor(viewport.width) + "px";
    pageEl.style.height = Math.floor(viewport.height) + "px";

    var canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);
    canvas.style.width = Math.floor(viewport.width) + "px";
    canvas.style.height = Math.floor(viewport.height) + "px";
    var ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    pageEl.appendChild(canvas);

    // textLayer — прозрачный выделяемый текст поверх canvas.
    var textLayerDiv = document.createElement("div");
    textLayerDiv.className = "textLayer";
    // PDF.js v4 textLayer требует CSS-переменную масштаба.
    textLayerDiv.style.setProperty("--scale-factor", viewport.scale);
    pageEl.appendChild(textLayerDiv);

    st.pagesEl.appendChild(pageEl);
    if (st.observer) {
      st.observer.observe(pageEl);
    }

    var task = page.render({ canvasContext: ctx, viewport: viewport });
    st.tasks.push(task);
    try {
      await task.promise;
    } catch (err) {
      // RenderingCancelledException при смене зума/поворота — ожидаемо.
      if (!err || err.name !== "RenderingCancelledException") {
        throw err;
      }
      return;
    } finally {
      var i = st.tasks.indexOf(task);
      if (i !== -1) {
        st.tasks.splice(i, 1);
      }
    }
    if (token !== st.token) {
      return;
    }

    // textLayer: v4 API — new lib.TextLayer({...}).render().
    // Fallback на старый renderTextLayer, если в вендоре его нет.
    var textContent = await page.getTextContent();
    if (token !== st.token) {
      return;
    }
    if (typeof st.lib.TextLayer === "function") {
      await new st.lib.TextLayer({
        textContentSource: textContent,
        container: textLayerDiv,
        viewport: viewport,
      }).render();
    } else if (typeof st.lib.renderTextLayer === "function") {
      await st.lib.renderTextLayer({
        textContentSource: textContent,
        container: textLayerDiv,
        viewport: viewport,
      }).promise;
    }
  }

  /**
   * Перерисовать весь документ (смена зума/поворота/ресайз). Устаревшие рендеры
   * отменяются токеном + task.cancel().
   *
   * @param {ViewerState} st
   * @param {number} [keepPage] — страница, к которой вернуть скролл
   */
  async function rerender(st, keepPage) {
    st.token++;
    var token = st.token;

    st.tasks.forEach(function (t) {
      try {
        t.cancel();
      } catch (e) {
        // Отмена уже завершённого таска — не ошибка.
      }
    });
    st.tasks.length = 0;

    if (st.observer) {
      st.observer.disconnect();
    }
    st.pagesEl.textContent = "";

    for (var n = 1; n <= st.pdf.numPages; n++) {
      await renderPage(st, n, token);
      if (token !== st.token) {
        return;
      }
    }

    if (keepPage) {
      goToPage(st, keepPage, false);
    }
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
    if (typeof IntersectionObserver !== "function") {
      return;
    }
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
   * Пересчёт масштаба при изменении ширины контейнера (debounce 250 мс).
   *
   * @param {ViewerState} st
   */
  function watchResize(st) {
    var timer = null;
    var lastWidth = st.pagesEl.clientWidth;
    window.addEventListener("resize", function () {
      var width = st.pagesEl.clientWidth;
      if (width === lastWidth) {
        return;
      }
      lastWidth = width;
      window.clearTimeout(timer);
      timer = window.setTimeout(function () {
        rerender(st, st.current);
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
        tasks: [],
        ui: {},
        observer: null,
        labels: labels,
      };

      watchCurrentPage(st);
      buildToolbar(st);
      watchResize(st);

      for (var n = 1; n <= pdf.numPages; n++) {
        await renderPage(st, n, st.token);
        // Убрать индикатор после первой отрисованной страницы.
        if (loading) {
          loading.remove();
          loading = null;
        }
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
