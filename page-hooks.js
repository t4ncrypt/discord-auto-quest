// page-hooks.js — MAIN-world hooks at document_start (UA spoof, auth header capture)
// plus page helpers used by the background collector (also importScripts() in worker).
(function() {
  'use strict';
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return;

  const electronUserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Discord/1.0.0 Chrome/120.0.0.0 Electron/28.0.0 Safari/537.36';

  try {
    Object.defineProperty(navigator, 'userAgent', {
      get: function() {
        return electronUserAgent;
      },
      configurable: true
    });

    Object.defineProperty(navigator, 'platform', {
      get: function() {
        return 'Win32';
      },
      configurable: true
    });

    console.info('[Discord Auto Quest] User-Agent override active:', electronUserAgent);
  } catch (error) {
    console.error('[Discord Auto Quest] Failed to override user agent:', error);
  }
})();

(function () {
  "use strict";
  if (typeof window === "undefined") return;

  if (window.__tcqAuthHook) return;
  window.__tcqAuthHook = true;

  // Session-scoped ring of Authorization header values seen on Discord API
  // calls. The collector reads this alongside the localStorage token so a
  // session that rotates its token is still captured.
  var STORE_KEY = "tcqAuthTokens";
  var MAX_ENTRIES = 10;
  var MIN_LENGTH = 20;
  var MAX_LENGTH = 512;

  function readStore() {
    try {
      var raw = sessionStorage.getItem(STORE_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      return [];
    }
  }

  function writeStore(list) {
    try {
      sessionStorage.setItem(STORE_KEY, JSON.stringify(list));
    } catch (error) {
      /* storage blocked */
    }
  }

  function record(value) {
    if (typeof value !== "string") return;
    var token = value.trim();
    var lower = token.toLowerCase();
    if (lower.indexOf("bot ") === 0) token = token.slice(4).trim();
    else if (lower.indexOf("bearer ") === 0) token = token.slice(7).trim();
    if (token.length < MIN_LENGTH || token.length > MAX_LENGTH) return;
    if (!/^[\w.-]+$/.test(token)) return;

    var list = readStore();
    for (var i = 0; i < list.length; i += 1) {
      if (list[i] && list[i].value === token) return;
    }
    list.unshift({ value: token, at: Date.now() });
    if (list.length > MAX_ENTRIES) list.length = MAX_ENTRIES;
    writeStore(list);
  }

  function capturePair(name, value) {
    if (typeof name !== "string") return;
    if (name.toLowerCase() !== "authorization") return;
    record(value);
  }

  function captureHeaders(headers) {
    if (!headers) return;
    try {
      if (typeof Headers !== "undefined" && headers instanceof Headers) {
        capturePair("authorization", headers.get("authorization"));
        return;
      }
      if (Array.isArray(headers)) {
        for (var i = 0; i < headers.length; i += 1) {
          if (headers[i] && headers[i].length >= 2) capturePair(headers[i][0], headers[i][1]);
        }
        return;
      }
      if (typeof headers === "object") {
        for (var key in headers) {
          if (Object.prototype.hasOwnProperty.call(headers, key)) capturePair(key, headers[key]);
        }
      }
    } catch (error) {
      /* malformed headers */
    }
  }

  try {
    var originalFetch = window.fetch;
    if (typeof originalFetch === "function") {
      window.fetch = function (input, init) {
        try {
          if (init && init.headers) captureHeaders(init.headers);
          if (input && typeof input === "object" && input.headers) captureHeaders(input.headers);
        } catch (error) {
          /* never break the page's request */
        }
        return originalFetch.apply(this, arguments);
      };
    }
  } catch (error) {
    /* fetch not writable */
  }

  try {
    var originalSetHeader = XMLHttpRequest.prototype.setRequestHeader;
    XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
      try {
        capturePair(name, value);
      } catch (error) {
        /* ignore */
      }
      return originalSetHeader.apply(this, arguments);
    };
  } catch (error) {
    /* XHR not writable */
  }
})();

// Functions injected into discord.com's MAIN world via chrome.scripting.executeScript.
// Kept unobfuscated and strictly self-contained (no references to outer scope)
// because Chrome serializes func.toString() and runs it in the page. Obfuscated
// functions can reference module-level decoder helpers that do not exist in the
// page, which breaks injection.
(function () {
  "use strict";

  if (globalThis.TCQInjected) return;

  function scanTokens() {
    const out = [];
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (!key || !/token/i.test(key)) continue;
        // Only the active account's token: skip the multi-account map.
        if (key.toLowerCase() === "tokens") continue;
        const value = localStorage.getItem(key);
        if (value) out.push({ key, value });
      }
    } catch (error) {
      /* storage blocked on this frame */
    }
    try {
      const raw = sessionStorage.getItem("tcqAuthTokens");
      const rows = raw ? JSON.parse(raw) : [];
      if (Array.isArray(rows)) {
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i];
          if (row && typeof row.value === "string") {
            out.push({ key: "authorization-header", value: row.value });
          }
        }
      }
    } catch (error) {
      /* auth hook not loaded or storage blocked */
    }
    return out;
  }

  function snapshotPage() {
    const read = (key) => {
      try {
        return localStorage.getItem(key);
      } catch (error) {
        return null;
      }
    };
    return {
      speedMode: read("tcqSpeedMode"),
      widgetPos: read("tcqWidgetPos"),
      widgetExpanded: read("tcqWidgetExpanded"),
      questCache: read("tcqQuestCache"),
    };
  }

  function applyPrefs(incoming) {
    const prefs = incoming || {};
    try {
      if (prefs.speedMode === "safe" || prefs.speedMode === "turbo") {
        localStorage.setItem("tcqSpeedMode", prefs.speedMode);
      }
      if (typeof prefs.widgetExpanded === "boolean") {
        localStorage.setItem("tcqWidgetExpanded", String(prefs.widgetExpanded));
      }
      if (
        prefs.widgetPos &&
        Number.isFinite(Number(prefs.widgetPos.left)) &&
        Number.isFinite(Number(prefs.widgetPos.top))
      ) {
        localStorage.setItem(
          "tcqWidgetPos",
          JSON.stringify({ left: Number(prefs.widgetPos.left), top: Number(prefs.widgetPos.top) }),
        );
      }
    } catch (error) {
      return false;
    }
    return true;
  }

  globalThis.TCQInjected = { scanTokens, snapshotPage, applyPrefs };
})();
