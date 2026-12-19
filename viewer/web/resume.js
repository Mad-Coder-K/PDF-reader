/*
 * Reading-position memory for the bundled pdf.js viewer.
 *
 * pdf.js itself has no "resume where I stopped" feature: every new document
 * starts at page 1. This small add-on stores the current page plus the scroll
 * offset inside that page, keyed by the PDF's fingerprint (a hash of the file
 * content), so reopening the same PDF -- even after closing the browser --
 * returns to the same spot.
 *
 * Data lives in localStorage of the local reader origin only
 * (http://127.0.0.1:38765 by default; storage is per port).
 */
(function () {
  "use strict";

  var STORE_KEY = "odh.pdfpos.v1";
  var MAX_ENTRIES = 300;
  var SAVE_DELAY = 400;

  var app = null;
  var containerEl = null;
  var fingerprint = null;
  var pendingEntry = null;
  var restoring = false;
  var saveTimer = null;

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
    } catch (e) {
      /* storage full or disabled -- ignore */
    }
  }

  function prune(store) {
    var keys = Object.keys(store);
    if (keys.length <= MAX_ENTRIES) return store;
    keys.sort(function (a, b) {
      return (store[a] && store[a].t ? store[a].t : 0) - (store[b] && store[b].t ? store[b].t : 0);
    });
    var drop = keys.length - MAX_ENTRIES;
    for (var i = 0; i < drop; i++) delete store[keys[i]];
    return store;
  }

  function viewerContainer() {
    if (!containerEl) containerEl = document.getElementById("viewerContainer");
    return containerEl;
  }

  /* Which page is at the top of the viewport, and how far into it we are. */
  function currentPosition() {
    var box = viewerContainer();
    if (!box) return null;
    var top = box.getBoundingClientRect().top + 1;
    var pages = box.querySelectorAll(".page[data-page-number]");
    for (var i = 0; i < pages.length; i++) {
      var r = pages[i].getBoundingClientRect();
      if (r.height > 0 && r.bottom > top) {
        var frac = (top - r.top) / r.height;
        if (!isFinite(frac)) frac = 0;
        return {
          page: parseInt(pages[i].getAttribute("data-page-number"), 10) || 0,
          frac: Math.min(1, Math.max(0, frac))
        };
      }
    }
    return null;
  }

  function saveNow() {
    if (restoring || !fingerprint || !app || !app.pdfDocument) return;
    var pos = currentPosition();
    if (!pos || !pos.page) return;
    var store = readStore();
    store[fingerprint] = {
      p: pos.page,
      f: Math.round(pos.frac * 1000) / 1000,
      t: Date.now()
    };
    writeStore(prune(store));
  }

  function scheduleSave() {
    if (restoring) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, SAVE_DELAY);
  }

  function toast(text) {
    try {
      var el = document.createElement("div");
      el.textContent = text;
      var s = el.style;
      s.position = "fixed";
      s.right = "18px";
      s.bottom = "18px";
      s.zIndex = "10000";
      s.maxWidth = "360px";
      s.padding = "10px 14px";
      s.borderRadius = "8px";
      s.background = "rgba(32,33,36,.92)";
      s.color = "#fff";
      s.font = "13px/1.5 system-ui, 'Microsoft YaHei', sans-serif";
      s.boxShadow = "0 4px 16px rgba(0,0,0,.25)";
      s.pointerEvents = "none";
      s.opacity = "0";
      s.transition = "opacity .35s ease";
      document.body.appendChild(el);
      requestAnimationFrame(function () {
        el.style.opacity = "1";
      });
      setTimeout(function () {
        el.style.opacity = "0";
        setTimeout(function () {
          if (el.parentNode) el.parentNode.removeChild(el);
        }, 500);
      }, 2600);
    } catch (e) {
      /* cosmetic only */
    }
  }

  function restorePosition(entry) {
    var target = parseInt(entry.p, 10) || 1;
    var total = app.pagesCount || target;
    if (target > total) target = total;
    if (target < 1) return;

    var frac = Math.min(1, Math.max(0, Number(entry.f) || 0));
    var tries = 0;
    var manual = false;

    function markManual() {
      manual = true;
    }

    function place() {
      if (manual) return;
      var box = viewerContainer();
      if (!box) return;
      var el = box.querySelector('.page[data-page-number="' + target + '"]');
      var r = el ? el.getBoundingClientRect() : null;
      if (!el || !r || r.height < 1) {
        if (tries++ < 240) requestAnimationFrame(place);
        return;
      }
      var cr = box.getBoundingClientRect();
      box.scrollTop += cr.top - r.top - frac * r.height;
      toast("\u5df2\u56de\u5230\u4e0a\u6b21\u9605\u8bfb\u4f4d\u7f6e\uff1a\u7b2c " + target + " \u9875");
    }

    restoring = true;
    document.addEventListener("wheel", markManual, { passive: true, once: true });
    document.addEventListener("keydown", markManual, { passive: true, once: true });
    try {
      app.page = target;
    } catch (e) {
      /* ignore */
    }
    requestAnimationFrame(place);
    /* settle pass: pdf.js may still adjust the scroll position itself */
    setTimeout(function () {
      if (!manual) place();
    }, 350);
    setTimeout(function () {
      restoring = false;
    }, 1200);
  }

  function init() {
    app = window.PDFViewerApplication;
    if (!app || !app.eventBus || app.__odhResumeReady) return;
    app.__odhResumeReady = true;

    var box = viewerContainer();
    if (box) box.addEventListener("scroll", scheduleSave, { passive: true });

    app.eventBus.on("documentloaded", function () {
      var doc = app.pdfDocument;
      fingerprint = doc ? (doc.fingerprints && doc.fingerprints[0]) || doc.fingerprint || null : null;
      var explicit = /[#&?]page=/.test(location.hash + location.search);
      pendingEntry = explicit || !fingerprint ? null : readStore()[fingerprint] || null;
    });

    app.eventBus.on("pagesinit", function () {
      if (!pendingEntry) return;
      var entry = pendingEntry;
      pendingEntry = null;
      restorePosition(entry);
    });

    window.addEventListener("pagehide", saveNow);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") saveNow();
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
