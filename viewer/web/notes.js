/*
 * Persistent highlights & notes for the bundled pdf.js viewer.
 *
 * PDF.js's built-in annotation tools only keep edits in memory until you
 * download a modified PDF. Here, highlights and notes are stored in the
 * browser (localStorage, keyed by the PDF's content fingerprint) and drawn on
 * a transparent overlay layer inside each page, so the source PDF file is
 * never touched.
 *
 * Usage:
 *   - select text in a PDF -> a small toolbar appears: pick a colour to
 *     highlight, or "写笔记" to add a comment
 *   - click an existing highlight to edit its colour / note or delete it
 *   - the "笔记" button opens the notebook: click an entry to jump to it
 *   - the "画笔" button toggles a freehand pen / eraser layer
 *
 * Data shape:
 *   localStorage["odh.pdfnotes.v1"] = {
 *     "<fingerprint>": [ {
 *         id: "...", pages: { "3": [ {x1,y1,x2,y2}, ... ] },
 *         color: "yellow|green|blue|pink", text: "...", note: "...", t: 1234
 *     }, ... ]
 *   }
 *   localStorage["odh.pdfink.v1"] = {
 *     "<fingerprint>": [ {
 *         id: "...", page: 3, color: "#e03131", width: 1.5,
 *         points: [ [x, y], ... ], t: 1234
 *     }, ... ]
 *   }
 *   Coordinates are PDF user-space points (rotation independent).
 */
