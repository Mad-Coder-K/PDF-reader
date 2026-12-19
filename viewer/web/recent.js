/*
 * Recent-files history for the bundled pdf.js viewer.
 *
 * Browsers never reveal the real path of a file picked in a file dialog, so we
 * store a FileSystemFileHandle instead (Chrome's File System Access API). A
 * handle is a durable reference to the file on disk: one click reopens it even
 * after a browser restart (Chrome then asks once for permission).
 *
 * Two kinds of entries are kept:
 *   - { kind: "handle" } : picked through the picker or dropped onto the page
 *   - { kind: "url" }    : a PDF opened as  viewer.html?file=/some/file.pdf
 *
 * Everything is stored locally in IndexedDB for the reader's origin
 * (http://127.0.0.1:38765 by default; storage is per port).
 */
(function () {
  "use strict";

  var DB_NAME = "odh-reader";
  var DB_STORE = "files";
  var DB_VER = 1;
  var MAX_ENTRIES = 50;

  var app = null;
  var dbPromise = null;
  var pendingOpen = Promise.resolve(null);
  var pendingDrop = null;

  var toggleBtn = null;
  var panelEl = null;
  var listEl = null;
  var hintEl = null;

  /* ------------------------------------------------------------------ */
  /* storage                                                             */
  /* ------------------------------------------------------------------ */

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) {
          var store = db.createObjectStore(DB_STORE, { keyPath: "key" });
          store.createIndex("t", "t", { unique: false });
        }
      };
      req.onsuccess = function () {
        resolve(req.result);
      };
      req.onerror = function () {
        reject(req.error);
      };
    });
    return dbPromise;
  }

  function storeReq(mode, fn) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(DB_STORE, mode);
        var store = tx.objectStore(DB_STORE);
        var req = fn(store);
        tx.oncomplete = function () {
          resolve(req ? req.result : undefined);
        };
        tx.onerror = function () {
          reject(tx.error);
        };
        tx.onabort = function () {
          reject(tx.error);
        };
        if (req) {
          req.onerror = function () {
            reject(req.error);
          };
        }
      });
    });
  }

  function getAll() {
    return storeReq("readonly", function (s) {
      return s.getAll();
    }).then(function (rows) {
      return (rows || []).sort(function (a, b) {
        return (b.t || 0) - (a.t || 0);
      });
    });
  }

  function getOne(key) {
    return storeReq("readonly", function (s) {
      return s.get(key);
    });
  }

  function putOne(entry) {
    return storeReq("readwrite", function (s) {
      return s.put(entry);
    });
  }

  function deleteOne(key) {
    return storeReq("readwrite", function (s) {
      return s.delete(key);
    });
  }

  function clearAll() {
    return storeReq("readwrite", function (s) {
      return s.clear();
    });
  }

  function trim() {
    return getAll().then(function (rows) {
      if (rows.length <= MAX_ENTRIES) return;
      var extra = rows.slice(MAX_ENTRIES);
      return Promise.all(
        extra.map(function (e) {
          return deleteOne(e.key);
        })
      );
    });
  }

  /* ------------------------------------------------------------------ */
  /* helpers                                                             */
  /* ------------------------------------------------------------------ */

  function style(el, props) {
    for (var k in props) {
      if (Object.prototype.hasOwnProperty.call(props, k)) el.style[k] = props[k];
    }
    return el;
  }

  function pageOf(fingerprint) {
    if (!fingerprint) return 0;
    try {
      var store = JSON.parse(localStorage.getItem("odh.pdfpos.v1") || "{}");
      var entry = store[fingerprint];
      return (entry && entry.p) || 0;
    } catch (e) {
      return 0;
    }
  }

  function ago(ts) {
    var d = Date.now() - (ts || 0);
    if (d < 60 * 1000) return "\u521a\u521a";
    if (d < 60 * 60 * 1000) return Math.floor(d / 60000) + " \u5206\u949f\u524d";
    if (d < 24 * 60 * 60 * 1000) return Math.floor(d / 3600000) + " \u5c0f\u65f6\u524d";
    if (d < 30 * 24 * 60 * 60 * 1000) return Math.floor(d / 86400000) + " \u5929\u524d";
    var dt = new Date(ts);
    return dt.getFullYear() + "-" + pad(dt.getMonth() + 1) + "-" + pad(dt.getDate());
  }

  function pad(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function toast(text) {
    try {
      var el = document.createElement("div");
      el.textContent = text;
      style(el, {
        position: "fixed",
        right: "18px",
        bottom: "18px",
        zIndex: "100000",
        maxWidth: "360px",
        padding: "10px 14px",
        borderRadius: "8px",
        background: "rgba(32,33,36,.94)",
        color: "#fff",
        font: "13px/1.5 system-ui, 'Microsoft YaHei', sans-serif",
        boxShadow: "0 4px 16px rgba(0,0,0,.28)",
        pointerEvents: "none",
        opacity: "0",
        transition: "opacity .3s ease"
      });
      document.body.appendChild(el);
      requestAnimationFrame(function () {
        el.style.opacity = "1";
      });
      setTimeout(function () {
        el.style.opacity = "0";
        setTimeout(function () {
          el.remove();
        }, 400);
      }, 2400);
    } catch (e) {
      /* cosmetic */
    }
  }

  /* ------------------------------------------------------------------ */
  /* opening files                                                       */
  /* ------------------------------------------------------------------ */

  function openFile(file) {
    app.open({
      url: URL.createObjectURL(file),
      originalUrl: encodeURIComponent(file.name)
    });
  }

  async function rememberHandle(handle) {
    var file = await handle.getFile();
    var key = handle.name + "|" + file.size + "|" + file.lastModified;
    await putOne({
      key: key,
      kind: "handle",
      name: handle.name,
      handle: handle,
      t: Date.now()
    });
    await trim();
    return key;
  }

  async function pickFiles() {
    if (!window.showOpenFilePicker) {
      toast("\u5f53\u524d\u6d4f\u89c8\u5668\u4e0d\u652f\u6301\u8bb0\u4f4f\u6587\u4ef6\uff0c\u8bf7\u76f4\u63a5\u628a PDF \u62d6\u8fdb\u9875\u9762");
      return;
    }
    try {
      var handles = await window.showOpenFilePicker({
        types: [{ description: "PDF", accept: { "application/pdf": [".pdf"] } }],
        multiple: false,
        excludeAcceptAllOption: false
      });
      if (!handles || !handles.length) return;
      var handle = handles[0];
      var key = await rememberHandle(handle);
      pendingOpen = Promise.resolve(key);
      var file = await handle.getFile();
      hidePanel();
      openFile(file);
    } catch (e) {
      if (e && e.name === "AbortError") return; /* user cancelled */
      toast("\u6253\u5f00\u5931\u8d25\uff1a" + ((e && e.message) || e));
    }
  }

  async function openEntry(entry) {
    if (entry.kind === "url") {
      try {
        location.href = entry.openUrl || location.href;
      } catch (e) {
        toast("\u65e0\u6cd5\u6253\u5f00");
      }
      return;
    }
    try {
      var perm = await entry.handle.queryPermission({ mode: "read" });
      if (perm !== "granted") {
        perm = await entry.handle.requestPermission({ mode: "read" });
      }
      if (perm !== "granted") {
        toast("\u6ca1\u6709\u83b7\u5f97\u6587\u4ef6\u8bfb\u53d6\u6743\u9650");
        return;
      }
      var file = await entry.handle.getFile();
      pendingOpen = Promise.resolve(entry.key);
      hidePanel();
      openFile(file);
    } catch (e) {
      if (e && e.name === "NotFoundError") {
        await deleteOne(entry.key);
        await refresh();
        toast("\u6587\u4ef6\u5df2\u79fb\u52a8\u6216\u5220\u9664\uff0c\u5df2\u4ece\u5217\u8868\u79fb\u9664");
        return;
      }
      if (e && e.name === "AbortError") return;
      toast("\u6253\u5f00\u5931\u8d25\uff1a" + ((e && e.message) || e));
    }
  }

  /* ------------------------------------------------------------------ */
  /* UI                                                                  */
  /* ------------------------------------------------------------------ */

  function buildUI() {
    if (toggleBtn) return;

    toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.id = "odh-recent-toggle";
    toggleBtn.title = "\u6700\u8fd1\u9605\u8bfb\u7684 PDF";
    toggleBtn.textContent = "\ud83d\udcda \u6700\u8fd1\u9605\u8bfb";
    style(toggleBtn, {
      position: "fixed",
      left: "14px",
      bottom: "14px",
      zIndex: "100000",
      padding: "8px 14px",
      border: "1px solid rgba(255,255,255,.18)",
      borderRadius: "18px",
      background: "rgba(42,43,46,.94)",
      color: "#fff",
      font: "13px/1.2 system-ui, 'Microsoft YaHei', sans-serif",
      cursor: "pointer",
      boxShadow: "0 3px 12px rgba(0,0,0,.3)"
    });
    toggleBtn.addEventListener("click", function (e) {
      e.preventDefault();
      if (panelEl && panelEl.style.display !== "none") hidePanel();
      else showPanel();
    });
    document.body.appendChild(toggleBtn);

    panelEl = document.createElement("div");
    panelEl.id = "odh-recent-panel";
    style(panelEl, {
      position: "fixed",
      left: "14px",
      bottom: "56px",
      zIndex: "100000",
      width: "360px",
      maxHeight: "62vh",
      display: "none",
      flexDirection: "column",
      border: "1px solid rgba(255,255,255,.14)",
      borderRadius: "12px",
      background: "rgba(37,38,41,.97)",
      color: "#eee",
      font: "13px/1.45 system-ui, 'Microsoft YaHei', sans-serif",
      boxShadow: "0 10px 30px rgba(0,0,0,.45)",
      overflow: "hidden"
    });

    var head = document.createElement("div");
    style(head, {
      display: "flex",
      alignItems: "center",
      gap: "8px",
      padding: "10px 12px",
      borderBottom: "1px solid rgba(255,255,255,.1)"
    });

    var title = document.createElement("div");
    title.textContent = "\u6700\u8fd1\u9605\u8bfb";
    style(title, { flex: "1", fontWeight: "600" });
    head.appendChild(title);

    var openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.textContent = "\u6253\u5f00\u6587\u4ef6\u2026";
    style(openBtn, ghostButtonStyle());
    openBtn.addEventListener("click", function (e) {
      e.preventDefault();
      pickFiles();
    });
    head.appendChild(openBtn);

    var clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.textContent = "\u6e05\u7a7a";
    clearBtn.title = "\u6e05\u9664\u5168\u90e8\u8bb0\u5f55";
    style(clearBtn, ghostButtonStyle());
    clearBtn.addEventListener("click", async function (e) {
      e.preventDefault();
      if (!window.confirm("\u786e\u5b9a\u6e05\u7a7a\u6700\u8fd1\u9605\u8bfb\u8bb0\u5f55\uff1f")) return;
      await clearAll();
      await refresh();
    });
    head.appendChild(clearBtn);

    panelEl.appendChild(head);

    listEl = document.createElement("div");
    style(listEl, { overflow: "auto", padding: "4px 0" });
    panelEl.appendChild(listEl);

    hintEl = document.createElement("div");
    style(hintEl, {
      padding: "8px 12px",
      borderTop: "1px solid rgba(255,255,255,.08)",
      color: "#9aa0a6",
      fontSize: "12px",
      lineHeight: "1.5"
    });
    hintEl.textContent =
      "\u4e0b\u6b21\u53ea\u9700\u70b9\u4e00\u4e0b\u3002\u4e5f\u53ef\u4ee5\u628a PDF \u76f4\u63a5\u62d6\u8fdb\u9875\u9762\uff0c\u4f1a\u81ea\u52a8\u8bb0\u4f4f\u3002";
    panelEl.appendChild(hintEl);

    document.body.appendChild(panelEl);
  }

  function ghostButtonStyle() {
    return {
      padding: "4px 10px",
      border: "1px solid rgba(255,255,255,.2)",
      borderRadius: "6px",
      background: "transparent",
      color: "#ddd",
      font: "12px/1.2 system-ui, 'Microsoft YaHei', sans-serif",
      cursor: "pointer"
    };
  }

  function showPanel() {
    if (!panelEl) buildUI();
    panelEl.style.display = "flex";
    refresh();
  }

  function hidePanel() {
    if (panelEl) panelEl.style.display = "none";
  }

  function renderRow(entry) {
    var row = document.createElement("div");
    style(row, {
      display: "flex",
      alignItems: "center",
      gap: "8px",
      padding: "8px 12px",
      cursor: "pointer",
      borderBottom: "1px solid rgba(255,255,255,.05)"
    });
    row.addEventListener("mouseenter", function () {
      row.style.background = "rgba(255,255,255,.07)";
    });
    row.addEventListener("mouseleave", function () {
      row.style.background = "transparent";
    });
    row.addEventListener("click", function () {
      openEntry(entry);
    });

    var main = document.createElement("div");
    style(main, { flex: "1", minWidth: "0" });

    var name = document.createElement("div");
    name.textContent = entry.name || "(未命名)";
    style(name, {
      whiteSpace: "nowrap",
      overflow: "hidden",
      textOverflow: "ellipsis",
      color: "#f1f1f1"
    });
    name.title = entry.kind === "url" ? entry.openUrl || "" : entry.name || "";
    main.appendChild(name);

    var page = pageOf(entry.fp);
    var meta = document.createElement("div");
    meta.textContent =
      (page ? "\u7b2c " + page + " \u9875 \u00b7 " : "") +
      ago(entry.t) +
      (entry.kind === "url" ? " \u00b7 \u7f51\u9875\u5185\u6587\u4ef6" : "");
    style(meta, { color: "#9aa0a6", fontSize: "12px", marginTop: "2px" });
    main.appendChild(meta);

    row.appendChild(main);

    var del = document.createElement("button");
    del.type = "button";
    del.textContent = "\u2715";
    del.title = "\u4ece\u5217\u8868\u79fb\u9664";
    style(del, {
      border: "none",
      background: "transparent",
      color: "#8a8f94",
      cursor: "pointer",
      fontSize: "14px",
      padding: "2px 6px",
      borderRadius: "4px"
    });
    del.addEventListener("click", async function (e) {
      e.preventDefault();
      e.stopPropagation();
      await deleteOne(entry.key);
      await refresh();
    });
    row.appendChild(del);

    return row;
  }

  async function refresh() {
    if (!listEl) return;
    var rows;
    try {
      rows = await getAll();
    } catch (e) {
      listEl.textContent = "\u8bfb\u53d6\u5386\u53f2\u8bb0\u5f55\u5931\u8d25";
      return;
    }
    listEl.textContent = "";
    if (!rows.length) {
      var empty = document.createElement("div");
      empty.textContent =
        "\u8fd8\u6ca1\u6709\u8bb0\u5f55\u3002\u70b9\u4e0a\u9762\u7684\u201c\u6253\u5f00\u6587\u4ef6\u2026\u201d\u9009\u4e00\u4e2a PDF\uff0c\u4e0b\u6b21\u5c31\u80fd\u4e00\u952e\u6253\u5f00\u3002";
      style(empty, { padding: "14px 12px", color: "#9aa0a6" });
      listEl.appendChild(empty);
      return;
    }
    for (var i = 0; i < rows.length; i++) listEl.appendChild(renderRow(rows[i]));
  }

  /* ------------------------------------------------------------------ */
  /* pdf.js integration                                                  */
  /* ------------------------------------------------------------------ */

  function currentUrlFile() {
    try {
      var params = new URLSearchParams(location.search);
      var file = params.get("file");
      if (!file) return null;
      var abs = new URL(file, location.href);
      if (abs.origin !== location.origin) return null;
      return abs;
    } catch (e) {
      return null;
    }
  }

  async function rememberUrlEntry(abs, fingerprint) {
    var name = "";
    try {
      name = decodeURIComponent(abs.pathname.split("/").pop() || "");
    } catch (e) {
      name = abs.pathname.split("/").pop() || "";
    }
    var viewerUrl = new URL(location.href);
    viewerUrl.search = "?file=" + encodeURIComponent(abs.pathname);
    viewerUrl.hash = "";
    var key = "url:" + abs.href;
    var old = await getOne(key);
    await putOne({
      key: key,
      kind: "url",
      name: name,
      openUrl: viewerUrl.href,
      t: Date.now(),
      fp: fingerprint || (old && old.fp) || null
    });
    await trim();
  }

  async function onDocumentLoaded() {
    var doc = app.pdfDocument;
    var fp = doc ? (doc.fingerprints && doc.fingerprints[0]) || doc.fingerprint || null : null;
    var key = await pendingOpen.catch(function () {
      return null;
    });
    pendingOpen = Promise.resolve(null);
    if (pendingDrop) {
      try {
        var dropped = await pendingDrop;
        if (dropped && !key) key = dropped;
      } catch (e) {
        /* ignore */
      }
      pendingDrop = null;
    }
    try {
      if (key) {
        var entry = await getOne(key);
        if (entry) {
          entry.fp = fp || entry.fp;
          entry.t = Date.now();
          await putOne(entry);
        }
      } else {
        var abs = currentUrlFile();
        if (abs) await rememberUrlEntry(abs, fp);
      }
    } catch (e) {
      /* storage problems should never break reading */
    }
    hidePanel();
    refresh();
  }

  function init() {
    app = window.PDFViewerApplication;
    if (!app || !app.eventBus || app.__odhRecentReady) return;
    app.__odhRecentReady = true;

    buildUI();

    app.eventBus.on("documentloaded", onDocumentLoaded);

    /* remember files dropped onto the viewer (they come with a real handle) */
    app.eventBus.on("fileinputchange", function (evt) {
      var src = evt && evt.fileInput;
      if (!src || !src.items || !src.items.length) return;
      var item = src.items[0];
      if (typeof item.getAsFileSystemHandle !== "function") return;
      try {
        pendingDrop = item.getAsFileSystemHandle().then(function (handle) {
          if (!handle || handle.kind !== "file") return null;
          return rememberHandle(handle);
        });
      } catch (e) {
        pendingDrop = null;
      }
    });

    /* route the viewer's own "open file" button through the picker so that
       the chosen file is remembered */
    document.addEventListener(
      "click",
      function (evt) {
        var t = evt.target;
        if (!t || !t.closest || !t.closest("#secondaryOpenFile")) return;
        if (!window.showOpenFilePicker) return;
        evt.preventDefault();
        evt.stopPropagation();
        try {
          app.secondaryToolbar && app.secondaryToolbar.close();
        } catch (e) {
          /* ignore */
        }
        pickFiles();
      },
      true
    );

    /* on the empty viewer, offer the history right away */
    setTimeout(function () {
      if (app && !app.pagesCount) showPanel();
    }, 600);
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
