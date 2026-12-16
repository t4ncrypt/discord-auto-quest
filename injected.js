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