(function () {
  "use strict";

  var STORE_KEY = "odh.pdfnotes.v1";
  var COLORS = [
    { id: "yellow", label: "黄色", solid: "#ffe066", rgba: "rgba(255, 224, 102, 0.55)" },
    { id: "green", label: "绿色", solid: "#8ce99a", rgba: "rgba(140, 233, 154, 0.55)" },
    { id: "blue", label: "蓝色", solid: "#74c0fc", rgba: "rgba(116, 192, 252, 0.55)" },
    { id: "pink", label: "粉色", solid: "#ffa8c5", rgba: "rgba(255, 168, 197, 0.55)" }
  ];
  var DEFAULT_COLOR = "yellow";

  var INK_KEY = "odh.pdfink.v1";
  var SVG_NS = "http://www.w3.org/2000/svg";
  var PEN_COLORS = [
    { id: "red", label: "红色", value: "#e03131" },
    { id: "blue", label: "蓝色", value: "#1c7ed6" },
    { id: "green", label: "绿色", value: "#2f9e44" },
    { id: "dark", label: "深色", value: "#343a40" }
  ];
  var PEN_WIDTHS = [2, 4, 7]; /* screen px at drawing time */
  var ERASER_RADII = [7, 14, 22]; /* screen px at erasing time */
  var SIZE_LABELS = ["细", "中", "粗"];

  var app = null;
  var fingerprint = null;
  var notes = [];
  var pendingSelection = null;
  var lastColor = DEFAULT_COLOR;

  var toggleEl = null;
  var panelEl = null;
  var listEl = null;
  var countEl = null;
  var toolbarEl = null;
  var editorEl = null;
  var editorTitle = null;
  var editorPage = null;
  var editorExcerpt = null;
  var editorColors = null;
  var editorText = null;
  var editorDelete = null;
  var editorState = null;
  var toastEl = null;
  var toastTimer = null;

  /* drawing / erasing state */
  var ink = [];
  var inkColor = PEN_COLORS[0].value;
  var inkSize = 1;
  var tool = "pen";
  var drawMode = false;
  var strokeState = null;
  var livePath = null;
  var eraseDirty = false;
  var inkToggleEl = null;
  var inkBarEl = null;
  var inkPenBtn = null;
  var inkEraserBtn = null;
  var inkColorWrap = null;
  var inkSizeWrap = null;
  var renderTimers = {};

  /* ------------------------------------------------------------------ */
  /* small helpers                                                       */
  /* ------------------------------------------------------------------ */

  function make(tag, className, text) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = text;
    return el;
  }

  function pad(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function ago(ts) {
    var d = Date.now() - (ts || 0);
    if (d < 60000) return "刚刚";
    if (d < 3600000) return Math.floor(d / 60000) + " 分钟前";
    if (d < 86400000) return Math.floor(d / 3600000) + " 小时前";
    if (d < 30 * 86400000) return Math.floor(d / 86400000) + " 天前";
    var dt = new Date(ts);
    return dt.getFullYear() + "-" + pad(dt.getMonth() + 1) + "-" + pad(dt.getDate());
  }

  function colorDef(id) {
    for (var i = 0; i < COLORS.length; i++) {
      if (COLORS[i].id === id) return COLORS[i];
    }
    return COLORS[0];
  }

  function newId() {
    return "n" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function toast(text) {
    try {
      if (!toastEl) {
        toastEl = make("div");
        toastEl.id = "odh-notes-toast";
        document.body.appendChild(toastEl);
      }
      toastEl.textContent = text;
      toastEl.style.opacity = "1";
      clearTimeout(toastTimer);
      toastTimer = setTimeout(function () {
        toastEl.style.opacity = "0";
      }, 2300);
    } catch (e) {
      /* cosmetic */
    }
  }

  /* ------------------------------------------------------------------ */
  /* storage                                                             */
  /* ------------------------------------------------------------------ */

  function readStore() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      var obj = raw ? JSON.parse(raw) : null;
      return obj && typeof obj === "object" ? obj : {};
    } catch (e) {
      return {};
    }
  }

  function writeStore(store) {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(store));
      return true;
    } catch (e) {
      toast("保存失败：浏览器的本地存储不可用或已满");
      return false;
    }
  }

  function loadNotes(fp) {
    if (!fp) {
      notes = [];
      return;
    }
    var store = readStore();
    var arr = store[fp];
    if (!Array.isArray(arr)) {
      notes = [];
      return;
    }
    notes = arr.filter(function (n) {
      return n && typeof n === "object" && n.id && n.pages && typeof n.pages === "object";
    });
    for (var i = 0; i < notes.length; i++) {
      if (!notes[i].note) notes[i].note = "";
      if (!notes[i].text) notes[i].text = "";
      if (!notes[i].t) notes[i].t = Date.now();
      if (!notes[i].color || !findColor(notes[i].color)) notes[i].color = DEFAULT_COLOR;
    }
  }

  function findColor(id) {
    for (var i = 0; i < COLORS.length; i++) {
      if (COLORS[i].id === id) return COLORS[i];
    }
    return null;
  }

  function saveNotes() {
    if (!fingerprint) return false;
    var store = readStore();
    store[fingerprint] = notes;
    return writeStore(store);
  }

  /* ---- freehand ink storage (separate from highlight notes) ---- */

  function readInkStore() {
    try {
      var raw = localStorage.getItem(INK_KEY);
      var obj = raw ? JSON.parse(raw) : null;
      return obj && typeof obj === "object" ? obj : {};
    } catch (e) {
      return {};
    }
  }

  function loadInk(fp) {
    if (!fp) {
      ink = [];
      return;
    }
    var store = readInkStore();
    var arr = store[fp];
    if (!Array.isArray(arr)) {
      ink = [];
      return;
    }
    ink = arr.filter(function (s) {
      return s && typeof s === "object" && s.id && s.page > 0 && Array.isArray(s.points) && s.points.length > 0;
    });
    for (var i = 0; i < ink.length; i++) {
      if (!ink[i].color) ink[i].color = PEN_COLORS[0].value;
      if (!(ink[i].width > 0)) ink[i].width = 1.5;
      if (!ink[i].t) ink[i].t = Date.now();
    }
  }

  function saveInk() {
    if (!fingerprint) return false;
    var store = readInkStore();
    store[fingerprint] = ink;
    try {
      localStorage.setItem(INK_KEY, JSON.stringify(store));
      return true;
    } catch (e) {
      toast("保存失败：浏览器的本地存储不可用或已满");
      return false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* page / geometry helpers                                             */
  /* ------------------------------------------------------------------ */

  function pageViewFor(pageNumber) {
    if (!app || !app.pdfViewer || typeof app.pdfViewer.getPageView !== "function") return null;
    return app.pdfViewer.getPageView(pageNumber - 1) || null;
  }

  /* Convert a length in PDF units to on-screen CSS pixels for this viewport. */
  function pdfToScreenLength(pv, len) {
    if (!pv || !pv.viewport) return 0;
    try {
      var a = pv.viewport.convertToViewportPoint(0, 0);
      var b = pv.viewport.convertToViewportPoint(len, 0);
      return Math.hypot(b[0] - a[0], b[1] - a[1]);
    } catch (e) {
      return 0;
    }
  }

  /* Convert on-screen CSS pixels to PDF units for this viewport. */
  function screenToPdfLength(pv, px) {
    if (!pv || !pv.viewport) return 0;
    try {
      var a = pv.viewport.convertToPdfPoint(0, 0);
      var b = pv.viewport.convertToPdfPoint(px, 0);
      return Math.hypot(b[0] - a[0], b[1] - a[1]);
    } catch (e) {
      return 0;
    }
  }

  function inkPathData(pv, points) {
    var d = "";
    for (var i = 0; i < points.length; i++) {
      var p = pv.viewport.convertToViewportPoint(points[i][0], points[i][1]);
      d += (i === 0 ? "M" : "L") + p[0].toFixed(2) + " " + p[1].toFixed(2) + " ";
    }
    return d;
  }

  /* Page view under a viewport point, or null. */
  function pageHit(clientX, clientY) {
    var pageEls = document.querySelectorAll("#viewer .page[data-page-number]");
    for (var i = 0; i < pageEls.length; i++) {
      var r = pageEls[i].getBoundingClientRect();
      if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) {
        var pageNumber = parseInt(pageEls[i].getAttribute("data-page-number"), 10);
        var pv = pageViewFor(pageNumber);
        if (pv && pv.div === pageEls[i] && pv.viewport) {
          return { pageNumber: pageNumber, pv: pv };
        }
      }
    }
    return null;
  }

  /* Convert a pointer position to PDF-space coordinates on the given page. */
  function pagePdfPoint(pv, clientX, clientY) {
    var div = pv.div;
    var r = div.getBoundingClientRect();
    var ox = r.left + (div.clientLeft || 0);
    var oy = r.top + (div.clientTop || 0);
    var x = clientX - ox;
    var y = clientY - oy;
    var w = div.clientWidth;
    var h = div.clientHeight;
    if (x < 0) x = 0;
    if (y < 0) y = 0;
    if (x > w) x = w;
    if (y > h) y = h;
    var p = pv.viewport.convertToPdfPoint(x, y);
    return [Math.round(p[0] * 100) / 100, Math.round(p[1] * 100) / 100];
  }

  function firstPageOf(n) {
    if (!n || !n.pages) return 0;
    var keys = Object.keys(n.pages);
    var best = 0;
    for (var i = 0; i < keys.length; i++) {
      var p = parseInt(keys[i], 10);
      if (p && (!best || p < best)) best = p;
    }
    return best;
  }

  /* Merge rectangles that sit on the same visual line and overlap or touch.
     Chrome's Range.getClientRects() on pdf.js's transformed text layer returns
     several slightly different rects for the same run of text (a line box and
     a font box, one pair per span). Drawing them as separate translucent boxes
     produced darkened seams / "duplicate" looking highlights and made text
     harder to read, so overlapping / touching fragments are unioned into one
     clean box per line. */
  function mergeViewRects(rects, gapTolerance) {
    var list = [];
    for (var i = 0; i < rects.length; i++) {
      var r = rects[i];
      if (!r || !(r.right - r.left > 0.5) || !(r.bottom - r.top > 0.5)) continue;
      if (!isFinite(r.left) || !isFinite(r.top) || !isFinite(r.right) || !isFinite(r.bottom)) continue;
      list.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
    }
    var tol = typeof gapTolerance === "number" && isFinite(gapTolerance) ? gapTolerance : 0;

    /* Chrome returns two boxes per text span on pdf.js's transformed text
       layer: a tall line-height box and a tighter font box with the same
       horizontal extent. Keep only the tighter (shorter) one so highlight
       bands do not bleed into neighbouring lines. */
    list.sort(function (a, b) {
      return a.bottom - a.top - (b.bottom - b.top);
    });
    var deduped = [];
    for (var d = 0; d < list.length; d++) {
      var cand = list[d];
      var candH = cand.bottom - cand.top;
      var shadow = false;
      for (var e = 0; e < deduped.length; e++) {
        var keep = deduped[e];
        if (Math.abs(keep.left - cand.left) > 1 || Math.abs(keep.right - cand.right) > 1) continue;
        var overlap = Math.min(keep.bottom, cand.bottom) - Math.max(keep.top, cand.top);
        if (overlap > 0.8 * Math.min(keep.bottom - keep.top, candH)) {
          shadow = true;
          break;
        }
      }
      if (!shadow) deduped.push(cand);
    }
    list = deduped;

    var changed = true;
    while (changed) {
      changed = false;
      for (var a = 0; a < list.length && !changed; a++) {
        for (var b = a + 1; b < list.length; b++) {
          var ra = list[a];
          var rb = list[b];
          var overlapY = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
          var minH = Math.min(ra.bottom - ra.top, rb.bottom - rb.top);
          if (minH <= 0 || overlapY < minH * 0.5) continue;
          var gap = Math.max(ra.left, rb.left) - Math.min(ra.right, rb.right);
          if (gap > tol) continue;
          list[a] = {
            left: Math.min(ra.left, rb.left),
            top: Math.min(ra.top, rb.top),
            right: Math.max(ra.right, rb.right),
            bottom: Math.max(ra.bottom, rb.bottom)
          };
          list.splice(b, 1);
          changed = true;
          break;
        }
      }
    }
    return list;
  }

  /* Turn the current browser selection into PDF-space rectangles. */
  function computePendingSelection(sel) {
    var range = sel.getRangeAt(0);
    var text = (sel.toString() || "").replace(/\s+/g, " ").trim();
    if (!text) return null;
    var clientRects = range.getClientRects();
    if (!clientRects || !clientRects.length) return null;

    var pageEls = document.querySelectorAll("#viewer .page[data-page-number]");
    if (!pageEls.length) return null;

    var pages = {};
    var buckets = {};
    var anchor = null;

    for (var i = 0; i < clientRects.length; i++) {
      var r = clientRects[i];
      if (r.width < 1 || r.height < 1) continue;
      var cx = r.left + r.width / 2;
      var cy = r.top + r.height / 2;
      var pageEl = null;
      for (var j = 0; j < pageEls.length; j++) {
        var pr = pageEls[j].getBoundingClientRect();
        if (cx >= pr.left && cx <= pr.right && cy >= pr.top && cy <= pr.bottom) {
          pageEl = pageEls[j];
          break;
        }
      }
      if (!pageEl) continue;
      var pageNumber = parseInt(pageEl.getAttribute("data-page-number"), 10);
      if (!pageNumber) continue;
      var pv = pageViewFor(pageNumber);
      if (!pv || !pv.viewport) continue;

      var pr2 = pageEl.getBoundingClientRect();
      var ox = pr2.left + (pageEl.clientLeft || 0);
      var oy = pr2.top + (pageEl.clientTop || 0);
      if (!buckets[pageNumber]) buckets[pageNumber] = { pv: pv, rects: [] };
      buckets[pageNumber].rects.push({
        left: r.left - ox,
        top: r.top - oy,
        right: r.right - ox,
        bottom: r.bottom - oy
      });
      if (!anchor) {
        anchor = {
          page: pageNumber,
          left: r.left,
          top: r.top,
          right: r.right,
          bottom: r.bottom
        };
      }
    }

    var pageKeys = Object.keys(buckets);
    for (var pk = 0; pk < pageKeys.length; pk++) {
      var pn = pageKeys[pk];
      var bucket = buckets[pn];
      var vp = bucket.pv.viewport;
      var merged = mergeViewRects(bucket.rects, pdfToScreenLength(bucket.pv, 2.5));
      var out = [];
      for (var mk = 0; mk < merged.length; mk++) {
        var m = merged[mk];
        var a = vp.convertToPdfPoint(m.left, m.top);
        var b = vp.convertToPdfPoint(m.right, m.bottom);
        var rect = {
          x1: Math.min(a[0], b[0]),
          y1: Math.min(a[1], b[1]),
          x2: Math.max(a[0], b[0]),
          y2: Math.max(a[1], b[1])
        };
        if (!isFinite(rect.x1) || !isFinite(rect.y1) || !isFinite(rect.x2) || !isFinite(rect.y2)) continue;
        if (!(rect.x2 - rect.x1 > 0.01) || !(rect.y2 - rect.y1 > 0.01)) continue;
        out.push(rect);
      }
      if (out.length) pages[pn] = out;
    }

    if (!Object.keys(pages).length) return null;
    return {
      pages: pages,
      text: text.slice(0, 4000),
      anchor: anchor
    };
  }

  /* ------------------------------------------------------------------ */
  /* overlay rendering                                                   */
  /* ------------------------------------------------------------------ */

  function ensureLayer(pageNumber) {
    var pv = pageViewFor(pageNumber);
    if (!pv || !pv.div) return null;
    var layer = null;
    var kids = pv.div.children;
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].classList && kids[i].classList.contains("odh-note-layer")) {
        layer = kids[i];
        break;
      }
    }
    if (!layer) {
      layer = make("div");
      layer.className = "odh-note-layer";
      pv.div.appendChild(layer);
    }
    return layer;
  }

  function ensureHlSvg(layer, pageW, pageH) {
    var svg = layer.querySelector(".odh-hl-svg");
    if (!svg) {
      svg = document.createElementNS(SVG_NS, "svg");
      svg.setAttribute("class", "odh-hl-svg");
      svg.setAttribute("width", String(pageW));
      svg.setAttribute("height", String(pageH));
      svg.setAttribute("viewBox", "0 0 " + pageW + " " + pageH);
      layer.appendChild(svg);
    }
    return svg;
  }

  function renderPage(pageNumber) {
    var pv = pageViewFor(pageNumber);
    if (!pv || !pv.div || !pv.viewport) return;
    var layer = ensureLayer(pageNumber);
    if (!layer) return;

    while (layer.firstChild) layer.removeChild(layer.firstChild);
    if (strokeState && strokeState.pageNumber === pageNumber) livePath = null;

    var vp = pv.viewport;
    var pageW = vp.width;
    var pageH = vp.height;

    for (var i = 0; i < notes.length; i++) {
      var n = notes[i];
      var rects = n.pages ? n.pages[pageNumber] : null;
      if (!rects || !rects.length) continue;
      var col = colorDef(n.color);
      var rawViewRects = [];

      for (var k = 0; k < rects.length; k++) {
        var rr = rects[k];
        var p1 = vp.convertToViewportPoint(rr.x1, rr.y1);
        var p2 = vp.convertToViewportPoint(rr.x2, rr.y2);
        var left = Math.min(p1[0], p2[0]);
        var top = Math.min(p1[1], p2[1]);
        var w = Math.abs(p2[0] - p1[0]);
        var h = Math.abs(p2[1] - p1[1]);
        if (!(w > 0.5 && h > 0.5)) continue;
        if (!isFinite(left) || !isFinite(top) || !isFinite(w) || !isFinite(h)) continue;
        rawViewRects.push({ left: left, top: top, right: left + w, bottom: top + h });
      }

      /* Old saved notes may contain many overlapping fragments per line
         (one per text span, duplicated by the browser), so always merge them
         into clean line-sized boxes before drawing. */
      var merged = mergeViewRects(rawViewRects, pdfToScreenLength(pv, 2.5));
      var last = null;
      var pathData = "";
      for (var m = 0; m < merged.length; m++) {
        var mr = merged[m];
        if (mr.left > pageW + 2 || mr.top > pageH + 2 || mr.right < -2 || mr.bottom < -2) continue;
        /* transparent box kept for hit-testing / flash outline */
        var el = make("div", "odh-hl");
        el.setAttribute("data-note-id", n.id);
        el.setAttribute("data-page", String(pageNumber));
        el.style.left = mr.left.toFixed(2) + "px";
        el.style.top = mr.top.toFixed(2) + "px";
        el.style.width = (mr.right - mr.left).toFixed(2) + "px";
        el.style.height = (mr.bottom - mr.top).toFixed(2) + "px";
        layer.appendChild(el);
        pathData +=
          "M" + mr.left.toFixed(2) + " " + mr.top.toFixed(2) +
          "H" + mr.right.toFixed(2) +
          "V" + mr.bottom.toFixed(2) +
          "H" + mr.left.toFixed(2) + "Z ";
        last = { left: mr.left, top: mr.top, w: mr.right - mr.left, h: mr.bottom - mr.top };
      }

      /* All boxes of one highlight go into ONE path, so where two line boxes
         overlap vertically the fill is still applied only once (no darker
         seams). */
      if (pathData) {
        var hlSvg = ensureHlSvg(layer, pageW, pageH);
        var hlPath = document.createElementNS(SVG_NS, "path");
        hlPath.setAttribute("class", "odh-hl-path");
        hlPath.setAttribute("data-note-id", n.id);
        hlPath.setAttribute("d", pathData);
        hlPath.setAttribute("fill", col.solid);
        hlPath.setAttribute("fill-opacity", "0.55");
        hlPath.setAttribute("fill-rule", "nonzero");
        hlPath.setAttribute("stroke", "none");
        hlSvg.appendChild(hlPath);
      }

      if (last && n.note) {
        var badge = make("div", "odh-hl-badge", "\u270e");
        badge.setAttribute("data-note-id", n.id);
        badge.style.left = (last.left + last.w - 8).toFixed(1) + "px";
        badge.style.top = (last.top - 8).toFixed(1) + "px";
        layer.appendChild(badge);
      }
    }

    /* freehand strokes for this page */
    var pageStrokes = [];
    for (var sIdx = 0; sIdx < ink.length; sIdx++) {
      if (ink[sIdx].page === pageNumber) pageStrokes.push(ink[sIdx]);
    }
    if (pageStrokes.length) {
      var svg = ensureInkSvg(pageNumber);
      if (svg) {
        for (var k2 = 0; k2 < pageStrokes.length; k2++) {
          var st = pageStrokes[k2];
          var path = document.createElementNS(SVG_NS, "path");
          path.setAttribute("class", "odh-ink-stroke");
          path.setAttribute("data-ink-id", st.id);
          path.setAttribute("d", inkPathData(pv, st.points));
          path.setAttribute("stroke", st.color || PEN_COLORS[0].value);
          path.setAttribute("stroke-width", Math.max(0.5, pdfToScreenLength(pv, st.width || 1.5)).toFixed(2));
          path.setAttribute("fill", "none");
          path.setAttribute("stroke-linecap", "round");
          path.setAttribute("stroke-linejoin", "round");
          svg.appendChild(path);
        }
      }
    }
  }

  function ensureInkSvg(pageNumber) {
    var pv = pageViewFor(pageNumber);
    if (!pv || !pv.div || !pv.viewport) return null;
    var layer = ensureLayer(pageNumber);
    if (!layer) return null;
    var svg = layer.querySelector(".odh-ink-svg");
    if (!svg) {
      svg = document.createElementNS(SVG_NS, "svg");
      svg.setAttribute("class", "odh-ink-svg");
      svg.setAttribute("width", String(pv.viewport.width));
      svg.setAttribute("height", String(pv.viewport.height));
      svg.setAttribute("viewBox", "0 0 " + pv.viewport.width + " " + pv.viewport.height);
      layer.appendChild(svg);
    }
    return svg;
  }

  function schedulePageRender(pageNumber) {
    if (renderTimers[pageNumber]) return;
    renderTimers[pageNumber] = setTimeout(function () {
      delete renderTimers[pageNumber];
      if (app && app.pdfDocument) renderPage(pageNumber);
    }, 30);
  }

  function renderPagesOf(n) {
    if (!n || !n.pages) return;
    var keys = Object.keys(n.pages);
    for (var i = 0; i < keys.length; i++) renderPage(parseInt(keys[i], 10));
  }

  function renderAllPages() {
    if (!app || !app.pdfDocument) return;
    var count = app.pagesCount || 0;
    for (var p = 1; p <= count; p++) {
      var pv = pageViewFor(p);
      if (pv && pv.div) renderPage(p);
    }
  }

  function clearAllLayers() {
    var layers = document.querySelectorAll(".odh-note-layer");
    for (var i = 0; i < layers.length; i++) {
      if (layers[i].parentNode) layers[i].parentNode.removeChild(layers[i]);
    }
  }

  /* ------------------------------------------------------------------ */
  /* selection toolbar                                                   */
  /* ------------------------------------------------------------------ */

  function ensureToolbar() {
    if (toolbarEl) return;
    toolbarEl = make("div");
    toolbarEl.id = "odh-sel-toolbar";

    for (var i = 0; i < COLORS.length; i++) {
      (function (c) {
        var b = make("button", "odh-sel-color");
        b.type = "button";
        b.title = "高亮（" + c.label + "）";
        b.setAttribute("data-color", c.id);
        b.style.backgroundColor = c.solid;
        b.addEventListener("mousedown", function (e) {
          e.preventDefault();
        });
        b.addEventListener("click", function (e) {
          e.preventDefault();
          e.stopPropagation();
          createFromPending(c.id);
        });
        toolbarEl.appendChild(b);
      })(COLORS[i]);
    }

    toolbarEl.appendChild(make("span", "odh-sel-sep"));

    var noteBtn = make("button", "odh-sel-note", "\u270d \u5199\u7b14\u8bb0");
    noteBtn.type = "button";
    noteBtn.id = "odh-sel-note-btn";
    noteBtn.title = "高亮并写一段笔记";
    noteBtn.addEventListener("mousedown", function (e) {
      e.preventDefault();
    });
    noteBtn.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      openNewNoteEditor();
    });
    toolbarEl.appendChild(noteBtn);
    document.body.appendChild(toolbarEl);
  }

  function showToolbar(pending) {
    ensureToolbar();
    toolbarEl.style.display = "flex";
    var tw = toolbarEl.offsetWidth || 190;
    var th = toolbarEl.offsetHeight || 34;
    var a = pending.anchor;
    var x = a.left;
    var y = a.top - th - 8;
    if (y < 8) y = a.bottom + 8;
    if (x < 8) x = 8;
    if (x + tw > window.innerWidth - 8) x = window.innerWidth - tw - 8;
    if (x < 8) x = 8;
    toolbarEl.style.left = Math.round(x) + "px";
    toolbarEl.style.top = Math.round(y) + "px";
  }

  function hideToolbar() {
    if (toolbarEl) toolbarEl.style.display = "none";
  }

  function isOurUI(target) {
    var el = target;
    if (el && el.nodeType !== 1) el = el.parentElement;
    if (!el || !el.closest) return false;
    return !!el.closest("#odh-notes-panel, #odh-note-editor, #odh-sel-toolbar, #odh-notes-toggle, #odh-notes-toast, #odh-ink-bar, #odh-ink-toggle");
  }

  function captureSelection() {
    if (editorState) return;
    if (drawMode) {
      hideToolbar();
      return;
    }
    var sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) {
      hideToolbar();
      return;
    }
    var range = sel.getRangeAt(0);
    var vc = document.getElementById("viewerContainer");
    if (!vc || !vc.contains(range.commonAncestorContainer)) {
      hideToolbar();
      return;
    }
    var pending = computePendingSelection(sel);
    if (!pending) {
      hideToolbar();
      return;
    }
    pendingSelection = pending;
    showToolbar(pending);
  }

  function onDocMouseUp(evt) {
    if (typeof evt.button === "number" && evt.button !== 0) return;
    if (isOurUI(evt.target)) return;
    if (editorState) return;
    if (drawMode) return;
    setTimeout(captureSelection, 0);
  }

  function createFromPending(colorId) {
    if (!pendingSelection) return;
    var sel = pendingSelection;
    var ann = {
      id: newId(),
      pages: sel.pages,
      color: colorId,
      text: sel.text,
      note: "",
      t: Date.now()
    };
    notes.push(ann);
    lastColor = colorId;
    saveNotes();
    pendingSelection = null;
    hideToolbar();
    renderPagesOf(ann);
    refreshPanel();
    var s = window.getSelection();
    if (s && s.removeAllRanges) s.removeAllRanges();
    toast("已高亮。点高亮可以写笔记或删除");
  }

  /* ------------------------------------------------------------------ */
  /* note editor                                                         */
  /* ------------------------------------------------------------------ */

  function ensureEditor() {
    if (editorEl) return;
    editorEl = make("div");
    editorEl.id = "odh-note-editor";
    editorEl.innerHTML =
      '<div class="odh-ed-head">' +
        '<span class="odh-ed-title">笔记</span>' +
        '<span class="odh-ed-page"></span>' +
      '</div>' +
      '<div class="odh-ed-excerpt"></div>' +
      '<div class="odh-ed-colors"></div>' +
      '<textarea class="odh-ed-text" rows="4" placeholder="写点笔记（可留空，只保存高亮也行）"></textarea>' +
      '<div class="odh-ed-actions">' +
        '<button type="button" class="odh-ed-btn odh-ed-save">保存</button>' +
        '<button type="button" class="odh-ed-btn odh-ed-delete">删除</button>' +
        '<span class="odh-ed-spacer"></span>' +
        '<button type="button" class="odh-ed-btn odh-ed-cancel">取消</button>' +
      '</div>';
    document.body.appendChild(editorEl);

    editorTitle = editorEl.querySelector(".odh-ed-title");
    editorPage = editorEl.querySelector(".odh-ed-page");
    editorExcerpt = editorEl.querySelector(".odh-ed-excerpt");
    editorColors = editorEl.querySelector(".odh-ed-colors");
    editorText = editorEl.querySelector(".odh-ed-text");
    editorDelete = editorEl.querySelector(".odh-ed-delete");

    editorEl.querySelector(".odh-ed-save").addEventListener("click", function (e) {
      e.preventDefault();
      saveEditor();
    });
    editorEl.querySelector(".odh-ed-cancel").addEventListener("click", function (e) {
      e.preventDefault();
      closeEditor();
    });
    editorDelete.addEventListener("click", function (e) {
      e.preventDefault();
      if (!editorState || editorState.mode !== "edit") return;
      if (!window.confirm("确定删除这条笔记吗？")) return;
      var id = editorState.id;
      closeEditor();
      deleteNote(id);
    });
    editorEl.addEventListener("keydown", function (e) {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        closeEditor();
      } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        saveEditor();
      }
    });
  }

  function renderEditorColors() {
    if (!editorColors || !editorState) return;
    editorColors.textContent = "";
    for (var i = 0; i < COLORS.length; i++) {
      (function (c) {
        var b = make("button", "odh-ed-color" + (editorState.color === c.id ? " odh-active" : ""));
        b.type = "button";
        b.title = c.label;
        b.style.backgroundColor = c.solid;
        b.addEventListener("mousedown", function (e) {
          e.preventDefault();
          e.stopPropagation();
        });
        b.addEventListener("click", function (e) {
          e.preventDefault();
          e.stopPropagation();
          if (!editorState) return;
          editorState.color = c.id;
          renderEditorColors();
        });
        editorColors.appendChild(b);
      })(COLORS[i]);
    }
  }

  function positionEditor() {
    if (!editorState) return;
    var w = editorEl.offsetWidth || 330;
    var h = editorEl.offsetHeight || 220;
    var a = editorState.anchor || {};
    var left;
    var top;
    if (typeof a.left === "number") {
      left = a.left;
      top = a.bottom + 8;
    } else if (typeof a.x === "number") {
      left = a.x + 12;
      top = a.y + 12;
    } else {
      left = (window.innerWidth - w) / 2;
      top = 90;
    }
    if (left + w > window.innerWidth - 8) left = window.innerWidth - w - 8;
    if (left < 8) left = 8;
    if (top + h > window.innerHeight - 8) {
      if (typeof a.top === "number") top = a.top - h - 8;
      else if (typeof a.y === "number") top = a.y - h - 12;
      else top = window.innerHeight - h - 8;
    }
    if (top < 8) top = 8;
    editorEl.style.left = Math.round(left) + "px";
    editorEl.style.top = Math.round(top) + "px";
  }

  function openEditor() {
    if (!editorState) return;
    ensureEditor();
    editorTitle.textContent = editorState.mode === "new" ? "新建笔记" : "编辑笔记";
    editorPage.textContent = "第 " + Object.keys(editorState.pages || {}).join("、") + " 页";
    editorExcerpt.textContent = editorState.text || "";
    editorText.value = editorState.mode === "edit" ? editorState.note || "" : "";
    editorDelete.style.display = editorState.mode === "edit" ? "" : "none";
    renderEditorColors();
    hideToolbar();
    editorEl.style.display = "block";
    positionEditor();
    var s = window.getSelection();
    if (s && s.removeAllRanges) s.removeAllRanges();
    setTimeout(function () {
      try {
        editorText.focus();
      } catch (e) {
        /* ignore */
      }
    }, 0);
  }

  function closeEditor() {
    editorState = null;
    if (editorEl) editorEl.style.display = "none";
  }

  function openNewNoteEditor() {
    if (!pendingSelection) {
      hideToolbar();
      return;
    }
    editorState = {
      mode: "new",
      pages: pendingSelection.pages,
      text: pendingSelection.text,
      color: lastColor,
      anchor: pendingSelection.anchor
    };
    openEditor();
  }

  function openEditEditor(note, point) {
    editorState = {
      mode: "edit",
      id: note.id,
      pages: note.pages,
      text: note.text,
      note: note.note || "",
      color: note.color || DEFAULT_COLOR,
      anchor: point || null
    };
    openEditor();
  }

  function saveEditor() {
    if (!editorState) return;
    var noteText = editorText.value.trim();
    if (editorState.mode === "new") {
      var pagesCopy = {};
      var keys = Object.keys(editorState.pages || {});
      for (var i = 0; i < keys.length; i++) pagesCopy[keys[i]] = editorState.pages[keys[i]].slice();
      var ann = {
        id: newId(),
        pages: pagesCopy,
        color: editorState.color,
        text: editorState.text || "",
        note: noteText,
        t: Date.now()
      };
      notes.push(ann);
      lastColor = editorState.color;
      pendingSelection = null;
      saveNotes();
      renderPagesOf(ann);
      closeEditor();
      refreshPanel();
      toast(noteText ? "笔记已保存" : "高亮已保存");
    } else {
      var existing = findNote(editorState.id);
      if (!existing) {
        closeEditor();
        return;
      }
      existing.note = noteText;
      existing.color = editorState.color;
      lastColor = editorState.color;
      saveNotes();
      renderPagesOf(existing);
      closeEditor();
      refreshPanel();
      toast("已更新");
    }
  }

  function findNote(id) {
    for (var i = 0; i < notes.length; i++) {
      if (notes[i].id === id) return notes[i];
    }
    return null;
  }

  function deleteNote(id) {
    var idx = -1;
    for (var i = 0; i < notes.length; i++) {
      if (notes[i].id === id) {
        idx = i;
        break;
      }
    }
    if (idx < 0) return;
    var removed = notes[idx];
    notes.splice(idx, 1);
    saveNotes();
    renderPagesOf(removed);
    refreshPanel();
    toast("已删除");
  }

  /* ------------------------------------------------------------------ */
  /* clicking a highlight                                                */
  /* ------------------------------------------------------------------ */

  function hitTestNote(x, y) {
    var els = document.querySelectorAll("#viewer .odh-hl, #viewer .odh-hl-badge");
    for (var i = 0; i < els.length; i++) {
      var r = els[i].getBoundingClientRect();
      if (x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1) {
        var id = els[i].getAttribute("data-note-id");
        var n = findNote(id);
        if (n) return n;
      }
    }
    return null;
  }

  function onViewerClick(evt) {
    if (editorState) return;
    if (drawMode) return;
    var sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    var note = hitTestNote(evt.clientX, evt.clientY);
    if (!note) return;
    evt.preventDefault();
    evt.stopPropagation();
    openEditEditor(note, { x: evt.clientX, y: evt.clientY, top: evt.clientY });
  }

  /* ------------------------------------------------------------------ */
  /* notebook panel                                                      */
  /* ------------------------------------------------------------------ */

  function buildUI() {
    if (toggleEl) return;

    toggleEl = make("button", null, "\ud83d\udcdd \u7b14\u8bb0");
    toggleEl.type = "button";
    toggleEl.id = "odh-notes-toggle";
    toggleEl.title = "本文档的笔记";
    toggleEl.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (panelEl && panelEl.style.display === "flex") hidePanel();
      else showPanel();
    });
    document.body.appendChild(toggleEl);

    inkToggleEl = make("button", null, "\u270f\ufe0f \u753b\u7b14");
    inkToggleEl.type = "button";
    inkToggleEl.id = "odh-ink-toggle";
    inkToggleEl.title = "\u6253\u5f00 / \u5173\u95ed\u753b\u7b14\uff08\u81ea\u7531\u6807\u8bb0\uff09";
    inkToggleEl.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (drawMode) setDrawMode(false);
      else setDrawMode(true);
    });
    document.body.appendChild(inkToggleEl);

    panelEl = make("div");
    panelEl.id = "odh-notes-panel";

    var head = make("div", "odh-notes-head");
    var title = make("div", "odh-notes-title", "\ud83d\udcdd \u7b14\u8bb0\u672c");
    countEl = make("span", "odh-notes-count", "0 \u6761");
    countEl.id = "odh-notes-count";
    title.appendChild(countEl);
    head.appendChild(title);

    var closeBtn = make("button", "odh-icon-btn", "\u2715");
    closeBtn.type = "button";
    closeBtn.title = "\u5173\u95ed";
    closeBtn.id = "odh-notes-close";
    closeBtn.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      hidePanel();
    });
    head.appendChild(closeBtn);

    listEl = make("div", "odh-notes-list");
    listEl.id = "odh-notes-list";

    var hint = make(
      "div",
      "odh-notes-hint",
      "\u5728 PDF \u91cc\u9009\u4e2d\u6587\u5b57\u540e\uff0c\u70b9\u6d6e\u51fa\u7684\u8272\u5757\u5373\u53ef\u9ad8\u4eae\uff1b\u201c\u270d \u5199\u7b14\u8bb0\u201d\u53ef\u4ee5\u7ed9\u9ad8\u4eae\u52a0\u6587\u5b57\uff1b\u60f3\u81ea\u7531\u5708\u753b\uff0c\u70b9\u5de6\u4e0b\u89d2\u201c\u270f\ufe0f \u753b\u7b14\u201d\u3002\u70b9\u4e0b\u9762\u7684\u6761\u76ee\u8df3\u56de\u4f4d\u7f6e\u3002"
    );

    panelEl.appendChild(head);
    panelEl.appendChild(listEl);
    panelEl.appendChild(hint);
    document.body.appendChild(panelEl);
  }

  function hideRecentPanel() {
    var rp = document.getElementById("odh-recent-panel");
    if (rp) rp.style.display = "none";
  }

  function showPanel() {
    if (!fingerprint) return;
    buildUI();
    hideRecentPanel();
    panelEl.style.display = "flex";
    refreshPanel();
  }

  function hidePanel() {
    if (panelEl) panelEl.style.display = "none";
  }

  function layoutToggles() {
    if (!toggleEl || !inkToggleEl) return;
    var recentToggle = document.getElementById("odh-recent-toggle");
    if (!recentToggle) return;
    var rr = recentToggle.getBoundingClientRect();
    if (!rr || !rr.width) return;
    var x = Math.round(rr.right + 10);
    toggleEl.style.left = x + "px";
    if (toggleEl.style.display !== "none") x += toggleEl.offsetWidth + 10;
    inkToggleEl.style.left = x + "px";
  }

  function inkGroups() {
    var map = {};
    for (var i = 0; i < ink.length; i++) {
      var s = ink[i];
      var g = map[s.page];
      if (!g) g = map[s.page] = { page: s.page, count: 0, t: 0, color: s.color || PEN_COLORS[0].value };
      g.count++;
      if ((s.t || 0) >= g.t) {
        g.t = s.t || 0;
        g.color = s.color || g.color;
      }
    }
    var arr = [];
    for (var k in map) {
      if (Object.prototype.hasOwnProperty.call(map, k)) arr.push(map[k]);
    }
    arr.sort(function (a, b) {
      return a.page - b.page;
    });
    return arr;
  }

  function renderInkItem(g) {
    var row = make("div", "odh-note-item odh-note-ink-item");
    row.setAttribute("data-ink-page", String(g.page));
    var sw = make("div", "odh-note-swatch");
    sw.style.backgroundColor = g.color || PEN_COLORS[0].value;
    row.appendChild(sw);
    var body = make("div", "odh-note-body");
    body.appendChild(make("div", "odh-note-excerpt", "\u270f\ufe0f \u624b\u7ed8\u6807\u8bb0\uff08" + g.count + " \u7b14\uff09"));
    body.appendChild(make("div", "odh-note-meta", "\u7b2c " + g.page + " \u9875 \u00b7 " + ago(g.t)));
    row.appendChild(body);

    var del = make("button", "odh-note-del", "\u2715");
    del.type = "button";
    del.title = "\u5220\u9664\u8fd9\u4e00\u9875\u7684\u6240\u6709\u624b\u7ed8\u6807\u8bb0";
    del.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (!window.confirm("\u786e\u5b9a\u5220\u9664\u7b2c " + g.page + " \u9875\u7684\u6240\u6709\u624b\u7ed8\u6807\u8bb0\u5417\uff1f")) return;
      deleteInkPage(g.page);
    });
    row.appendChild(del);

    row.addEventListener("click", function (e) {
      e.preventDefault();
      jumpToInkGroup(g);
    });
    return row;
  }

  function deleteInkPage(page) {
    var next = [];
    for (var i = 0; i < ink.length; i++) {
      if (ink[i].page !== page) next.push(ink[i]);
    }
    ink = next;
    saveInk();
    renderPage(page);
    refreshPanel();
    toast("\u5df2\u5220\u9664\u624b\u7ed8\u6807\u8bb0");
  }

  function jumpToInkGroup(g) {
    if (!app || !app.pdfDocument) return;
    try {
      app.page = g.page;
    } catch (e) {
      /* ignore */
    }
    flashInkGroup(g.page);
  }

  function flashInkGroup(page) {
    var tries = 0;
    function find() {
      var pv = pageViewFor(page);
      var els = pv && pv.div ? pv.div.querySelectorAll(".odh-ink-stroke") : [];
      if (els.length) {
        try {
          els[0].scrollIntoView({ block: "center", inline: "nearest" });
        } catch (e) {
          /* ignore */
        }
        for (var i = 0; i < els.length; i++) {
          (function (el) {
            el.classList.remove("odh-ink-flash");
            void el.getBoundingClientRect();
            el.classList.add("odh-ink-flash");
            setTimeout(function () {
              el.classList.remove("odh-ink-flash");
            }, 1800);
          })(els[i]);
        }
        return;
      }
      if (tries++ < 100) setTimeout(find, 70);
    }
    setTimeout(find, 30);
  }

  function renderNoteItem(n) {
    var row = make("div", "odh-note-item");
    row.setAttribute("data-id", n.id);

    var sw = make("div", "odh-note-swatch");
    sw.style.backgroundColor = colorDef(n.color).solid;
    row.appendChild(sw);

    var body = make("div", "odh-note-body");
    body.appendChild(make("div", "odh-note-excerpt", n.text || "（无文本）"));
    if (n.note) body.appendChild(make("div", "odh-note-text", n.note));
    var firstPage = firstPageOf(n);
    var pageCount = n.pages ? Object.keys(n.pages).length : 0;
    body.appendChild(
      make(
        "div",
        "odh-note-meta",
        "\u7b2c " + firstPage + " \u9875" + (pageCount > 1 ? " \u7b49" : "") + " \u00b7 " + ago(n.t)
      )
    );
    row.appendChild(body);

    var del = make("button", "odh-note-del", "\u2715");
    del.type = "button";
    del.title = "\u5220\u9664\u8fd9\u6761\u7b14\u8bb0";
    del.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (!window.confirm("\u786e\u5b9a\u5220\u9664\u8fd9\u6761\u7b14\u8bb0\u5417\uff1f")) return;
      if (editorState && editorState.mode === "edit" && editorState.id === n.id) closeEditor();
      deleteNote(n.id);
    });
    row.appendChild(del);

    row.addEventListener("click", function (e) {
      e.preventDefault();
      jumpToNote(n);
    });
    return row;
  }

  function refreshPanel() {
    if (!toggleEl) return;
    var hasDoc = !!(app && app.pdfDocument && fingerprint);
    var groups = inkGroups();
    var total = notes.length + groups.length;
    toggleEl.style.display = hasDoc ? "block" : "none";
    if (inkToggleEl) {
      if (!hasDoc) setDrawMode(false);
      inkToggleEl.style.display = hasDoc ? "block" : "none";
    }
    toggleEl.textContent = "\ud83d\udcdd \u7b14\u8bb0" + (total ? " (" + total + ")" : "");
    layoutToggles();
    if (!countEl || !listEl) return;
    countEl.textContent = total + " \u6761";
    if (!hasDoc) {
      listEl.textContent = "";
      return;
    }
    listEl.textContent = "";
    if (!total) {
      listEl.appendChild(
        make(
          "div",
          "odh-notes-empty",
          "\u8fd8\u6ca1\u6709\u7b14\u8bb0\u6216\u624b\u7ed8\u3002\u9009\u4e2d\u6587\u5b57\u53ef\u4ee5\u9ad8\u4eae / \u5199\u7b14\u8bb0\uff0c\u70b9\u201c\u270f\ufe0f \u753b\u7b14\u201d\u53ef\u4ee5\u5728 PDF \u4e0a\u624b\u5199\u6807\u8bb0\u3002"
        )
      );
      return;
    }
    var entries = [];
    for (var i = 0; i < notes.length; i++) {
      entries.push({ kind: "note", page: firstPageOf(notes[i]), t: notes[i].t || 0, data: notes[i] });
    }
    for (var j = 0; j < groups.length; j++) {
      entries.push({ kind: "ink", page: groups[j].page, t: groups[j].t || 0, data: groups[j] });
    }
    entries.sort(function (a, b) {
      if (a.page !== b.page) return a.page - b.page;
      return a.t - b.t;
    });
    for (var k = 0; k < entries.length; k++) {
      listEl.appendChild(entries[k].kind === "note" ? renderNoteItem(entries[k].data) : renderInkItem(entries[k].data));
    }
  }

  function jumpToNote(n) {
    if (!app || !app.pdfDocument) return;
    var page = firstPageOf(n);
    if (!page) return;
    try {
      app.page = page;
    } catch (e) {
      /* ignore */
    }
    flashNote(n.id);
  }

  function flashNote(id) {
    var tries = 0;
    function find() {
      var els = document.querySelectorAll('#viewer .odh-hl[data-note-id="' + id + '"]');
      if (els.length) {
        try {
          els[0].scrollIntoView({ block: "center", inline: "nearest" });
        } catch (e) {
          /* ignore */
        }
        for (var i = 0; i < els.length; i++) {
          (function (el) {
            el.classList.remove("odh-flash");
            void el.offsetWidth;
            el.classList.add("odh-flash");
            setTimeout(function () {
              el.classList.remove("odh-flash");
            }, 2000);
          })(els[i]);
        }
        return;
      }
      if (tries++ < 100) setTimeout(find, 70);
    }
    setTimeout(find, 30);
  }

  /* ------------------------------------------------------------------ */
  /* freehand pen & eraser                                               */
  /* ------------------------------------------------------------------ */

  function ensureInkBar() {
    if (inkBarEl) return;
    inkBarEl = make("div");
    inkBarEl.id = "odh-ink-bar";

    inkPenBtn = make("button", "odh-ink-btn", "\u270f\ufe0f \u753b\u7b14");
    inkPenBtn.type = "button";
    inkPenBtn.title = "\u81ea\u7531\u4e66\u5199";
    inkPenBtn.addEventListener("click", function (e) {
      e.preventDefault();
      setTool("pen");
    });
    inkBarEl.appendChild(inkPenBtn);

    inkEraserBtn = make("button", "odh-ink-btn", "\ud83e\uddfd \u6a61\u76ae\u64e6");
    inkEraserBtn.type = "button";
    inkEraserBtn.title = "\u64e6\u9664\u7b14\u8ff9";
    inkEraserBtn.addEventListener("click", function (e) {
      e.preventDefault();
      setTool("eraser");
    });
    inkBarEl.appendChild(inkEraserBtn);

    inkBarEl.appendChild(make("span", "odh-ink-sep"));

    inkColorWrap = make("div", "odh-ink-colors");
    for (var i = 0; i < PEN_COLORS.length; i++) {
      (function (c) {
        var b = make("button", "odh-ink-color");
        b.type = "button";
        b.title = c.label;
        b.setAttribute("data-pen-color", c.value);
        b.style.backgroundColor = c.value;
        b.addEventListener("click", function (e) {
          e.preventDefault();
          inkColor = c.value;
          setTool("pen");
        });
        inkColorWrap.appendChild(b);
      })(PEN_COLORS[i]);
    }
    inkBarEl.appendChild(inkColorWrap);

    inkBarEl.appendChild(make("span", "odh-ink-sep"));

    inkSizeWrap = make("div", "odh-ink-sizes");
    for (var j = 0; j < SIZE_LABELS.length; j++) {
      (function (idx) {
        var b = make("button", "odh-ink-size", SIZE_LABELS[idx]);
        b.type = "button";
        b.title = "\u7c97\u7ec6 / \u5927\u5c0f\uff1a" + SIZE_LABELS[idx];
        b.setAttribute("data-size", String(idx));
        b.addEventListener("click", function (e) {
          e.preventDefault();
          inkSize = idx;
          updateInkControls();
        });
        inkSizeWrap.appendChild(b);
      })(j);
    }
    inkBarEl.appendChild(inkSizeWrap);

    inkBarEl.appendChild(make("span", "odh-ink-sep"));

    var doneBtn = make("button", "odh-ink-btn odh-ink-done", "\u5b8c\u6210");
    doneBtn.type = "button";
    doneBtn.id = "odh-ink-done";
    doneBtn.title = "\u9000\u51fa\u753b\u7b14\u6a21\u5f0f";
    doneBtn.addEventListener("click", function (e) {
      e.preventDefault();
      setDrawMode(false);
    });
    inkBarEl.appendChild(doneBtn);

    document.body.appendChild(inkBarEl);
  }

  function setTool(t) {
    if (t !== "pen" && t !== "eraser") return;
    tool = t;
    updateInkControls();
  }

  function updateInkControls() {
    if (inkPenBtn) inkPenBtn.classList.toggle("odh-ink-active", tool === "pen");
    if (inkEraserBtn) inkEraserBtn.classList.toggle("odh-ink-active", tool === "eraser");
    if (inkColorWrap) {
      var colors = inkColorWrap.querySelectorAll(".odh-ink-color");
      for (var i = 0; i < colors.length; i++) {
        colors[i].classList.toggle("odh-ink-active", colors[i].getAttribute("data-pen-color") === inkColor);
      }
    }
    if (inkSizeWrap) {
      var sizes = inkSizeWrap.querySelectorAll(".odh-ink-size");
      for (var j = 0; j < sizes.length; j++) {
        sizes[j].classList.toggle("odh-ink-active", sizes[j].getAttribute("data-size") === String(inkSize));
      }
    }
    document.body.classList.toggle("odh-ink-eraser", drawMode && tool === "eraser");
  }

  function setDrawMode(on) {
    var want = !!on;
    if (want && !fingerprint) want = false;
    if (drawMode === want) return;
    drawMode = want;
    if (inkToggleEl) {
      inkToggleEl.classList.toggle("odh-on", drawMode);
      layoutToggles();
    }
    if (drawMode) {
      ensureInkBar();
      hideToolbar();
      closeEditor();
      hidePanel();
      pendingSelection = null;
      var sel = window.getSelection();
      if (sel && sel.removeAllRanges) sel.removeAllRanges();
      tool = "pen";
      inkBarEl.style.display = "flex";
      document.body.classList.add("odh-draw-mode");
      updateInkControls();
      toast("\u753b\u7b14\u6a21\u5f0f\uff1a\u5728 PDF \u4e0a\u6309\u4f4f\u62d6\u52a8\u5373\u53ef\u4e66\u5199\uff1b\u5de5\u5177\u680f\u91cc\u53ef\u5207\u6362\u6a61\u76ae\u64e6\uff0c\u5b8c\u6210\u540e\u70b9\u201c\u5b8c\u6210\u201d");
    } else {
      if (inkBarEl) inkBarEl.style.display = "none";
      document.body.classList.remove("odh-draw-mode", "odh-ink-eraser");
      if (strokeState) {
        var active = strokeState;
        strokeState = null;
        livePath = null;
        if (active.type === "eraser" && eraseDirty) {
          eraseDirty = false;
          saveInk();
          refreshPanel();
        }
        renderPage(active.pageNumber);
      }
    }
  }

  function updateLiveStroke() {
    if (!strokeState || strokeState.type !== "pen") return;
    var pv = strokeState.pv;
    var svg = ensureInkSvg(strokeState.pageNumber);
    if (!svg) return;
    if (!livePath || !livePath.parentNode) {
      livePath = document.createElementNS(SVG_NS, "path");
      livePath.setAttribute("class", "odh-ink-stroke odh-ink-live");
      livePath.setAttribute("fill", "none");
      livePath.setAttribute("stroke-linecap", "round");
      livePath.setAttribute("stroke-linejoin", "round");
      svg.appendChild(livePath);
    }
    livePath.setAttribute("d", inkPathData(pv, strokeState.points));
    livePath.setAttribute("stroke", strokeState.color);
    livePath.setAttribute("stroke-width", Math.max(0.5, pdfToScreenLength(pv, strokeState.width)).toFixed(2));
  }

  function onViewerPointerDown(evt) {
    if (!drawMode) return;
    if (typeof evt.button === "number" && evt.button !== 0) return;
    if (evt.isPrimary === false) return;
    if (isOurUI(evt.target)) return;
    var hit = pageHit(evt.clientX, evt.clientY);
    if (!hit) return;
    evt.preventDefault();
    evt.stopPropagation();
    var vc = document.getElementById("viewerContainer");
    try {
      if (vc && vc.setPointerCapture) vc.setPointerCapture(evt.pointerId);
    } catch (e) {
      /* ignore */
    }
    if (tool === "pen") {
      var p = pagePdfPoint(hit.pv, evt.clientX, evt.clientY);
      strokeState = {
        type: "pen",
        pointerId: evt.pointerId,
        pageNumber: hit.pageNumber,
        pv: hit.pv,
        points: [p],
        color: inkColor,
        width: screenToPdfLength(hit.pv, PEN_WIDTHS[inkSize]),
        lastX: evt.clientX,
        lastY: evt.clientY
      };
      livePath = null;
      updateLiveStroke();
    } else {
      strokeState = {
        type: "eraser",
        pointerId: evt.pointerId,
        pageNumber: hit.pageNumber,
        pv: hit.pv
      };
      eraseDirty = false;
      eraseAt(hit.pageNumber, hit.pv, evt.clientX, evt.clientY);
    }
  }

  function onDocPointerMove(evt) {
    if (!strokeState) return;
    if (evt.pointerId !== undefined && strokeState.pointerId !== evt.pointerId) return;
    if (evt.preventDefault) evt.preventDefault();
    if (strokeState.type === "pen") {
      var dx = evt.clientX - strokeState.lastX;
      var dy = evt.clientY - strokeState.lastY;
      if (dx * dx + dy * dy < 1.5) return;
      var p = pagePdfPoint(strokeState.pv, evt.clientX, evt.clientY);
      strokeState.points.push(p);
      strokeState.lastX = evt.clientX;
      strokeState.lastY = evt.clientY;
      updateLiveStroke();
    } else {
      eraseAt(strokeState.pageNumber, strokeState.pv, evt.clientX, evt.clientY);
    }
  }

  function commitStroke(st) {
    if (!st) return;
    if (st.type === "pen") {
      if (st.points.length === 1) {
        st.points.push([
          Math.round((st.points[0][0] + 0.01) * 100) / 100,
          Math.round((st.points[0][1] + 0.01) * 100) / 100
        ]);
      }
      ink.push({ id: newId(), page: st.pageNumber, color: st.color, width: st.width, points: st.points, t: Date.now() });
      saveInk();
      renderPage(st.pageNumber);
      refreshPanel();
    } else {
      if (eraseDirty) {
        eraseDirty = false;
        saveInk();
        refreshPanel();
      }
      renderPage(st.pageNumber);
    }
  }

  function endStroke(evt, commit) {
    if (!strokeState) return;
    if (evt && evt.pointerId !== undefined && strokeState.pointerId !== evt.pointerId) return;
    var st = strokeState;
    strokeState = null;
    livePath = null;
    try {
      var vc = document.getElementById("viewerContainer");
      if (vc && vc.releasePointerCapture) vc.releasePointerCapture(st.pointerId);
    } catch (e) {
      /* ignore */
    }
    if (commit) commitStroke(st);
    else renderPage(st.pageNumber);
  }

  function onDocPointerUp(evt) {
    endStroke(evt, true);
  }

  function onDocPointerCancel(evt) {
    endStroke(evt, true);
  }

  /* Erase points of the strokes on one page within the eraser radius.
     A stroke that is only partly touched is split into the remaining pieces. */
  function eraseAt(pageNumber, pv, clientX, clientY) {
    var p = pagePdfPoint(pv, clientX, clientY);
    var radius = screenToPdfLength(pv, ERASER_RADII[inkSize]);
    if (!(radius > 0)) return;
    var r2 = radius * radius;
    var changed = false;
    var next = [];
    for (var i = 0; i < ink.length; i++) {
      var s = ink[i];
      if (s.page !== pageNumber) {
        next.push(s);
        continue;
      }
      var pts = s.points;
      var any = false;
      for (var k = 0; k < pts.length; k++) {
        var dx = pts[k][0] - p[0];
        var dy = pts[k][1] - p[1];
        if (dx * dx + dy * dy <= r2) {
          any = true;
          break;
        }
      }
      if (!any) {
        next.push(s);
        continue;
      }
      changed = true;
      var run = [];
      var runs = [];
      for (var k2 = 0; k2 < pts.length; k2++) {
        var ex = pts[k2][0] - p[0];
        var ey = pts[k2][1] - p[1];
        if (ex * ex + ey * ey <= r2) {
          if (run.length >= 2) runs.push(run);
          run = [];
        } else {
          run.push(pts[k2]);
        }
      }
      if (run.length >= 2) runs.push(run);
      for (var r = 0; r < runs.length; r++) {
        next.push({ id: newId(), page: s.page, color: s.color, width: s.width, points: runs[r], t: s.t || Date.now() });
      }
    }
    if (changed) {
      ink = next;
      eraseDirty = true;
      schedulePageRender(pageNumber);
    }
  }

  /* ------------------------------------------------------------------ */
  /* pdf.js lifecycle                                                    */
  /* ------------------------------------------------------------------ */

  function onDocumentLoaded() {
    var doc = app.pdfDocument;
    fingerprint = doc ? (doc.fingerprints && doc.fingerprints[0]) || doc.fingerprint || null : null;
    if (drawMode) setDrawMode(false);
    clearAllLayers();
    loadNotes(fingerprint);
    loadInk(fingerprint);
    pendingSelection = null;
    eraseDirty = false;
    hideToolbar();
    closeEditor();
    hidePanel();
    refreshPanel();
  }

  function init() {
    app = window.PDFViewerApplication;
    if (!app || !app.eventBus || app.__odhNotesReady) return;
    app.__odhNotesReady = true;

    buildUI();
    /* place the notes / pen buttons right next to the "最近阅读" button */
    layoutToggles();
    ensureToolbar();
    ensureEditor();

    app.eventBus.on("documentloaded", onDocumentLoaded);
    app.eventBus.on("pagesinit", function () {
      renderAllPages();
      refreshPanel();
    });
    app.eventBus.on("pagerendered", function (evt) {
      if (evt && evt.pageNumber) renderPage(evt.pageNumber);
    });

    document.addEventListener("mouseup", onDocMouseUp);
    document.addEventListener(
      "mousedown",
      function (evt) {
        if (!isOurUI(evt.target)) hideToolbar();
      },
      true
    );
    document.addEventListener("keydown", function (evt) {
      if (evt.key === "Escape") {
        if (drawMode) {
          setDrawMode(false);
          return;
        }
        hideToolbar();
      }
    });
    document.addEventListener("pointermove", onDocPointerMove, { passive: false });
    document.addEventListener("pointerup", onDocPointerUp);
    document.addEventListener("pointercancel", onDocPointerCancel);
    document.addEventListener(
      "click",
      function (evt) {
        var t = evt.target;
        if (t && t.closest && t.closest("#odh-recent-toggle")) hidePanel();
      },
      true
    );

    var vc = document.getElementById("viewerContainer");
    if (vc) {
      vc.addEventListener("scroll", hideToolbar, { passive: true });
      vc.addEventListener("click", onViewerClick, true);
      vc.addEventListener("pointerdown", onViewerPointerDown, true);
      vc.addEventListener(
        "mousedown",
        function (evt) {
          if (drawMode) {
            evt.preventDefault();
            evt.stopPropagation();
          }
        },
        true
      );
      vc.addEventListener(
        "click",
        function (evt) {
          if (drawMode) {
            evt.preventDefault();
            evt.stopPropagation();
          }
        },
        true
      );
      vc.addEventListener(
        "dblclick",
        function (evt) {
          if (drawMode) {
            evt.preventDefault();
            evt.stopPropagation();
          }
        },
        true
      );
    }

    window.addEventListener("resize", function () {
      hideToolbar();
      layoutToggles();
    });
    window.addEventListener("storage", function (evt) {
      if (!fingerprint || !app || !app.pdfDocument) return;
      if (evt.key === STORE_KEY) {
        loadNotes(fingerprint);
        renderAllPages();
        refreshPanel();
      } else if (evt.key === INK_KEY) {
        loadInk(fingerprint);
        renderAllPages();
        refreshPanel();
      }
    });
  }

  function boot() {
    if (window.PDFViewerApplication) {
      init();
      return;
    }
    document.addEventListener(
      "webviewerloaded",
      function () {
        init();
      },
      { once: true }
    );
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
