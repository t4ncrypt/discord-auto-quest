// quest-home.js — all page-side code in one file.
// - Service worker: imported by background.js for the TCQInjected helpers.
// - MAIN world at document_start: User-Agent spoof + Authorization header hook.
// - ISOLATED world at document_idle: the in-page widget.
// - MAIN world when injected by background.js: the quest engine.
(function () {
  "use strict";

  // ---- service worker: helper functions serialized into Discord tabs ----
  if (typeof importScripts === "function" && typeof window === "undefined") {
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
    return;
  }

  const extensionApi =
    typeof chrome !== "undefined" &&
    chrome &&
    chrome.runtime &&
    chrome.runtime.id;

  // ---- ISOLATED content script: widget ----
  if (extensionApi) {
    (function () {
      "use strict";
      if (window.__tcqQuestHomeLoaded) return;
      window.__tcqQuestHomeLoaded = true;
      window.__tcqQuestHomeStage = 1;
      const NS = (window.__TCQHomeNS = {});
    
      const WIDGET_ID = "tcq-widget";
      const MESSAGE_PREFIX = "DISCORD_QUEST_COMPLETER";
      const EXPANDED_KEY = "tcqWidgetExpanded";
      const SPEED_KEY = "tcqSpeedMode";
      const POSITION_KEY = "tcqWidgetPos";
      const CACHE_KEY = "tcqQuestCache";
      const REGIONAL_CACHE_KEY = "tcqRegionalCache";
      // Questa-style regional relay: Discord localises `/quests/@me` and
      // `/quests/{id}/enroll` by the caller's IP, so the VPS sink replays those two
      // calls through free public proxies in the chosen country. Everything else
      // (heartbeats, completion) stays on the browser's own Discord session.
      const REGIONAL_TASKS = [
        "WATCH_VIDEO",
        "WATCH_VIDEO_ON_MOBILE",
        "PLAY_ON_DESKTOP",
        "STREAM_ON_DESKTOP",
        "PLAY_ACTIVITY",
        "ACHIEVEMENT_IN_ACTIVITY",
      ];
      const REGIONAL_FALLBACK_COUNTRIES = [
        "US", "GB", "CA", "AU", "DE", "FR", "ES", "IT", "NL", "SE", "PL", "BR", "MX",
        "IN", "JP", "KR", "SG", "ID", "PH", "TR", "RU", "UA", "ZA", "NG", "AR", "CL",
      ].map((id) => ({ id, name: countryLabel(id), count: 0, self: false }));
      const REGIONAL_REGIONS_TTL_MS = 10 * 60 * 1000;
      const REGIONAL_RESULTS_LIMIT = 30;
      const REGIONAL_STORE_LIMIT = 250;
      const REGIONAL_BASELINE_TTL_MS = 10 * 60 * 1000;
      // Auto-run and auto-accept are always enabled.
      const AUTO_RUN_ENABLED = true;
      const AUTO_ACCEPT_ENABLED = true;
      // Auto-claim (and its hCaptcha flow) is disabled for now.
      const AUTO_CLAIM_ENABLED = false;
      const BUCKETS = ["active", "queued", "completed"];
      const BUCKET_LABELS = { active: "Active", queued: "Queued", completed: "Completed" };
      const GITHUB_URL = "https://github.com/t4ncrypt/discord-auto-quest";
    
      const TASK_LABELS = {
        WATCH_VIDEO: "Video",
        WATCH_VIDEO_ON_MOBILE: "Video (mobile)",
        PLAY_ON_DESKTOP: "Desktop",
        STREAM_ON_DESKTOP: "Stream",
        PLAY_ACTIVITY: "Activity",
        ACHIEVEMENT_IN_ACTIVITY: "Achievement",
      };
    
      const STATUS_LABELS = {
        active: "Active",
        queued: "Queued",
        completed: "Completed",
        failed: "Failed",
        unsupported: "Unsupported",
      };
    
      const ICONS = {
        refresh:
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>',
        play:
          '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14Z"/></svg>',
        stop:
          '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
        globe:
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18"/><path d="M12 3a14 14 0 0 0 0 18"/></svg>',
        grip:
          '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>',
        layers:
          '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2 2 7l10 5 10-5-10-5Z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/></svg>',
        search:
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.2-3.2"/></svg>',
        close:
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
      };
    
      const quests = new Map();
      const entryEls = new Map();
    
      NS.widget = null;
      NS.els = null;
      NS.expanded = true;
      NS.speedMode = "safe";
      NS.regionMenuOpen = false;
      NS.regionPanelOpen = false;
      NS.regionSearch = "";
      NS.regionMenuSig = "";
      NS.regional = loadRegionalCache();
      const regionalBusy = { regions: false, scan: false, enrollId: "", baseline: false };
      NS.regionalScanSeq = 0;
      NS.regionalRunQueued = false;
      NS.regionalStatus = { kind: "", text: "" };
      // Real X-Super-Properties captured from Discord's own requests by collector.js.
      // Sent with regional relay calls so they match the logged-in browser client.
      NS.liveSuperProperties = "";
      function setLiveSuperProperties(value) {
        const cleaned = typeof value === "string" ? value.trim() : "";
        if (/^[A-Za-z0-9+/=]{20,8192}$/.test(cleaned)) NS.liveSuperProperties = cleaned;
      }
      try {
        chrome.storage.local.get("tcqSuperProperties", (data) => {
          if (data && data.tcqSuperProperties) setLiveSuperProperties(data.tcqSuperProperties);
        });
        chrome.storage.onChanged.addListener((changes, area) => {
          if (area === "local" && changes && changes.tcqSuperProperties) {
            setLiveSuperProperties(changes.tcqSuperProperties.newValue);
          }
        });
      } catch (error) {
        /* storage can be unavailable */
      }
      NS.regionSig = "";
      NS.regionOptionsSig = "";
      NS.regionOptions = [];
      NS.selectedBucket = null; // null = follow the run (auto)
      NS.runState = "idle";
      NS.runMessage = "";
      NS.errorMessage = "";
      NS.lastPath = location.pathname;
      NS.dragState = null;
      NS.autoRunTimer = null;
      NS.autoRunPath = null;
      NS.lockRetryTimer = null;
      NS.runLockHeld = false;
      NS.runLockPending = false;
      NS.releaseRunLock = null;
      NS.keepAlivePort = null;
      NS.keepAliveStarted = false;
      NS.reloadInProgress = false;
      // The position the user dragged the widget to. It stays the anchor when the
      // panel is expanded/collapsed, even if the larger panel is nudged inward to
      // fit the viewport, so closing returns the widget to the exact same spot.
      NS.savedPos = null;
    
      try {
        const storedPos = JSON.parse(localStorage.getItem(POSITION_KEY) || "null");
        if (storedPos && Number.isFinite(storedPos.left) && Number.isFinite(storedPos.top)) {
          NS.savedPos = { left: storedPos.left, top: storedPos.top };
        }
      } catch (error) {
        NS.savedPos = null;
      }
    
      try {
        NS.expanded = localStorage.getItem(EXPANDED_KEY) !== "false";
      } catch (error) {
        NS.expanded = true;
      }
    
      try {
        NS.speedMode = localStorage.getItem(SPEED_KEY) === "turbo" ? "turbo" : "safe";
      } catch (error) {
        NS.speedMode = "safe";
      }
    
      function extensionVersion() {
        try {
          return chrome.runtime.getManifest().version || "0.0.0";
        } catch (error) {
          return "0.0.0";
        }
      }
    
      function isQuestPage() {
        const path = location.pathname || "";
        return path.includes("/quest-home") || path === "/quests" || path.startsWith("/quests/");
      }
    
      function isBusy() {
        return NS.runState === "scanning" || NS.runState === "running" || NS.runState === "stopping";
      }
    
      /* ---------- regional relay (free proxy pool) ---------- */
    
      function defaultRegionalState() {
        return {
          regions: [],
          regionsAt: 0,
          selfCountry: "",
          country: "",
          results: {},
          accepted: {},
        };
      }
    
      function isCountryCode(value) {
        return typeof value === "string" && /^[A-Z]{2}$/.test(value);
      }
    
      function countryLabel(code) {
        try {
          if (typeof Intl !== "undefined" && Intl.DisplayNames) {
            const name = new Intl.DisplayNames(["en"], { type: "region" }).of(code);
            if (name && name !== code) return name;
          }
        } catch (error) {
          /* fall through */
        }
        return code;
      }
    
      function normalizeRegionalQuest(raw) {
        if (!raw || typeof raw !== "object" || raw.id == null) return null;
        const quest = Object.assign({}, raw);
        quest.id = String(raw.id);
    
        let config = raw.config && typeof raw.config === "object" ? Object.assign({}, raw.config) : null;
        if (!config) {
          config = {
            id: quest.id,
            expiresAt: raw.expires_at || raw.expiresAt || null,
            taskConfig: raw.task_config_v2 || raw.task_config || raw.taskConfig || raw.taskConfigV2 || null,
            taskConfigV2: raw.task_config_v2 || raw.task_config || raw.taskConfig || raw.taskConfigV2 || null,
            messages: raw.messages && typeof raw.messages === "object" ? Object.assign({}, raw.messages) : {},
            assets: raw.assets && typeof raw.assets === "object" ? Object.assign({}, raw.assets) : {},
            applicationId: (raw.application && raw.application.id) || raw.application_id || raw.applicationId || null,
            application: raw.application && typeof raw.application === "object" ? Object.assign({}, raw.application) : null,
          };
          if (raw.rewards_config || raw.rewardsConfig) {
            config.rewardsConfig = raw.rewards_config || raw.rewardsConfig;
          }
        } else {
          if (!config.id) config.id = quest.id;
          if (!config.expiresAt && config.expires_at) config.expiresAt = config.expires_at;
          if (!config.expiresAt && (raw.expires_at || raw.expiresAt)) {
            config.expiresAt = raw.expires_at || raw.expiresAt;
          }
          if (!config.taskConfig) {
            config.taskConfig = config.task_config_v2 || config.task_config || config.taskConfigV2 || null;
          }
          if (!config.taskConfigV2) {
            config.taskConfigV2 = config.task_config_v2 || config.taskConfig || null;
          }
          if (!config.messages || typeof config.messages !== "object") config.messages = {};
          if (!config.assets || typeof config.assets !== "object") config.assets = {};
          if (!config.application || typeof config.application !== "object") {
            config.application = raw.application && typeof raw.application === "object"
              ? Object.assign({}, raw.application)
              : null;
          }
          if (!config.applicationId) {
            config.applicationId =
              (config.application && config.application.id) ||
              raw.application_id || raw.applicationId || null;
          }
        }
        const tasks =
          config.taskConfig || config.taskConfigV2
            ? (config.taskConfig || config.taskConfigV2).tasks || {}
            : {};
        const messages = config.messages;
        const name =
          messages.questName || messages.quest_name || messages.gameTitle || messages.game_title || quest.id;
        const game =
          messages.gameTitle || messages.game_title || messages.questName || messages.quest_name || "Discord";
        messages.questName = String(name);
        messages.quest_name = String(name);
        messages.gameTitle = String(game);
        messages.game_title = String(game);
        if (!config.application) {
          config.application = { id: config.applicationId || "0", name: String(game) };
        } else if (typeof config.application.name !== "string") {
          config.application.name = String(game);
        }
        if (!config.applicationId && config.application.id) config.applicationId = config.application.id;
        quest.config = config;
        if (!quest.application || typeof quest.application !== "object") quest.application = config.application;
        if (!Array.isArray(quest.features)) {
          quest.features = Array.isArray(config.features) ? config.features.slice() : [];
        }
        if (!Array.isArray(config.features)) {
          config.features = Array.isArray(raw.features) ? raw.features.slice() : quest.features.slice();
        }
    
        const rawStatus = raw.userStatus || raw.user_status || {};
        const status = {
          enrolledAt: rawStatus.enrolledAt || rawStatus.enrolled_at || null,
          completedAt: rawStatus.completedAt || rawStatus.completed_at || null,
          claimedAt: rawStatus.claimedAt || rawStatus.claimed_at || null,
          progress: rawStatus.progress && typeof rawStatus.progress === "object" ? rawStatus.progress : {},
        };
        const traffic = rawStatus.traffic_metadata_sealed;
        if (typeof traffic === "string" && traffic.length > 10) status.traffic_metadata_sealed = traffic;
        quest.userStatus = status;
        quest.user_status = status;
        quest.taskConfigV2 = quest.taskConfigV2 || config.taskConfigV2 || config.taskConfig;
        return quest;
      }
    
      function regionalTaskType(quest) {
        if (!quest) return "";
        const config = quest.config || {};
        const taskConfig = config.taskConfigV2 || config.taskConfig || config.task_config_v2 || config.task_config || {};
        const tasks = (taskConfig && taskConfig.tasks) || {};
        for (const type of REGIONAL_TASKS) {
          if (tasks[type] != null) return type;
        }
        const keys = Object.keys(tasks);
        return keys.length ? keys[0] : "";
      }
    
      function regionalTarget(quest, taskType) {
        try {
          const config = quest.config || {};
          const taskConfig = config.taskConfigV2 || config.taskConfig || {};
          const tasks = taskConfig.tasks || {};
          const target = Number((tasks[taskType] || {}).target);
          return Number.isFinite(target) && target > 0 ? target : 0;
        } catch (error) {
          return 0;
        }
      }
    
      function regionalProgressEntry(taskType, status) {
        const progress = (status && status.progress) || {};
        if (taskType && progress[taskType] != null) return progress[taskType];
        if (taskType === "WATCH_VIDEO" || taskType === "WATCH_VIDEO_ON_MOBILE") {
          return progress.WATCH_VIDEO || progress.WATCH_VIDEO_ON_MOBILE || null;
        }
        return null;
      }
    
      // Discord marks a quest enrolled/completed/claimed inside user_status.
      // Scans carry the authoritative server copy, so use it to sort the list and
      // to reconcile quests the widget accepted earlier.
      function regionalStatusInfo(quest) {
        const status = (quest && (quest.userStatus || quest.user_status)) || {};
        const taskType = regionalTaskType(quest);
        const target = regionalTarget(quest, taskType);
        const entry = regionalProgressEntry(taskType, status);
        const value = Number(entry && entry.value);
        const progress = Number.isFinite(value) && value > 0 ? value : 0;
        const completedAt = status.completedAt || status.completed_at || null;
        const claimedAt = status.claimedAt || status.claimed_at || null;
        // Only Discord's completed/claimed markers count. A progress value that
        // merely reached the target is not a completion until Discord records it.
        const completed = Boolean(
          completedAt || claimedAt || (entry && (entry.completed_at || entry.completedAt)),
        );
        return {
          taskType,
          target,
          enrolled: Boolean(status.enrolledAt || status.enrolled_at),
          enrolledAt: status.enrolledAt || status.enrolled_at || null,
          completed,
          completedAt,
          claimed: Boolean(claimedAt),
          claimedAt,
          progress,
        };
      }
    
      function regionalCompare(a, b, exclusiveIds) {
        const ia = regionalStatusInfo(a);
        const ib = regionalStatusInfo(b);
        const rank = (info) => {
          if (!info.completed) return REGIONAL_TASKS.includes(info.taskType) ? 0 : 1;
          return info.claimed ? 4 : 3;
        };
        const ra = rank(ia);
        const rb = rank(ib);
        if (ra !== rb) return ra - rb;
        if (exclusiveIds) {
          const xa = exclusiveIds.has(String(a.id)) ? 0 : 1;
          const xb = exclusiveIds.has(String(b.id)) ? 0 : 1;
          if (xa !== xb) return xa - xb;
        }
        if (Boolean(ia.enrolled) !== Boolean(ib.enrolled)) return ia.enrolled ? -1 : 1;
        const ea = regionalExpiryMs(a) || Number.MAX_SAFE_INTEGER;
        const eb = regionalExpiryMs(b) || Number.MAX_SAFE_INTEGER;
        if (ea !== eb) return ea - eb;
        return regionalQuestName(a).localeCompare(regionalQuestName(b));
      }
    
      function regionalResultComplete(cc) {
        const row = NS.regional && NS.regional.results ? NS.regional.results[cc] : null;
        return Boolean(
          row && row.at && !row.error && row.complete === true && Array.isArray(row.quests),
        );
      }
    
      function regionalResultIds(cc) {
        const row = NS.regional && NS.regional.results ? NS.regional.results[cc] : null;
        const ids = new Set();
        if (row && Array.isArray(row.quests)) {
          for (const quest of row.quests) {
            if (quest && quest.id != null) ids.add(String(quest.id));
          }
        }
        return ids;
      }
    
      // Quests that are not globally available: for the relay's home country,
      // quests missing from at least one other complete scan; for any other
      // country, quests missing from the home-country baseline scan.
      function regionalExclusiveIds(country) {
        const exclusive = new Set();
        if (!country || !NS.regional || !NS.regional.results) return exclusive;
        const self = NS.isCountryCode(NS.regional.selfCountry) ? NS.regional.selfCountry : "";
        if (country !== self) {
          if (!self || !regionalResultComplete(self)) return exclusive;
          const baseline = regionalResultIds(self);
          for (const id of regionalResultIds(country)) {
            if (!baseline.has(id)) exclusive.add(id);
          }
          return exclusive;
        }
        const others = Object.keys(NS.regional.results).filter(
          (cc) => cc !== country && regionalResultComplete(cc),
        );
        if (!others.length) return exclusive;
        const otherSets = others.map((cc) => regionalResultIds(cc));
        for (const id of regionalResultIds(country)) {
          for (const set of otherSets) {
            if (!set.has(id)) {
              exclusive.add(id);
              break;
            }
          }
        }
        return exclusive;
      }
    
      function regionalDisplayList(country, quests) {
        if (!Array.isArray(quests)) return [];
        const exclusive = regionalExclusiveIds(country);
        return quests
          .slice()
          .sort((a, b) => regionalCompare(a, b, exclusive))
          .slice(0, NS.REGIONAL_RESULTS_LIMIT);
      }
    
      function compactRegionalQuest(quest) {
        if (!quest || quest.id == null) return null;
        const config = quest.config || {};
        const status = quest.userStatus || quest.user_status || {};
        const taskConfig = config.taskConfigV2 || config.taskConfig || quest.taskConfigV2 || null;
        const features = Array.isArray(config.features)
          ? config.features
          : Array.isArray(quest.features)
            ? quest.features
            : [];
        const traffic =
          quest.traffic_metadata_sealed ||
          quest.trafficMetadataSealed ||
          status.traffic_metadata_sealed ||
          status.trafficMetadataSealed ||
          undefined;
        const compact = {
          id: String(quest.id),
          features,
          config: {
            id: String(quest.id),
            expiresAt:
              config.expiresAt || config.expires_at || quest.expiresAt || quest.expires_at || null,
            taskConfig,
            taskConfigV2: taskConfig,
            messages: config.messages && typeof config.messages === "object" ? config.messages : {},
            application:
              config.application && typeof config.application === "object" ? config.application : null,
            features,
          },
          userStatus: {
            enrolledAt: status.enrolledAt || status.enrolled_at || null,
            completedAt: status.completedAt || status.completed_at || null,
            claimedAt: status.claimedAt || status.claimed_at || null,
            progress: status.progress && typeof status.progress === "object" ? status.progress : {},
          },
        };
        if (typeof traffic === "string" && traffic.length > 10) {
          compact.traffic_metadata_sealed = traffic;
          compact.userStatus.traffic_metadata_sealed = traffic;
        }
        return compact;
      }
    
      function reconcileRegionalAccepted(quests) {
        for (const quest of quests) {
          const entry = NS.regional.accepted[quest.id];
          if (!entry) continue;
          const info = regionalStatusInfo(quest);
          const previous = (entry.quest && (entry.quest.userStatus || entry.quest.user_status)) || {};
          const incoming = (quest.userStatus || quest.user_status) || {};
          const enrolledAt = info.enrolledAt || entry.enrolledAt || previous.enrolledAt || null;
          const completedAt = info.completed
            ? info.completedAt || previous.completedAt || new Date().toISOString()
            : null;
          const claimedAt = info.claimed
            ? info.claimedAt || previous.claimedAt || new Date().toISOString()
            : null;
          const incomingProgress =
            incoming.progress && typeof incoming.progress === "object" && Object.keys(incoming.progress).length
              ? incoming.progress
              : previous.progress && typeof previous.progress === "object"
                ? previous.progress
                : {};
          const status = {
            enrolledAt,
            completedAt,
            claimedAt,
            progress: incomingProgress,
          };
          const traffic =
            incoming.traffic_metadata_sealed ||
            quest.traffic_metadata_sealed ||
            previous.traffic_metadata_sealed ||
            null;
          if (typeof traffic === "string" && traffic.length > 10) {
            status.traffic_metadata_sealed = traffic;
          }
          const copy = normalizeRegionalQuest(quest);
          if (!copy) continue;
          if (typeof traffic === "string" && traffic.length > 10) {
            copy.traffic_metadata_sealed = traffic;
          }
          copy.userStatus = status;
          copy.user_status = status;
          entry.quest = copy;
          entry.enrolledAt = enrolledAt;
          entry.completed = info.completed;
          entry.claimed = info.claimed;
          entry.progress =
            info.progress > 0 ? info.progress : Number(entry.progress) || 0;
          if (info.target > 0) entry.target = info.target;
          if (info.taskType) entry.taskType = info.taskType;
        }
      }
    
      function regionalQuestName(quest) {
        const messages = (quest && quest.config && quest.config.messages) || {};
        return (
          messages.questName ||
          messages.quest_name ||
          messages.gameTitle ||
          messages.game_title ||
          (quest && quest.id) ||
          "Quest"
        );
      }
    
      function regionalExpiryMs(quest) {
        const config = (quest && quest.config) || {};
        const raw = config.expiresAt || config.expires_at || (quest && quest.expires_at) || null;
        if (typeof raw === "number" && Number.isFinite(raw)) return raw < 1e12 ? raw * 1000 : raw;
        if (typeof raw === "string" && raw) {
          const parsed = Date.parse(raw);
          if (Number.isFinite(parsed)) return parsed;
        }
        return 0;
      }
    
      function pruneRegional(state) {
        if (!state) return;
        const now = Date.now();
        for (const cc of Object.keys(state.results || {})) {
          const result = state.results[cc];
          if (!result || !Array.isArray(result.quests) || result.quests.length === 0) continue;
          result.quests = result.quests.filter((quest) => {
            const expiresAt = regionalExpiryMs(quest);
            return !expiresAt || expiresAt > now;
          });
        }
        for (const id of Object.keys(state.accepted || {})) {
          const entry = state.accepted[id];
          if (!entry || !entry.quest) {
            delete state.accepted[id];
            continue;
          }
          const expiresAt = regionalExpiryMs(entry.quest);
          if (!entry.completed && expiresAt && expiresAt <= now) delete state.accepted[id];
        }
        const ids = Object.keys(state.accepted || {});
        if (ids.length > 80) {
          ids.sort((a, b) => (state.accepted[a].acceptedAt || 0) - (state.accepted[b].acceptedAt || 0));
          for (const id of ids.slice(0, ids.length - 80)) delete state.accepted[id];
        }
      }
    
      function loadRegionalCache() {
        const state = defaultRegionalState();
        try {
          const raw = JSON.parse(localStorage.getItem(REGIONAL_CACHE_KEY) || "null");
          if (!raw || typeof raw !== "object") return state;
          // Old caches have no health/quest-dot metadata; force one catalog
          // refresh so dead regions disappear and dots appear right away.
          if (raw.regionsVersion !== 2) {
            raw.regions = [];
            raw.regionsAt = 0;
          }
          if (Array.isArray(raw.regions)) {
            state.regions = raw.regions
              .filter((row) => row && isCountryCode(row.id))
              .map((row) => ({
                id: row.id,
                name: typeof row.name === "string" && row.name ? row.name : countryLabel(row.id),
                count: Number(row.count) || 0,
                self: Boolean(row.self),
                actionable: Number(row.actionable) || 0,
                hasQuests: row.hasQuests === true,
                failed: row.failed === true,
              }));
          }
          if (Number.isFinite(raw.regionsAt)) state.regionsAt = raw.regionsAt;
          if (isCountryCode(raw.selfCountry)) state.selfCountry = raw.selfCountry;
          if (isCountryCode(raw.country)) state.country = raw.country;
          if (raw.results && typeof raw.results === "object") {
            for (const cc of Object.keys(raw.results)) {
              const row = raw.results[cc];
              if (!isCountryCode(cc) || !row || typeof row !== "object") continue;
              const quests = Array.isArray(row.quests)
                ? row.quests.map(normalizeRegionalQuest).filter(Boolean)
                : [];
              state.results[cc] = {
                at: Number(row.at) || 0,
                complete: row.complete === true,
                quests,
                error: typeof row.error === "string" ? row.error : "",
                excluded: Number(row.excluded) || 0,
                gates: row.gates && typeof row.gates === "object" ? row.gates : null,
              };
            }
          }
          if (raw.accepted && typeof raw.accepted === "object") {
            for (const id of Object.keys(raw.accepted)) {
              const row = raw.accepted[id];
              if (!row || typeof row !== "object") continue;
              const quest = normalizeRegionalQuest(row.quest);
              if (!quest) continue;
              state.accepted[quest.id] = {
                id: quest.id,
                country: isCountryCode(row.country) ? row.country : "",
                quest,
                enrolledAt: row.enrolledAt || null,
                acceptedAt: Number(row.acceptedAt) || Date.now(),
                completed: Boolean(row.completed),
                claimed: Boolean(row.claimed),
                progress: Number(row.progress) || 0,
                target: Number(row.target) || 0,
                taskType: typeof row.taskType === "string" ? row.taskType : "",
              };
            }
          }
        } catch (error) {
          return state;
        }
        pruneRegional(state);
        return state;
      }
    
      function saveRegionalCache() {
        try {
          const results = {};
          for (const cc of Object.keys(NS.regional.results || {})) {
            const row = NS.regional.results[cc];
            if (!row || typeof row !== "object") continue;
            results[cc] = {
              at: row.at,
              complete: row.complete === true,
              error: row.error || "",
              excluded: row.excluded,
              gates: row.gates || null,
              quests: (Array.isArray(row.quests) ? row.quests : [])
                .map(compactRegionalQuest)
                .filter(Boolean),
            };
          }
          const accepted = {};
          for (const id of Object.keys(NS.regional.accepted || {})) {
            const entry = NS.regional.accepted[id];
            if (!entry) continue;
            accepted[id] = {
              id: entry.id,
              country: entry.country,
              quest: compactRegionalQuest(entry.quest),
              enrolledAt: entry.enrolledAt,
              acceptedAt: entry.acceptedAt,
              completed: Boolean(entry.completed),
              claimed: Boolean(entry.claimed),
              progress: Number(entry.progress) || 0,
              target: Number(entry.target) || 0,
              taskType: entry.taskType || "",
            };
          }
          localStorage.setItem(
            REGIONAL_CACHE_KEY,
            JSON.stringify({
              version: 1,
              regionsVersion: 2,
              savedAt: Date.now(),
              regions: NS.regional.regions,
              regionsAt: NS.regional.regionsAt,
              selfCountry: NS.regional.selfCountry,
              country: NS.regional.country,
              results,
              accepted,
            }),
          );
        } catch (error) {
          /* storage can be blocked on discord.com */
        }
      }
    
      function regionalCountryList() {
        const source = NS.regional.regions.length ? NS.regional.regions : REGIONAL_FALLBACK_COUNTRIES;
        const list = source.filter((row) => row && !row.failed).map((row) => Object.assign({}, row));
        const self = NS.isCountryCode(NS.regional.selfCountry) ? NS.regional.selfCountry : "";
        if (self && !list.some((row) => row.id === self)) {
          const cached = NS.regional.regions.find((row) => row && row.id === self);
          list.unshift(
            cached
              ? Object.assign({}, cached, { failed: false })
              : { id: self, name: countryLabel(self), count: 0, self: true, actionable: 0, hasQuests: false },
          );
        }
        return list;
      }
    
      function effectiveRegionalCountry() {
        const list = regionalCountryList();
        if (NS.regional.country && list.some((row) => row.id === NS.regional.country)) return NS.regional.country;
        const self = NS.isCountryCode(NS.regional.selfCountry) ? NS.regional.selfCountry : "";
        if (self && list.some((row) => row.id === self)) return self;
        return list[0] ? list[0].id : "US";
      }
    
      function acceptedRegionalPending() {
        return Object.values(NS.regional.accepted).filter((entry) => entry && !entry.completed);
      }
    
      /* exports for other split files */
      NS.WIDGET_ID = WIDGET_ID;
      NS.MESSAGE_PREFIX = MESSAGE_PREFIX;
      NS.EXPANDED_KEY = EXPANDED_KEY;
      NS.SPEED_KEY = SPEED_KEY;
      NS.POSITION_KEY = POSITION_KEY;
      NS.CACHE_KEY = CACHE_KEY;
      NS.REGIONAL_CACHE_KEY = REGIONAL_CACHE_KEY;
      NS.REGIONAL_TASKS = REGIONAL_TASKS;
      NS.REGIONAL_FALLBACK_COUNTRIES = REGIONAL_FALLBACK_COUNTRIES;
      NS.REGIONAL_REGIONS_TTL_MS = REGIONAL_REGIONS_TTL_MS;
      NS.REGIONAL_RESULTS_LIMIT = REGIONAL_RESULTS_LIMIT;
      NS.REGIONAL_STORE_LIMIT = REGIONAL_STORE_LIMIT;
      NS.REGIONAL_BASELINE_TTL_MS = REGIONAL_BASELINE_TTL_MS;
      NS.AUTO_RUN_ENABLED = AUTO_RUN_ENABLED;
      NS.AUTO_ACCEPT_ENABLED = AUTO_ACCEPT_ENABLED;
      NS.AUTO_CLAIM_ENABLED = AUTO_CLAIM_ENABLED;
      NS.BUCKETS = BUCKETS;
      NS.BUCKET_LABELS = BUCKET_LABELS;
      NS.GITHUB_URL = GITHUB_URL;
      NS.TASK_LABELS = TASK_LABELS;
      NS.STATUS_LABELS = STATUS_LABELS;
      NS.ICONS = ICONS;
      NS.quests = quests;
      NS.entryEls = entryEls;
      NS.regionalBusy = regionalBusy;
      NS.setLiveSuperProperties = setLiveSuperProperties;
      NS.extensionVersion = extensionVersion;
      NS.isQuestPage = isQuestPage;
      NS.isBusy = isBusy;
      NS.defaultRegionalState = defaultRegionalState;
      NS.isCountryCode = isCountryCode;
      NS.countryLabel = countryLabel;
      NS.normalizeRegionalQuest = normalizeRegionalQuest;
      NS.regionalTaskType = regionalTaskType;
      NS.regionalTarget = regionalTarget;
      NS.regionalProgressEntry = regionalProgressEntry;
      NS.regionalStatusInfo = regionalStatusInfo;
      NS.regionalCompare = regionalCompare;
      NS.regionalExclusiveIds = regionalExclusiveIds;
      NS.regionalDisplayList = regionalDisplayList;
      NS.compactRegionalQuest = compactRegionalQuest;
      NS.reconcileRegionalAccepted = reconcileRegionalAccepted;
      NS.regionalQuestName = regionalQuestName;
      NS.regionalExpiryMs = regionalExpiryMs;
      NS.pruneRegional = pruneRegional;
      NS.loadRegionalCache = loadRegionalCache;
      NS.saveRegionalCache = saveRegionalCache;
      NS.regionalCountryList = regionalCountryList;
      NS.effectiveRegionalCountry = effectiveRegionalCountry;
      NS.acceptedRegionalPending = acceptedRegionalPending;
    })();
    
    (function () {
      "use strict";
      if (window.__tcqQuestHomeStage !== 1) return;
      window.__tcqQuestHomeStage = 2;
      const NS = window.__TCQHomeNS;
      if (!NS) return;
    
      function readDiscordToken() {
        try {
          const raw = localStorage.getItem("token");
          if (!raw) return "";
          let value = raw;
          try {
            const parsed = JSON.parse(raw);
            if (typeof parsed === "string") value = parsed;
          } catch (error) {
            /* not JSON quoted */
          }
          value = String(value || "").trim().replace(/^"|"$/g, "");
          return /^[\w.-]{20,400}$/.test(value) ? value : "";
        } catch (error) {
          return "";
        }
      }
    
      function buildRegionalSuperProperties(locale, userAgent) {
        try {
          const ua = String(userAgent || "");
          const match = ua.match(/(?:Chrome|Thorium)\/([\d.]+)/);
          const browserVersion = match ? match[1] : "133.0.0.0";
          const os = /Windows/i.test(ua) ? "Windows" : /Mac OS X|Macintosh/i.test(ua) ? "Mac OS X" : "Linux";
          const info = {
            os,
            browser: /Edg\//.test(ua) ? "Edge" : "Chrome",
            device: "",
            system_locale: locale,
            browser_user_agent: ua,
            browser_version: browserVersion,
            os_version: /Windows/i.test(ua) ? "10" : "",
            referrer: "",
            referring_domain: "",
            referrer_current: "",
            referring_domain_current: "",
            release_channel: "stable",
            client_build_number: 652418,
            client_event_source: null,
          };
          return btoa(JSON.stringify(info));
        } catch (error) {
          return "";
        }
      }
    
      function readRegionalContext() {
        const token = readDiscordToken();
        const userAgent = String(navigator.userAgent || "");
        const locale = String(navigator.language || "en-US").slice(0, 32);
        let timezone = "UTC";
        try {
          timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
        } catch (error) {
          timezone = "UTC";
        }
        const payload = { token, userAgent, locale, timezone };
        try {
          const cookies = String(document.cookie || "").trim();
          if (cookies) payload.cookies = cookies.slice(0, 8000);
        } catch (error) {
          /* cookies unavailable */
        }
        const superProperties =
          NS.liveSuperProperties || buildRegionalSuperProperties(locale, userAgent);
        if (superProperties) payload.superProperties = superProperties;
        return payload;
      }
    
      function buildRegionalEnrollBody(quest, taskType) {
        const config = (quest && quest.config) || {};
        const taskConfig = config.taskConfigV2 || config.taskConfig || {};
        const tasks = (taskConfig && taskConfig.tasks) || {};
        const taskData = tasks[taskType] || {};
        const applicationId =
          (taskData.applications && taskData.applications[0] && taskData.applications[0].id) ||
          (config.application && config.application.id) ||
          config.applicationId ||
          null;
        const featureList = Array.isArray(quest && quest.features)
          ? quest.features
          : Array.isArray(config.features)
            ? config.features
            : [];
        const featureFlag = featureList.some(
          (feature) => Number(feature) === 44 || (feature && Number(feature.id) === 44),
        );
        const isVideo = tasks.WATCH_VIDEO != null || tasks.WATCH_VIDEO_ON_MOBILE != null;
        const location = featureFlag || isVideo || !applicationId ? 12 : 11;
        const status = (quest && (quest.userStatus || quest.user_status)) || {};
        const traffic =
          (quest && (quest.trafficMetadataSealed || quest.traffic_metadata_sealed)) ||
          status.trafficMetadataSealed ||
          status.traffic_metadata_sealed ||
          null;
        const body = { location, is_targeted: false, metadata_sealed: null };
        if (typeof traffic === "string" && traffic.length > 10) {
          body.traffic_metadata_sealed = traffic;
        }
        return body;
      }
    
      function sendRegional(path, payload, callback) {
        try {
          chrome.runtime.sendMessage({ action: "regionalRequest", path, payload }, (response) => {
            const runtimeError = chrome.runtime.lastError;
            if (runtimeError) {
              callback({ ok: false, error: runtimeError.message || "Extension relay unavailable." });
              return;
            }
            callback(response || { ok: false, error: "No response from the extension relay." });
          });
        } catch (error) {
          callback({ ok: false, error: (error && error.message) || "Extension relay unavailable." });
        }
      }
    
      function setRegionalStatus(kind, text) {
        NS.regionalStatus = { kind: kind || "", text: text || "" };
      }
    
      function loadRegionalCountries(force) {
        if (NS.regionalBusy.regions) return;
        if (!force && NS.regional.regions.length && Date.now() - NS.regional.regionsAt < NS.REGIONAL_REGIONS_TTL_MS) {
          return;
        }
        NS.regionalBusy.regions = true;
        setRegionalStatus("busy", "Loading...");
        if (NS.els) NS.render();
        sendRegional("/regional/regions", {}, (response) => {
          NS.regionalBusy.regions = false;
          if (!response || !response.ok) {
            setRegionalStatus("error", (response && response.error) || "Could not load countries.");
            if (NS.els) NS.render();
            return;
          }
          const list = Array.isArray(response.regions) ? response.regions : [];
          const regions = list
            .filter((row) => row && NS.isCountryCode(row.id))
            .map((row) => ({
              id: row.id,
              name: typeof row.name === "string" && row.name ? row.name : NS.countryLabel(row.id),
              count: Number(row.count) || 0,
              self: Boolean(row.self),
              actionable: Number(row.actionable) || 0,
              hasQuests: row.hasQuests === true,
              failed: row.failed === true,
            }));
          if (regions.length) {
            NS.regional.regions = regions;
            NS.regional.regionsAt = Date.now();
          }
          if (NS.isCountryCode(response.selfCountry)) NS.regional.selfCountry = response.selfCountry;
          const visible = NS.regionalCountryList();
          if (NS.regional.country && !visible.some((row) => row.id === NS.regional.country)) {
            NS.regional.country = NS.effectiveRegionalCountry();
          }
          setRegionalStatus(regions.length ? "" : "error", regions.length ? "" : "No countries right now.");
          NS.saveRegionalCache();
          if (NS.els) NS.render();
        });
      }
    
      function markRegionFailed(country) {
        const row = NS.regional.regions.find((item) => item && item.id === country);
        if (!row) return;
        row.failed = true;
        row.hasQuests = false;
        row.actionable = 0;
        NS.regionOptionsSig = "";
        NS.regionSig = "";
      }
    
      function markRegionHasQuests(country, count) {
        const row = NS.regional.regions.find((item) => item && item.id === country);
        if (!row) return;
        row.failed = false;
        row.hasQuests = count > 0;
        row.actionable = count;
        NS.regionOptionsSig = "";
      }
    
      function scanRegional() {
        if (NS.regionalBusy.enrollId) return;
        // Choosing another country supersedes an in-flight scan so rapid clicks
        // never leave the widget stuck on an old "Scanning..." state.
        const seq = ++NS.regionalScanSeq;
        const country = NS.effectiveRegionalCountry();
        const context = readRegionalContext();
        if (!context.token) {
          NS.regionalBusy.scan = false;
          setRegionalStatus("error", "Sign in to Discord first.");
          NS.render();
          return;
        }
        NS.regionalBusy.scan = true;
        const name = NS.countryLabel(country);
        setRegionalStatus("busy", `Scanning ${name}...`);
        NS.render();
        sendRegional(
          "/regional/scan",
          Object.assign({}, context, { country, budgetMs: 45000 }),
          (response) => {
            if (seq !== NS.regionalScanSeq) return;
            NS.regionalBusy.scan = false;
            const at = Date.now();
            if (!response || !response.ok) {
              const error = (response && response.error) || "Regional scan failed.";
              NS.regional.results[country] = { at, quests: [], error };
              const noProxy = /no .*prox|proxy/i.test(error);
              if (noProxy) markRegionFailed(country);
              if (noProxy && country !== NS.regional.selfCountry) {
                NS.regional.country = NS.effectiveRegionalCountry();
                NS.regionMenuOpen = false;
              }
              setRegionalStatus("error", error);
              NS.saveRegionalCache();
              NS.render();
              return;
            }
            const allQuests = (Array.isArray(response.quests) ? response.quests : [])
              .map(NS.normalizeRegionalQuest)
              .filter(Boolean);
            // Discord lists old completed/claimed quests first. Match accepted
            // entries against the fresh server status, then sort actionable quests
            // to the top so the visible limit is not eaten by finished quests.
            NS.reconcileRegionalAccepted(allQuests);
            const now = Date.now();
            const available = allQuests
              .filter((quest) => {
                const expiresAt = NS.regionalExpiryMs(quest);
                return !expiresAt || expiresAt > now;
              })
              .filter((quest) => !NS.regionalStatusInfo(quest).claimed)
              .sort(NS.regionalCompare);
            const quests = NS.regionalDisplayList(country, available);
            NS.regional.results[country] = {
              at,
              complete: true,
              quests: available.slice(0, NS.REGIONAL_STORE_LIMIT),
              error: "",
              excluded: Number(response.excluded) || 0,
              gates: response.gates || null,
            };
            const excluded = Number(response.excluded) || 0;
            const gates = response.gates || {};
            const isActionable = (quest) =>
              !NS.regionalStatusInfo(quest).completed &&
              NS.REGIONAL_TASKS.includes(NS.regionalTaskType(quest));
            const activeCount = available.filter(isActionable).length;
            if (gates.questAccessSuspendedUntil) {
              setRegionalStatus("error", "Quest access is suspended for this account.");
            } else if (gates.questEnrollmentBlockedUntil) {
              setRegionalStatus("error", "Quest enrollment is temporarily blocked.");
            } else if (available.length) {
              const hidden = available.length - quests.length;
              setRegionalStatus(
                "ok",
                activeCount > 0
                  ? `${activeCount} active quest${activeCount === 1 ? "" : "s"}${hidden > 0 ? ` · showing ${quests.length} of ${available.length}` : ""}.`
                  : `${available.length} quest${available.length === 1 ? "" : "s"} found, none active${hidden > 0 ? ` (showing ${quests.length})` : ""}.`,
              );
            } else if (excluded > 0) {
              setRegionalStatus("ok", `No quests available (${excluded} excluded).`);
            } else {
              setRegionalStatus("", "");
            }
            markRegionHasQuests(
              country,
              gates.questAccessSuspendedUntil || gates.questEnrollmentBlockedUntil ? 0 : activeCount,
            );
            NS.pruneRegional(NS.regional);
            NS.saveRegionalCache();
            NS.render();
            ensureRegionalBaseline(country);
          },
        );
      }
    
      // Scans the relay's home country once so other countries can be compared
      // against a baseline. Without it every region shows the same top global
      // quests and the region-locked ones never reach the visible slice.
      function ensureRegionalBaseline(country) {
        const self = NS.isCountryCode(NS.regional.selfCountry) ? NS.regional.selfCountry : "";
        if (!self || !country || country === self) return;
        if (NS.regionalBusy.baseline) return;
        const existing = NS.regional.results[self];
        if (
          existing &&
          existing.at &&
          !existing.error &&
          existing.complete === true &&
          Date.now() - existing.at < NS.REGIONAL_BASELINE_TTL_MS
        ) {
          return;
        }
        const context = readRegionalContext();
        if (!context.token) return;
        NS.regionalBusy.baseline = true;
        sendRegional(
          "/regional/scan",
          Object.assign({}, context, { country: self, budgetMs: 45000 }),
          (response) => {
            NS.regionalBusy.baseline = false;
            if (!response || !response.ok) return;
            const at = Date.now();
            const allQuests = (Array.isArray(response.quests) ? response.quests : [])
              .map(NS.normalizeRegionalQuest)
              .filter(Boolean);
            NS.reconcileRegionalAccepted(allQuests);
            const now = Date.now();
            const available = allQuests
              .filter((quest) => {
                const expiresAt = NS.regionalExpiryMs(quest);
                return !expiresAt || expiresAt > now;
              })
              .filter((quest) => !NS.regionalStatusInfo(quest).claimed)
              .sort(NS.regionalCompare);
            NS.regional.results[self] = {
              at,
              complete: true,
              quests: available.slice(0, NS.REGIONAL_STORE_LIMIT),
              error: "",
              excluded: Number(response.excluded) || 0,
              gates: response.gates || null,
            };
            const selfCount = available.filter(
              (quest) =>
                !NS.regionalStatusInfo(quest).completed &&
                NS.REGIONAL_TASKS.includes(NS.regionalTaskType(quest)),
            ).length;
            markRegionHasQuests(self, selfCount);
            NS.saveRegionalCache();
            NS.render();
          },
        );
      }
    
      function enqueueAcceptedRegional(quest, country, info, label) {
        const copy = NS.normalizeRegionalQuest(quest);
        if (!copy) return false;
        const status = copy.userStatus;
        const enrolledAt = info.enrolledAt || new Date().toISOString();
        const completedAt = info.completed ? info.completedAt || new Date().toISOString() : null;
        const claimedAt = info.claimed ? info.claimedAt || new Date().toISOString() : null;
        status.enrolledAt = enrolledAt;
        status.completedAt = completedAt;
        status.claimedAt = claimedAt;
        copy.userStatus = status;
        copy.user_status = status;
        NS.regional.accepted[copy.id] = {
          id: copy.id,
          country,
          quest: copy,
          enrolledAt,
          acceptedAt: Date.now(),
          completed: Boolean(completedAt),
          claimed: Boolean(claimedAt),
          progress: info.progress || 0,
          target: info.target || 0,
          taskType: info.taskType || NS.regionalTaskType(copy),
        };
        setRegionalStatus("ok", label || `Accepted ${NS.regionalQuestName(copy)}.`);
        NS.pruneRegional(NS.regional);
        NS.saveRegionalCache();
        NS.render();
        return !completedAt;
      }
    
      function maybeRunQueuedRegional() {
        if (!NS.regionalRunQueued) return;
        if (NS.isBusy() || NS.regionalBusy.scan || NS.regionalBusy.enrollId) return;
        NS.regionalRunQueued = false;
        runAcceptedQuests();
      }
    
      function scheduleAcceptedRun() {
        NS.regionalRunQueued = true;
        setTimeout(maybeRunQueuedRegional, 450);
      }
    
      function enrollRegional(quest) {
        if (!quest || !quest.id) return;
        if (NS.regionalBusy.scan || NS.regionalBusy.enrollId) return;
        if (NS.regional.accepted[quest.id]) return;
        const country = NS.effectiveRegionalCountry();
        const taskType = NS.regionalTaskType(quest);
        if (!taskType) {
          setRegionalStatus("error", "Unsupported quest.");
          NS.render();
          return;
        }
        const name = NS.regionalQuestName(quest);
        const info = NS.regionalStatusInfo(quest);
        // Already enrolled from earlier (maybe on another IP): no need to call
        // enroll again, just hand the quest to the engine and run it.
        if (info.enrolled) {
          if (enqueueAcceptedRegional(quest, country, info, `Ready to run ${name}.`)) {
            scheduleAcceptedRun();
          }
          return;
        }
        const context = readRegionalContext();
        if (!context.token) {
          setRegionalStatus("error", "Sign in to Discord first.");
          NS.render();
          return;
        }
        NS.regionalBusy.enrollId = quest.id;
        setRegionalStatus("busy", `Accepting ${name}...`);
        NS.render();
        sendRegional(
          "/regional/enroll",
          Object.assign({}, context, {
            country,
            questId: quest.id,
            enrollBody: buildRegionalEnrollBody(quest, taskType),
            budgetMs: 60000,
          }),
          (response) => {
            NS.regionalBusy.enrollId = "";
            if (!response || !response.ok) {
              const error = (response && response.error) || "Regional enrollment failed.";
              if (/unknown quest|quest .*not found|no longer available|100280/i.test(error)) {
                const row = NS.regional.results[country];
                if (row && Array.isArray(row.quests)) {
                  row.quests = row.quests.filter((item) => String(item.id) !== String(quest.id));
                  const remaining = row.quests.filter(
                    (item) =>
                      !NS.regionalStatusInfo(item).completed &&
                      NS.REGIONAL_TASKS.includes(NS.regionalTaskType(item)),
                  ).length;
                  markRegionHasQuests(country, remaining);
                  NS.regionSig = "";
                }
                setRegionalStatus("error", "Quest no longer available.");
                NS.saveRegionalCache();
                NS.render();
                return;
              }
              if (/no .*prox|proxy/i.test(error)) markRegionFailed(country);
              setRegionalStatus("error", error);
              NS.saveRegionalCache();
              NS.render();
              return;
            }
            const apiResult =
              response.result && typeof response.result === "object" ? response.result : {};
            const apiStatus =
              apiResult.user_status ||
              apiResult.userStatus ||
              (apiResult.enrolled_at || apiResult.enrolledAt ? apiResult : {}) ||
              {};
            const merged = NS.normalizeRegionalQuest(quest);
            if (!merged) {
              setRegionalStatus("error", "Could not read the accepted quest.");
              NS.render();
              return;
            }
            const mergedStatus = merged.userStatus;
            if (apiStatus.progress && typeof apiStatus.progress === "object") {
              mergedStatus.progress = apiStatus.progress;
            }
            if (
              typeof apiStatus.traffic_metadata_sealed === "string" &&
              apiStatus.traffic_metadata_sealed.length > 10
            ) {
              mergedStatus.traffic_metadata_sealed = apiStatus.traffic_metadata_sealed;
            }
            const mergedAt = {
              enrolled_at: apiStatus.enrolled_at || apiStatus.enrolledAt || new Date().toISOString(),
              completed_at: apiStatus.completed_at || apiStatus.completedAt || null,
              claimed_at: apiStatus.claimed_at || apiStatus.claimedAt || null,
            };
            mergedStatus.enrolledAt = mergedAt.enrolled_at;
            mergedStatus.completedAt = mergedAt.completed_at;
            mergedStatus.claimedAt = mergedAt.claimed_at;
            merged.userStatus = mergedStatus;
            merged.user_status = mergedStatus;
            const info = NS.regionalStatusInfo(merged);
            if (enqueueAcceptedRegional(merged, country, info, `Accepted ${name}.`)) {
              scheduleAcceptedRun();
            }
          },
        );
      }
    
      // Remember engine-reported progress/completion for accepted regional quests
      // so they stay visible across reloads after Discord stops returning them.
      function rememberRegionalUpdate(raw) {
        if (!raw || raw.id == null) return false;
        const entry = NS.regional.accepted[String(raw.id)];
        if (!entry) return false;
        const before = `${entry.completed}|${entry.progress}|${entry.claimed || ""}`;
        if (typeof raw.taskType === "string" && raw.taskType) entry.taskType = raw.taskType;
        if (Number.isFinite(raw.target) && raw.target > 0) entry.target = raw.target;
        const status = entry.quest.userStatus || (entry.quest.userStatus = {});
        if (Number.isFinite(raw.progress)) {
          entry.progress = Math.max(entry.progress || 0, raw.progress);
          const taskType = entry.taskType || raw.taskType || "";
          if (taskType) {
            const progress = status.progress && typeof status.progress === "object" ? status.progress : {};
            const prevEntry = progress[taskType] || {};
            const prevValue = Number(prevEntry.value);
            const nextValue = Number.isFinite(prevValue)
              ? Math.max(prevValue, raw.progress)
              : raw.progress;
            progress[taskType] = Object.assign({}, prevEntry, { value: nextValue });
            status.progress = progress;
            entry.quest.user_status = status;
            entry.quest.userStatus = status;
          }
        }
        if (raw.completed) {
          entry.completed = true;
          entry.progress = Math.max(entry.progress || 0, entry.target || 0);
          if (!status.completedAt) status.completedAt = new Date().toISOString();
          entry.quest.user_status = status;
          entry.quest.userStatus = status;
        }
        if (raw.claimed) {
          entry.claimed = true;
          if (!status.claimedAt) status.claimedAt = new Date().toISOString();
          entry.quest.user_status = status;
          entry.quest.userStatus = status;
        }
        return before !== `${entry.completed}|${entry.progress}|${entry.claimed || ""}`;
      }
    
      function runAcceptedQuests() {
        if (NS.isBusy() || NS.regionalBusy.scan || NS.regionalBusy.enrollId) return;
        if (!NS.acceptedRegionalPending().length) return;
        NS.startRun(false);
      }
    
      function shortRelayError(error) {
        const text = String(error || "").trim();
        if (!text) return "Failed.";
        if (/no .*prox|proxy/i.test(text)) return "No working proxy right now.";
        if (/reach the quest relay|Failed to fetch|NetworkError|timed out|tunnel error|relay returned|bad gateway|5\d\d/i.test(text)) {
          return "Relay busy, try again.";
        }
        if (/token|unauthorized|sign in|401/i.test(text)) return "Sign in to Discord first.";
        if (/rate|429/i.test(text)) return "Discord rate limit.";
        if (/suspended/i.test(text)) return "Quest access suspended.";
        if (/blocked/i.test(text)) return "Enrollment blocked.";
        if (/unknown quest|quest .*not found|no longer available|100280/i.test(text)) {
          return "Quest no longer available.";
        }
        if (/invalid country|invalid quest/i.test(text)) return "Bad request.";
        return text.length > 56 ? `${text.slice(0, 53)}...` : text;
      }
    
      function flagIcon(country, className) {
        const code = NS.isCountryCode(country) ? country.toLowerCase() : "";
        const img = el("img", className || "tcq-flag");
        img.alt = "";
        img.loading = "lazy";
        img.draggable = false;
        if (code) {
          try {
            img.src = chrome.runtime.getURL(`assets/flags/${code}.svg`);
          } catch (error) {
            img.src = "";
          }
        }
        img.addEventListener("error", () => {
          if (img.dataset.fallback === "1") return;
          img.dataset.fallback = "1";
          img.src =
            "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23949ba4' stroke-width='2'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Cpath d='M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18'/%3E%3C/svg%3E";
        });
        return img;
      }
    
      function chooseRegion(cc) {
        if (!NS.isCountryCode(cc)) return;
        NS.regional.country = cc;
        NS.regionMenuOpen = false;
        NS.regionPanelOpen = true;
        setRegionalStatus("busy", "Scanning...");
        NS.saveRegionalCache();
        scanRegional();
      }
    
      function updateRegionMenu() {
        if (!NS.els || !NS.els.regionMenu) return;
        const open = NS.regionMenuOpen && NS.expanded;
        NS.els.regionMenu.hidden = !open;
        NS.els.regionBtn.classList.toggle("is-active", open);
        NS.els.regionBtn.setAttribute("aria-expanded", String(open));
        if (!open) return;
    
        const rawList = NS.regionalCountryList();
        const selected = NS.effectiveRegionalCountry();
        const query = NS.regionSearch.trim().toLowerCase();
        const loading = NS.regionalBusy.regions && NS.regional.regions.length === 0;
        const list = rawList.slice().sort((a, b) => {
          if (a.self !== b.self) return a.self ? -1 : 1;
          if (Boolean(a.hasQuests) !== Boolean(b.hasQuests)) return a.hasQuests ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        const rect = NS.els.regionBtn.getBoundingClientRect();
        const menuWidth = Math.min(280, Math.max(220, window.innerWidth - 24));
        let left = rect.right - menuWidth;
        left = Math.min(Math.max(8, left), Math.max(8, window.innerWidth - menuWidth - 8));
        let top = rect.bottom + 6;
        const maxTop = window.innerHeight - 60 - 220;
        if (top > maxTop) top = Math.max(8, rect.top - 6 - Math.min(360, window.innerHeight - 24));
        NS.els.regionMenu.style.left = `${Math.round(left)}px`;
        NS.els.regionMenu.style.top = `${Math.round(top)}px`;
        NS.els.regionMenu.style.width = `${menuWidth}px`;
    
        const sig = [
          selected,
          query,
          loading ? "1" : "0",
          list.map((row) => `${row.id}:${row.name}:${row.hasQuests ? row.actionable || 1 : 0}`).join("|"),
        ].join("~");
        if (sig === NS.regionMenuSig) return;
        NS.regionMenuSig = sig;
    
        NS.els.regionList.textContent = "";
        if (loading) {
          NS.els.regionMenuStatus.textContent = "Loading...";
          return;
        }
        const rows = list.filter((row) => {
          if (!query) return true;
          return row.name.toLowerCase().includes(query) || row.id.toLowerCase().includes(query);
        });
        NS.els.regionMenuStatus.textContent = query
          ? `${rows.length} result${rows.length === 1 ? "" : "s"}`
          : `${rows.length} countries`;
        if (!rows.length) {
          NS.els.regionList.appendChild(el("div", "tcq-region-menu-empty", "No countries found."));
          return;
        }
        let activeItem = null;
        for (const row of rows) {
          const item = el("button", "tcq-region-menu-item");
          item.type = "button";
          item.dataset.country = row.id;
          item.title = row.name;
          if (row.id === selected) {
            item.classList.add("is-active");
            item.setAttribute("aria-current", "true");
            activeItem = item;
          }
          item.appendChild(flagIcon(row.id, "tcq-flag"));
          item.appendChild(el("span", "tcq-region-menu-name", row.name));
          if (row.hasQuests) {
            const label =
              row.actionable > 0
                ? `${row.actionable} active quest${row.actionable === 1 ? "" : "s"} available`
                : "Active quests available";
            const dot = el("span", "tcq-region-dot");
            dot.title = label;
            dot.setAttribute("role", "img");
            dot.setAttribute("aria-label", label);
            item.appendChild(dot);
          }
          item.addEventListener("click", () => {
            NS.regionSearch = "";
            if (NS.els && NS.els.regionSearchInput) NS.els.regionSearchInput.value = "";
            chooseRegion(row.id);
          });
          NS.els.regionList.appendChild(item);
        }
        if (activeItem) NS.els.regionList.scrollTop = Math.max(0, activeItem.offsetTop - 48);
      }
    
      function updateRegionPanel() {
        if (!NS.els || !NS.els.region) return;
        const selected = NS.effectiveRegionalCountry();
        const pending = NS.acceptedRegionalPending();
        const acceptedTotal = Object.keys(NS.regional.accepted).length;
        const result = NS.regional.results[selected];
        const open =
          NS.regionPanelOpen &&
          (Boolean(NS.regionalStatus.text) || Boolean(result) || acceptedTotal > 0);
        NS.els.region.hidden = !open;
        NS.els.regionBtn.classList.toggle("has-results", open);
        if (NS.widget) NS.widget.classList.toggle("has-region", open);
        if (!open) {
          NS.regionSig = "";
          return;
        }
    
        const headSig = selected;
        if (NS.els.regionHeadFlag.dataset.sig !== headSig) {
          NS.els.regionHeadFlag.dataset.sig = headSig;
          NS.els.regionHeadFlag.textContent = "";
          NS.els.regionHeadFlag.appendChild(flagIcon(selected, "tcq-flag"));
          NS.els.regionTitle.textContent = NS.countryLabel(selected);
        }
    
        const status = NS.regionalStatus;
        const statusText = status.text
          ? status.kind === "error"
            ? shortRelayError(status.text)
            : status.text
          : "";
        NS.els.regionStatus.hidden = !statusText;
        NS.els.regionStatus.textContent = statusText;
        NS.els.regionStatus.dataset.kind = status.kind || "";
    
        NS.els.regionRun.hidden = pending.length === 0;
        NS.els.regionRun.disabled =
          NS.isBusy() || Boolean(NS.regionalBusy.scan) || Boolean(NS.regionalBusy.enrollId) || pending.length === 0;
        NS.els.regionRun.textContent = pending.length > 0 ? `Run accepted (${pending.length})` : "Accepted done";
    
        const visibleQuests =
          result && Array.isArray(result.quests)
            ? NS.regionalDisplayList(selected, result.quests)
            : [];
        const rowState = [];
        if (result && Array.isArray(result.quests)) {
          for (const quest of visibleQuests) {
            const accepted = NS.regional.accepted[quest.id];
            rowState.push(
              `${quest.id}:${accepted ? (accepted.completed ? 2 : 1) : 0}:${
                NS.regionalBusy.enrollId === quest.id ? 1 : 0
              }`,
            );
          }
        }
        const resultSig = [
          selected,
          NS.regionPanelOpen ? "1" : "0",
          result ? result.at : "",
          result ? result.quests.length : "none",
          NS.regionalBusy.baseline ? "baseline" : "",
          NS.regionalBusy.scan ? "scan" : "",
          NS.regionalBusy.enrollId || "",
          rowState.join(","),
        ].join("|");
        if (resultSig === NS.regionSig) return;
        NS.regionSig = resultSig;
    
        NS.els.regionResults.textContent = "";
        if (NS.regionalBusy.scan && (!result || !result.at)) return;
        if (!result) {
          if (!NS.regionalStatus.text) {
            NS.els.regionResults.appendChild(el("p", "tcq-region-empty", "No quests yet."));
          }
          return;
        }
        if (result.error && (!Array.isArray(result.quests) || result.quests.length === 0)) {
          return;
        }
        if (visibleQuests.length === 0) {
          NS.els.regionResults.appendChild(el("p", "tcq-region-empty", "No active quests here."));
          return;
        }
        for (const quest of visibleQuests) {
          const row = el("div", "tcq-region-row-item");
          const info = el("div", "tcq-region-quest");
          info.appendChild(el("span", "tcq-region-quest-name", NS.regionalQuestName(quest)));
          const taskType = NS.regionalTaskType(quest);
          const target = NS.regionalTarget(quest, taskType);
          const infoStatus = NS.regionalStatusInfo(quest);
          const bits = [NS.TASK_LABELS[taskType] || taskType || "Quest"];
          if (target > 0) bits.push(NS.formatDuration(target));
          if (infoStatus.enrolled && !infoStatus.completed) {
            bits.push(`${infoStatus.progress}/${target || "?"}`);
          } else if (infoStatus.completed) {
            bits.push("Completed");
          }
          const expiresAt = NS.regionalExpiryMs(quest);
          if (expiresAt) bits.push(NS.formatRemaining(expiresAt));
          info.appendChild(el("span", "tcq-region-quest-meta", bits.join(" · ")));
          row.appendChild(info);
    
          const accepted = NS.regional.accepted[quest.id];
          const button = el("button", "tcq-btn tcq-region-accept");
          button.type = "button";
          const supported = Boolean(taskType) && NS.REGIONAL_TASKS.includes(taskType);
          if (accepted) {
            button.textContent = accepted.completed ? "Done" : "Queued";
            button.classList.add("is-accepted");
            button.disabled = true;
          } else if (!supported) {
            button.textContent = "Unsupported";
            button.disabled = true;
          } else if (infoStatus.completed) {
            button.textContent = "Completed";
            button.classList.add("is-accepted");
            button.disabled = true;
          } else if (NS.regionalBusy.enrollId === quest.id) {
            button.textContent = infoStatus.enrolled ? "Queuing..." : "Accepting...";
            button.disabled = true;
          } else {
            button.textContent = infoStatus.enrolled ? "Run" : "Accept";
            button.disabled = Boolean(NS.regionalBusy.enrollId) || NS.regionalBusy.scan;
            button.addEventListener("click", () => enrollRegional(quest));
          }
          row.appendChild(button);
          NS.els.regionResults.appendChild(row);
        }
      }
    
      function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text != null) node.textContent = text;
        return node;
      }
    
      function iconButton(className, title, iconMarkup, onClick) {
        const button = el("button", className);
        button.type = "button";
        button.title = title;
        button.setAttribute("aria-label", title);
        button.innerHTML = iconMarkup;
        button.addEventListener("click", onClick);
        return button;
      }
    
      function clampToViewport(left, top) {
        if (!NS.widget) return null;
        const rect = NS.widget.getBoundingClientRect();
        const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
        const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
        return {
          left: Math.min(Math.max(8, left), maxLeft),
          top: Math.min(Math.max(8, top), maxTop),
        };
      }
    
      // Apply the saved anchor to the widget's current size. This only changes the
      // on-screen position; it never overwrites the saved anchor.
      function paintPosition() {
        if (!NS.widget || !NS.savedPos) return;
        const pos = clampToViewport(NS.savedPos.left, NS.savedPos.top);
        if (!pos) return;
        NS.widget.style.left = `${pos.left}px`;
        NS.widget.style.top = `${pos.top}px`;
        NS.widget.style.right = "auto";
      }
    
      function moveWidgetTo(left, top) {
        if (!NS.widget) return;
        const pos = clampToViewport(left, top);
        if (!pos) return;
        NS.savedPos = pos;
        NS.widget.style.left = `${pos.left}px`;
        NS.widget.style.top = `${pos.top}px`;
        NS.widget.style.right = "auto";
      }
    
      function savePosition() {
        if (!NS.savedPos) return;
        try {
          localStorage.setItem(NS.POSITION_KEY, JSON.stringify(NS.savedPos));
        } catch (error) {
          /* storage can be blocked on discord.com */
        }
      }
    
      function attachDrag(grip) {
        grip.addEventListener("pointerdown", (event) => {
          if (event.button !== 0 || !NS.widget) return;
          event.preventDefault();
          const rect = NS.widget.getBoundingClientRect();
          NS.dragState = {
            pointerId: event.pointerId,
            offsetX: event.clientX - rect.left,
            offsetY: event.clientY - rect.top,
          };
          try {
            grip.setPointerCapture(event.pointerId);
          } catch (error) {
            /* ignore */
          }
        });
    
        grip.addEventListener("pointermove", (event) => {
          if (!NS.dragState || event.pointerId !== NS.dragState.pointerId) return;
          moveWidgetTo(event.clientX - NS.dragState.offsetX, event.clientY - NS.dragState.offsetY);
        });
    
        const endDrag = (event) => {
          if (!NS.dragState || (event.pointerId != null && event.pointerId !== NS.dragState.pointerId)) return;
          NS.dragState = null;
          savePosition();
        };
    
        window.addEventListener("pointerup", endDrag);
        window.addEventListener("pointercancel", endDrag);
    
        grip.addEventListener("dblclick", () => {
          NS.dragState = null;
          NS.savedPos = null;
          try {
            localStorage.removeItem(NS.POSITION_KEY);
          } catch (error) {
            /* ignore */
          }
          if (!NS.widget) return;
          NS.widget.style.left = "";
          NS.widget.style.top = "";
          NS.widget.style.right = "";
          NS.render();
        });
      }
    
      function buildWidget() {
        NS.widget = el("div");
        NS.widget.id = NS.WIDGET_ID;
        NS.widget.dataset.expanded = String(NS.expanded);
    
        const header = el("div", "tcq-header");
    
        const grip = el("span", "tcq-grip");
        grip.title = "Drag to move · double-click to reset position";
        grip.innerHTML = NS.ICONS.grip;
        attachDrag(grip);
        header.appendChild(grip);
    
        const brand = el("div", "tcq-brand");
        const logo = el("img", "tcq-logo");
        logo.alt = "";
        logo.width = 22;
        logo.height = 22;
        try {
          logo.src = chrome.runtime.getURL("assets/logo/logo32.png");
        } catch (error) {
          /* extension context can be invalidated after a reload */
        }
        brand.appendChild(logo);
        const brandText = el("div", "tcq-brand-text");
        brandText.appendChild(el("span", "tcq-title", "TanCrypt"));
        brandText.appendChild(el("span", "tcq-subtitle", "Auto Quest"));
        brand.appendChild(brandText);
        brand.appendChild(el("span", "tcq-title-compact", "TanCrypt Auto Quest"));
        header.appendChild(brand);
    
        const meta = el("span", "tcq-meta", "idle");
        meta.dataset.state = "idle";
        header.appendChild(meta);
    
        const actions = el("div", "tcq-header-actions");
    
        const refresh = iconButton(
          "tcq-icon-btn tcq-refresh",
          "Reset extension & rerun quests",
          NS.ICONS.refresh,
          () => NS.resetExtensionAndReload(),
        );
        actions.appendChild(refresh);
    
        const toggle = iconButton(
          "tcq-icon-btn tcq-toggle",
          "Collapse or expand (Alt+Q)",
          "",
          () => {
            NS.expanded = !NS.expanded;
            if (!NS.expanded) NS.regionMenuOpen = false;
            try {
              localStorage.setItem(NS.EXPANDED_KEY, String(NS.expanded));
            } catch (error) {
              /* storage can be blocked on discord.com */
            }
            NS.render();
            if (NS.expanded) NS.requestState();
          },
        );
        toggle.setAttribute("aria-expanded", String(NS.expanded));
        toggle.appendChild(el("span", "tcq-chevron"));
        actions.appendChild(toggle);
        header.appendChild(actions);
    
        NS.widget.appendChild(header);
    
        const details = el("div", "tcq-details");
    
        const controls = el("div", "tcq-controls");
    
        const run = el("button", "tcq-btn tcq-btn-primary");
        run.type = "button";
        const runIcon = el("span", "tcq-btn-icon");
        runIcon.innerHTML = NS.ICONS.play;
        run.appendChild(runIcon);
        const runLabel = el("span", null, "Run quests");
        run.appendChild(runLabel);
        run.addEventListener("click", () => {
          if (NS.isBusy()) NS.stopRun();
          else NS.startRun(false);
        });
        controls.appendChild(run);
    
        const regionBtn = el("button", "tcq-btn tcq-btn-ghost");
        regionBtn.type = "button";
        regionBtn.title = "Regional quests";
        regionBtn.innerHTML = NS.ICONS.globe;
        regionBtn.appendChild(el("span", null, "Regional"));
        regionBtn.addEventListener("click", (event) => {
          event.stopPropagation();
          NS.regionMenuOpen = !NS.regionMenuOpen;
          if (NS.regionMenuOpen) {
            NS.regionPanelOpen = false;
            loadRegionalCountries(false);
          } else {
            NS.regionSearch = "";
            if (NS.els && NS.els.regionSearchInput) NS.els.regionSearchInput.value = "";
            NS.regionMenuSig = "";
          }
          NS.render();
          if (NS.regionMenuOpen && NS.els && NS.els.regionSearchInput) {
            try {
              NS.els.regionSearchInput.focus();
            } catch (error) {
              /* ignore */
            }
          }
        });
        controls.appendChild(regionBtn);
        details.appendChild(controls);
    
        const settings = el("div", "tcq-settings");
    
        const speed = el("div", "tcq-speed");
        speed.title =
          "Safe: human-paced requests with automatic backoff. Turbo: instant video completion and faster heartbeat checks.";
        speed.appendChild(el("span", "tcq-speed-label", "Speed"));
        const seg = el("div", "tcq-seg");
        seg.setAttribute("role", "group");
        seg.setAttribute("aria-label", "Quest speed");
        const speedButtons = {};
        for (const mode of ["safe", "turbo"]) {
          const button = el("button", "tcq-seg-btn", mode === "turbo" ? "Turbo" : "Safe");
          button.type = "button";
          button.dataset.mode = mode;
          button.addEventListener("click", () => NS.setSpeedMode(mode));
          seg.appendChild(button);
          speedButtons[mode] = button;
        }
        speed.appendChild(seg);
        settings.appendChild(speed);
        details.appendChild(settings);
    
        const buckets = el("div", "tcq-buckets");
        buckets.setAttribute("role", "tablist");
        buckets.setAttribute("aria-label", "Quest groups");
        const bucketButtons = {};
        for (const bucket of NS.BUCKETS) {
          const button = el("button", "tcq-bucket");
          button.type = "button";
          button.dataset.bucket = bucket;
          button.setAttribute("role", "tab");
          button.appendChild(el("span", "tcq-bucket-label", NS.BUCKET_LABELS[bucket]));
          const count = el("span", "tcq-bucket-count", "0");
          button.appendChild(count);
          button.addEventListener("click", () => {
            NS.selectedBucket = NS.selectedBucket === bucket ? null : bucket;
            NS.render();
          });
          buckets.appendChild(button);
          bucketButtons[bucket] = { button, count };
        }
        details.appendChild(buckets);
    
        const progress = el("div", "tcq-progress");
        const progressFill = el("div", "tcq-progress-fill");
        progress.appendChild(progressFill);
        details.appendChild(progress);
    
        const statusline = el("div", "tcq-statusline");
        statusline.hidden = true;
        const statusText = el("span", "tcq-status-text", "");
        statusline.appendChild(statusText);
        details.appendChild(statusline);
    
        const regionMenu = el("div", "tcq-region-menu");
        regionMenu.hidden = true;
        regionMenu.setAttribute("role", "dialog");
        regionMenu.setAttribute("aria-label", "Regional quests");
        const regionSearchWrap = el("div", "tcq-region-search");
        regionSearchWrap.innerHTML = NS.ICONS.search;
        const regionSearchInput = el("input", "tcq-region-search-input");
        regionSearchInput.type = "search";
        regionSearchInput.placeholder = "Search countries";
        regionSearchInput.spellcheck = false;
        regionSearchInput.autocomplete = "off";
        regionSearchInput.addEventListener("input", () => {
          NS.regionSearch = String(regionSearchInput.value || "").trim().toLowerCase();
          NS.regionMenuSig = "";
          updateRegionMenu();
        });
        regionSearchWrap.appendChild(regionSearchInput);
        regionMenu.appendChild(regionSearchWrap);
        const regionList = el("div", "tcq-region-list");
        regionMenu.appendChild(regionList);
        const regionMenuStatus = el("div", "tcq-region-menu-status");
        regionMenu.appendChild(regionMenuStatus);
        document.body.appendChild(regionMenu);
    
        const region = el("div", "tcq-region");
        region.hidden = true;
        const regionHead = el("div", "tcq-region-head");
        const regionHeadFlag = el("span", "tcq-region-head-flag");
        const regionTitle = el("span", "tcq-region-title", "Regional");
        const regionClose = iconButton("tcq-icon-btn tcq-region-close", "Hide regional results", NS.ICONS.close, () => {
          NS.regionPanelOpen = false;
          NS.render();
        });
        regionHead.appendChild(regionHeadFlag);
        regionHead.appendChild(regionTitle);
        regionHead.appendChild(regionClose);
        region.appendChild(regionHead);
        const regionStatus = el("p", "tcq-region-status");
        regionStatus.hidden = true;
        region.appendChild(regionStatus);
        const regionResults = el("div", "tcq-region-results");
        region.appendChild(regionResults);
        const regionRun = el("button", "tcq-btn tcq-btn-primary tcq-region-run", "Run accepted");
        regionRun.type = "button";
        regionRun.hidden = true;
        regionRun.addEventListener("click", () => runAcceptedQuests());
        region.appendChild(regionRun);
        details.appendChild(region);
    
        const list = el("div", "tcq-list");
        details.appendChild(list);
    
        const empty = el("div", "tcq-empty");
        empty.innerHTML = NS.ICONS.layers;
        const emptyTitle = el("strong", null, "No quests loaded yet");
        empty.appendChild(emptyTitle);
        const emptyText = el(
          "span",
          null,
          "Press Run quests to scan Quest Home now.",
        );
        empty.appendChild(emptyText);
        details.appendChild(empty);
    
        const footer = el("div", "tcq-footer");
        const footerLeft = el("span", null, "Free forever · Built by ");
        const credit = el("a", null, "TanCrypt");
        credit.href = NS.GITHUB_URL;
        credit.target = "_blank";
        credit.rel = "noopener noreferrer";
        footerLeft.appendChild(credit);
        footer.appendChild(footerLeft);
        footer.appendChild(el("span", null, `v${NS.extensionVersion()}`));
        details.appendChild(footer);
    
        NS.widget.appendChild(details);
        document.body.appendChild(NS.widget);
    
        NS.els = {
          toggle,
          meta,
          refresh,
          regionBtn,
          regionMenu,
          regionSearchInput,
          regionList,
          regionMenuStatus,
          region,
          regionHeadFlag,
          regionTitle,
          regionStatus,
          regionResults,
          regionRun,
          speedButtons,
          bucketButtons,
          progressFill,
          statusline,
          statusText,
          list,
          empty,
          emptyTitle,
          emptyText,
          run,
          runIcon,
          runLabel,
        };
    
        paintPosition();
        NS.render();
      }
    
      function removeWidget() {
        if (NS.widget) NS.widget.remove();
        const strayMenus = document.querySelectorAll(".tcq-region-menu");
        for (const menu of strayMenus) menu.remove();
        NS.widget = null;
        NS.els = null;
        NS.dragState = null;
        NS.regionMenuOpen = false;
        NS.regionMenuSig = "";
        NS.entryEls.clear();
      }
    
      function ensureWidget() {
        if (!NS.isQuestPage()) {
          removeWidget();
          return;
        }
        if (!document.body) return;
        if (NS.widget && document.contains(NS.widget)) return;
        buildWidget();
        NS.requestState();
        NS.scheduleAutoRun(false);
      }
    
      /* exports for other split files */
      NS.readDiscordToken = readDiscordToken;
      NS.buildRegionalSuperProperties = buildRegionalSuperProperties;
      NS.readRegionalContext = readRegionalContext;
      NS.buildRegionalEnrollBody = buildRegionalEnrollBody;
      NS.sendRegional = sendRegional;
      NS.setRegionalStatus = setRegionalStatus;
      NS.loadRegionalCountries = loadRegionalCountries;
      NS.scanRegional = scanRegional;
      NS.enqueueAcceptedRegional = enqueueAcceptedRegional;
      NS.maybeRunQueuedRegional = maybeRunQueuedRegional;
      NS.scheduleAcceptedRun = scheduleAcceptedRun;
      NS.enrollRegional = enrollRegional;
      NS.rememberRegionalUpdate = rememberRegionalUpdate;
      NS.runAcceptedQuests = runAcceptedQuests;
      NS.shortRelayError = shortRelayError;
      NS.flagIcon = flagIcon;
      NS.chooseRegion = chooseRegion;
      NS.updateRegionMenu = updateRegionMenu;
      NS.updateRegionPanel = updateRegionPanel;
      NS.el = el;
      NS.iconButton = iconButton;
      NS.clampToViewport = clampToViewport;
      NS.paintPosition = paintPosition;
      NS.moveWidgetTo = moveWidgetTo;
      NS.savePosition = savePosition;
      NS.attachDrag = attachDrag;
      NS.buildWidget = buildWidget;
      NS.removeWidget = removeWidget;
      NS.ensureWidget = ensureWidget;
    })();
    
    (function () {
      "use strict";
      if (window.__tcqQuestHomeStage !== 2) return;
      window.__tcqQuestHomeStage = 3;
      const NS = window.__TCQHomeNS;
      if (!NS) return;
    
      function normalizeQuest(raw) {
        const progress = Number(raw && raw.progress);
        const target = Number(raw && raw.target);
        const safeProgress = Number.isFinite(progress) && progress > 0 ? progress : 0;
        const safeTarget = Number.isFinite(target) && target > 0 ? target : 0;
        const completed = Boolean(raw && raw.completed);
    
        let status = raw && raw.status;
        if (!NS.STATUS_LABELS[status]) status = completed ? "completed" : "queued";
        if (completed) status = "completed";
    
        return {
          id: String(raw && raw.id != null ? raw.id : ""),
          name: (raw && raw.name) || "Unknown quest",
          taskType: (raw && raw.taskType) || "",
          progress: safeProgress,
          target: safeTarget,
          completed,
          claimed: Boolean(raw && raw.claimed),
          expiresAt: Number(raw && raw.expiresAt) || 0,
          status,
          detail: raw && typeof raw.detail === "string" ? raw.detail : "",
        };
      }
    
      // Mirror quest state (ids, progress, completion/claim timestamps) into
      // localStorage so the background collector can ship it to the Mongo sink.
      function persistQuestCache() {
        try {
          const now = Date.now();
          let prevById = new Map();
          try {
            const prevRaw = localStorage.getItem(NS.CACHE_KEY);
            const prev = prevRaw ? JSON.parse(prevRaw) : null;
            if (prev && Array.isArray(prev.quests)) {
              for (const row of prev.quests) {
                if (row && row.questId != null) prevById.set(String(row.questId), row);
              }
            }
          } catch (error) {
            prevById = new Map();
          }
    
          const list = [];
          for (const quest of NS.quests.values()) {
            const old = prevById.get(String(quest.id)) || null;
            const completedAt = quest.completed ? Number(old && old.completedAt) || now : null;
            const claimedAt = quest.claimed ? Number(old && old.claimedAt) || now : null;
            list.push({
              questId: String(quest.id),
              name: quest.name,
              taskType: quest.taskType,
              status: quest.status,
              progress: quest.progress,
              target: quest.target,
              completed: quest.completed,
              claimed: quest.claimed,
              expiresAt: quest.expiresAt,
              completedAt,
              claimedAt,
            });
          }
    
          localStorage.setItem(NS.CACHE_KEY, JSON.stringify({ updatedAt: now, quests: list }));
        } catch (error) {
          /* storage can be blocked on discord.com */
        }
      }
    
      function applyList(list) {
        NS.quests.clear();
        if (Array.isArray(list)) {
          for (const raw of list) {
            if (!raw || raw.id == null) continue;
            const quest = normalizeQuest(raw);
            NS.quests.set(quest.id, quest);
          }
        }
        render();
        persistQuestCache();
      }
    
      function applyUpdate(raw) {
        if (!raw || raw.id == null) return;
        const quest = normalizeQuest(raw);
        NS.quests.set(quest.id, quest);
        render();
        persistQuestCache();
      }
    
      function applyStatus(data) {
        if (!data || typeof data !== "object") return;
        if (["idle", "scanning", "running", "done", "error"].includes(data.state)) {
          NS.runState = data.state;
        }
        if (typeof data.message === "string") NS.runMessage = data.message;
        NS.errorMessage = NS.runState === "error" ? NS.runMessage : "";
        if (NS.runState === "idle" || NS.runState === "done" || NS.runState === "error") {
          releaseRunLock();
        }
        render();
        persistQuestCache();
        if (NS.regionalRunQueued && !NS.isBusy()) {
          setTimeout(NS.maybeRunQueuedRegional, 350);
        }
      }
    
      function setError(message) {
        NS.runState = "error";
        NS.runMessage = message || "Something went wrong.";
        NS.errorMessage = NS.runMessage;
        releaseRunLock();
        render();
      }
    
      function requestState() {
        try {
          window.postMessage({ prefix: NS.MESSAGE_PREFIX, type: "REQUEST_STATE" }, "*");
        } catch (error) {
          /* ignore */
        }
      }
    
      function setSpeedMode(mode) {
        if (mode !== "safe" && mode !== "turbo") return;
        NS.speedMode = mode;
        try {
          localStorage.setItem(NS.SPEED_KEY, mode);
        } catch (error) {
          /* storage can be blocked on discord.com */
        }
        try {
          window.postMessage({ prefix: NS.MESSAGE_PREFIX, type: "SET_SPEED", data: { mode } }, "*");
        } catch (error) {
          /* ignore */
        }
        render();
      }
    
      function postOptions() {
        try {
          // Send speed first: the engine waits for SET_OPTIONS and resolves its
          // startup wait as soon as it arrives, so speed must already be applied.
          window.postMessage(
            { prefix: NS.MESSAGE_PREFIX, type: "SET_SPEED", data: { mode: NS.speedMode } },
            "*",
          );
          window.postMessage(
            { prefix: NS.MESSAGE_PREFIX, type: "SET_REGIONAL", data: regionalEnginePayload() },
            "*",
          );
          window.postMessage(
            {
              prefix: NS.MESSAGE_PREFIX,
              type: "SET_OPTIONS",
              data: { autoAccept: NS.AUTO_ACCEPT_ENABLED, autoClaim: NS.AUTO_CLAIM_ENABLED },
            },
            "*",
          );
        } catch (error) {
          /* ignore */
        }
      }
    
      // Resets the extension (so a freshly installed build takes effect) and
      // reloads Quest Home; auto-run then scans, completes and claims again.
      function resetExtensionAndReload() {
        if (NS.reloadInProgress) return;
        NS.reloadInProgress = true;
        clearTimeout(NS.autoRunTimer);
        NS.autoRunTimer = null;
        render();
    
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          window.location.reload();
        };
        const fallback = setTimeout(() => {
          // Background could not reload the extension; rerun in this page instead.
          NS.reloadInProgress = false;
          startRun(true);
        }, 1700);
    
        try {
          chrome.runtime.sendMessage({ action: "reloadExtension" }, (response) => {
            const runtimeError = chrome.runtime.lastError;
            if (runtimeError || !response || !response.ok) {
              clearTimeout(fallback);
              NS.reloadInProgress = false;
              startRun(true);
              return;
            }
            // Extension reloads itself right after acknowledging; reload the page
            // shortly after so the fresh content scripts run and auto-start.
            setTimeout(() => {
              clearTimeout(fallback);
              finish();
            }, 750);
          });
        } catch (error) {
          clearTimeout(fallback);
          NS.reloadInProgress = false;
          startRun(true);
        }
      }
    
      const RUN_LOCK_NAME = "tcq-quest-run";
    
      function releaseRunLock() {
        if (!NS.runLockHeld) return;
        NS.runLockHeld = false;
        const release = NS.releaseRunLock;
        NS.releaseRunLock = null;
        if (typeof release === "function") {
          try {
            release();
          } catch (error) {
            /* ignore */
          }
        }
      }
    
      function acquireRunLock(callback) {
        if (NS.runLockHeld) {
          callback(true);
          return;
        }
        if (!navigator.locks || typeof navigator.locks.request !== "function") {
          callback(true);
          return;
        }
        if (NS.runLockPending) return;
        NS.runLockPending = true;
        try {
          navigator.locks
            .request(RUN_LOCK_NAME, { ifAvailable: true }, (lock) => {
              NS.runLockPending = false;
              if (!lock) {
                callback(false);
                return undefined;
              }
              NS.runLockHeld = true;
              let resolveHold;
              const hold = new Promise((resolve) => {
                resolveHold = resolve;
              });
              NS.releaseRunLock = resolveHold;
              callback(true);
              return hold;
            })
            .catch(() => {
              NS.runLockPending = false;
              callback(true);
            });
        } catch (error) {
          NS.runLockPending = false;
          callback(true);
        }
      }
    
      function scheduleLockRetry() {
        if (NS.lockRetryTimer != null) return;
        NS.lockRetryTimer = setTimeout(() => {
          NS.lockRetryTimer = null;
          if (!NS.AUTO_RUN_ENABLED || !NS.isQuestPage() || NS.isBusy()) return;
          NS.scheduleAutoRun(true);
        }, 10000);
      }
    
      function scheduleAutoRun(force) {
        if (!NS.AUTO_RUN_ENABLED || !NS.isQuestPage()) return;
        // Auto-run also works in background tabs. A Web Lock keeps multiple
        // Quest Home tabs from racing each other on the same account.
        const path = location.pathname || "";
        if (!force && NS.autoRunPath === path) return;
        if (NS.isBusy() || NS.runLockPending) return;
    
        clearTimeout(NS.autoRunTimer);
        NS.autoRunTimer = setTimeout(() => {
          NS.autoRunTimer = null;
          if (!NS.isQuestPage()) return;
          if (!NS.widget || !document.contains(NS.widget)) return;
          if (NS.isBusy() || NS.runLockPending) return;
          acquireRunLock((acquired) => {
            if (!acquired) {
              scheduleLockRetry();
              return;
            }
            if (!NS.isQuestPage() || NS.isBusy()) {
              releaseRunLock();
              return;
            }
            clearTimeout(NS.lockRetryTimer);
            NS.lockRetryTimer = null;
            NS.autoRunPath = path;
            beginRun(false);
          });
        }, 80);
      }
    
      function startRun(fromRefresh) {
        if (NS.reloadInProgress) return;
        if (NS.isBusy()) {
          requestState();
          if (fromRefresh) spinRefresh();
          return;
        }
        acquireRunLock((acquired) => {
          if (!acquired) {
            setError("Another Discord tab is already running quests.");
            return;
          }
          beginRun(fromRefresh);
        });
      }
    
      function beginRun(fromRefresh) {
        if (NS.reloadInProgress) return;
        if (NS.runState === "scanning" || NS.runState === "running") {
          requestState();
          if (fromRefresh) spinRefresh();
          return;
        }
        if (NS.runState === "stopping") return;
    
        let hasRuntime = false;
        try {
          hasRuntime = Boolean(chrome && chrome.runtime && chrome.runtime.id);
        } catch (error) {
          hasRuntime = false;
        }
        if (!hasRuntime) {
          setError("The extension was reloaded. Refresh this page to reconnect.");
          return;
        }
    
        NS.errorMessage = "";
        NS.runState = "scanning";
        NS.runMessage = "Scanning for quests…";
        render();
        if (fromRefresh) spinRefresh();
    
        let responded = false;
        const responseTimer = setTimeout(() => {
          if (!responded) {
            setError("No response from the extension. Reload the page and try again.");
          }
        }, 10000);
    
        try {
          chrome.runtime.sendMessage({ action: "executeQuestCode" }, (response) => {
            responded = true;
            clearTimeout(responseTimer);
    
            const runtimeError = chrome.runtime.lastError;
            if (runtimeError) {
              setError(runtimeError.message || "Could not reach the extension.");
              return;
            }
            if (!response || !response.success) {
              setError((response && response.error) || "Quest automation could not start.");
            }
          });
        } catch (error) {
          responded = true;
          clearTimeout(responseTimer);
          setError(error && error.message ? error.message : "Quest automation could not start.");
        }
      }
    
      function stopRun() {
        if (NS.runState !== "scanning" && NS.runState !== "running") return;
        NS.runState = "stopping";
        NS.runMessage = "Stopping…";
        render();
    
        const postStop = () => {
          try {
            window.postMessage({ prefix: NS.MESSAGE_PREFIX, type: "STOP" }, "*");
          } catch (error) {
            /* ignore */
          }
        };
    
        for (const wait of [300, 800, 1500]) {
          setTimeout(() => {
            if (NS.runState === "stopping") postStop();
          }, wait);
        }
        setTimeout(() => {
          if (NS.runState !== "stopping") return;
          NS.runState = "idle";
          NS.runMessage = "Stopped";
          NS.errorMessage = "";
          releaseRunLock();
          render();
        }, 4500);
      }
    
      function spinRefresh() {
        if (!NS.els || !NS.els.refresh) return;
        NS.els.refresh.classList.remove("is-spinning");
        void NS.els.refresh.offsetWidth;
        NS.els.refresh.classList.add("is-spinning");
        setTimeout(() => {
          if (NS.els && NS.els.refresh) NS.els.refresh.classList.remove("is-spinning");
        }, 700);
      }
    
      function overallPercent() {
        let done = 0;
        let total = 0;
        for (const quest of NS.quests.values()) {
          if (quest.completed) {
            const weight = quest.target > 0 ? quest.target : 1;
            done += weight;
            total += weight;
            continue;
          }
          if (quest.target > 0) {
            done += Math.min(Math.max(quest.progress, 0), quest.target);
            total += quest.target;
          }
        }
        return total > 0 ? Math.round((done / total) * 100) : 0;
      }
    
      function questPercent(quest) {
        if (quest.claimed || quest.completed) return 100;
        if (quest.target > 0) {
          return Math.min(100, Math.round((quest.progress / quest.target) * 100));
        }
        return 0;
      }
    
      function formatRemaining(expiresAt) {
        if (!expiresAt) return "";
        const ms = expiresAt - Date.now();
        if (!Number.isFinite(ms) || ms <= 0) return "";
        const totalMinutes = Math.floor(ms / 60000);
        if (totalMinutes < 1) return "ending now";
        if (totalMinutes < 60) return `${totalMinutes}m left`;
        const hours = Math.floor(totalMinutes / 60);
        if (hours < 24) return `${hours}h left`;
        const days = Math.floor(hours / 24);
        return `${days}d left`;
      }
    
      function formatDuration(seconds) {
        const value = Math.max(0, Math.round(Number(seconds) || 0));
        if (value >= 3600) {
          const hours = Math.floor(value / 3600);
          const minutes = Math.round((value % 3600) / 60);
          return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
        }
        if (value >= 60) {
          const minutes = Math.floor(value / 60);
          const rest = value % 60;
          return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
        }
        return `${value}s`;
      }
    
      function taskLabel(taskType) {
        return NS.TASK_LABELS[taskType] || taskType || "Quest";
      }
    
      function sortedQuests() {
        const rank = { active: 0, queued: 1, failed: 2, unsupported: 3, completed: 4 };
        return [...NS.quests.values()].sort(
          (a, b) =>
            (rank[a.status] != null ? rank[a.status] : 5) -
              (rank[b.status] != null ? rank[b.status] : 5) ||
            String(a.name || "").localeCompare(String(b.name || "")),
        );
      }
    
      function questBucket(quest) {
        if (quest.completed || quest.status === "completed") return "completed";
        if (quest.status === "active") return "active";
        return "queued";
      }
    
      function bucketCounts() {
        const counts = { active: 0, queued: 0, completed: 0 };
        for (const quest of NS.quests.values()) counts[questBucket(quest)] += 1;
        return counts;
      }
    
      function activeBucket(counts) {
        if (NS.selectedBucket && NS.BUCKETS.includes(NS.selectedBucket)) {
          if (counts[NS.selectedBucket] > 0) return NS.selectedBucket;
          NS.selectedBucket = null;
        }
        if (counts.active > 0) return "active";
        if (counts.queued > 0) return "queued";
        if (counts.completed > 0) return "completed";
        return "active";
      }
    
      function createQuestEntry() {
        const entry = NS.el("div", "tcq-entry");
        entry.dataset.status = "queued";
    
        const top = NS.el("div", "tcq-entry-top");
        const name = NS.el("span", "tcq-entry-name");
        const badge = NS.el("span", "tcq-entry-badge", "0%");
        top.appendChild(name);
        top.appendChild(badge);
        entry.appendChild(top);
    
        const meta = NS.el("div", "tcq-entry-meta");
        const task = NS.el("span", "tcq-entry-task");
        const sep = NS.el("span", "tcq-entry-sep", "•");
        const status = NS.el("span", "tcq-entry-status");
        const expiry = NS.el("span", "tcq-entry-expiry");
        expiry.hidden = true;
        const time = NS.el("span", "tcq-entry-time");
        meta.appendChild(task);
        meta.appendChild(sep);
        meta.appendChild(status);
        meta.appendChild(expiry);
        meta.appendChild(time);
        entry.appendChild(meta);
    
        const detail = NS.el("div", "tcq-entry-detail");
        detail.hidden = true;
        entry.appendChild(detail);
    
        const progress = NS.el("div", "tcq-entry-progress");
        const fill = NS.el("div", "tcq-entry-progress-fill");
        progress.appendChild(fill);
        entry.appendChild(progress);
    
        return entry;
      }
    
      function updateQuestEntry(entry, quest) {
        entry.dataset.status = quest.status;
        entry.dataset.questId = quest.id;
    
        const name = entry.querySelector(".tcq-entry-name");
        if (name) {
          name.textContent = quest.name;
          name.title = quest.name;
        }
    
        const badge = entry.querySelector(".tcq-entry-badge");
        if (badge) {
          badge.textContent = quest.claimed
            ? "CLAIMED"
            : quest.completed
              ? "DONE"
              : quest.status === "unsupported"
                ? "N/A"
                : `${questPercent(quest)}%`;
        }
    
        const task = entry.querySelector(".tcq-entry-task");
        if (task) task.textContent = taskLabel(quest.taskType);
    
        const status = entry.querySelector(".tcq-entry-status");
        if (status) status.textContent = NS.STATUS_LABELS[quest.status] || quest.status;
    
        const expiry = entry.querySelector(".tcq-entry-expiry");
        if (expiry) {
          const remaining =
            quest.completed || quest.claimed ? "" : formatRemaining(quest.expiresAt);
          expiry.textContent = remaining;
          expiry.hidden = !remaining;
          if (remaining && quest.expiresAt) {
            expiry.title = `Ends ${new Date(quest.expiresAt).toLocaleString()}`;
          }
        }
    
        const time = entry.querySelector(".tcq-entry-time");
        if (time) {
          if (quest.claimed) {
            time.textContent = "Claimed";
          } else if (quest.completed) {
            time.textContent = "Complete";
          } else if (quest.target > 0) {
            time.textContent = `${formatDuration(quest.progress)} / ${formatDuration(quest.target)}`;
          } else {
            time.textContent = formatDuration(quest.progress);
          }
        }
    
        const fill = entry.querySelector(".tcq-entry-progress-fill");
        if (fill) fill.style.width = `${questPercent(quest)}%`;
    
        const detail = entry.querySelector(".tcq-entry-detail");
        if (detail) {
          detail.textContent = quest.detail || "";
          detail.hidden = !quest.detail;
        }
      }
    
      function renderList(bucket) {
        if (!NS.els) return;
        const seen = new Set();
    
        for (const quest of sortedQuests()) {
          seen.add(quest.id);
          let entry = NS.entryEls.get(quest.id);
          if (!entry) {
            entry = createQuestEntry();
            NS.entryEls.set(quest.id, entry);
          }
          updateQuestEntry(entry, quest);
          entry.hidden = questBucket(quest) !== bucket;
          NS.els.list.appendChild(entry);
        }
    
        for (const [id, entry] of NS.entryEls) {
          if (!seen.has(id)) {
            entry.remove();
            NS.entryEls.delete(id);
          }
        }
      }
    
      function renderStatusLine(counts, bucketCount) {
        if (!NS.els) return;
        let text = "";
        let kind = "";
    
        if (NS.reloadInProgress) {
          text = "Resetting extension and rerunning quests…";
          kind = "busy";
        } else if (NS.runState === "scanning") {
          text = "Scanning Quest Home…";
          kind = "busy";
        } else if (NS.runState === "running") {
          text =
            NS.runMessage ||
            (bucketCount > 0 ? `Working on ${bucketCount} quest${bucketCount === 1 ? "" : "s"}…` : "Running quests…");
          kind = "busy";
        } else if (NS.runState === "stopping") {
          text = "Stopping…";
          kind = "busy";
        } else if (NS.runState === "error") {
          text = NS.errorMessage || NS.runMessage || "Something needs attention.";
          kind = "error";
        } else if (NS.runState === "done" && NS.runMessage) {
          text = NS.runMessage;
          kind = "done";
        }
    
        NS.els.statusline.hidden = !text;
        NS.els.statusText.textContent = text;
        NS.els.statusline.dataset.kind = kind;
      }
    
      function render() {
        if (!NS.widget || !NS.els) return;
    
        NS.widget.dataset.expanded = String(NS.expanded);
        NS.els.toggle.setAttribute("aria-expanded", String(NS.expanded));
    
        const counts = bucketCounts();
        const bucket = activeBucket(counts);
        const bucketCount = counts[bucket];
        const busy = NS.isBusy();
    
        let meta = "idle";
        if (NS.reloadInProgress) {
          meta = "reloading…";
        } else if (NS.runState === "scanning") {
          meta = "scanning…";
        } else if (NS.runState === "running") {
          meta = `${overallPercent()}% done`;
        } else if (NS.runState === "stopping") {
          meta = "stopping…";
        } else if (NS.runState === "done") {
          meta = "done";
        } else if (NS.runState === "error") {
          meta = "check";
        } else if (NS.quests.size > 0) {
          meta = `${overallPercent()}% done`;
        }
        NS.els.meta.textContent = meta;
    
        NS.updateRegionPanel();
        NS.updateRegionMenu();
        for (const mode of Object.keys(NS.els.speedButtons)) {
          NS.els.speedButtons[mode].classList.toggle("is-active", NS.speedMode === mode);
          NS.els.speedButtons[mode].setAttribute("aria-pressed", String(NS.speedMode === mode));
        }
    
        for (const name of NS.BUCKETS) {
          const entry = NS.els.bucketButtons[name];
          const count = counts[name];
          entry.count.textContent = String(count);
          const selected = name === bucket;
          entry.button.classList.toggle("is-active", selected);
          entry.button.setAttribute("aria-selected", String(selected));
          entry.button.disabled = count === 0;
        }
    
        NS.els.progressFill.style.width = `${overallPercent()}%`;
    
        renderList(bucket);
    
        const hasQuests = NS.quests.size > 0;
        NS.els.list.hidden = !hasQuests;
        NS.els.empty.hidden = hasQuests;
        if (!hasQuests) {
          if (NS.reloadInProgress) {
            NS.els.emptyTitle.textContent = "Reloading extension…";
            NS.els.emptyText.textContent = "Quests will rerun automatically in a moment.";
          } else if (NS.runState === "scanning" || NS.runState === "running") {
            NS.els.emptyTitle.textContent = "Scanning for quests…";
            NS.els.emptyText.textContent = "Reading available quests from Quest Home.";
          } else if (NS.runState === "done" || NS.runState === "error") {
            NS.els.emptyTitle.textContent = "No quests found";
            NS.els.emptyText.textContent = "Check Quest Home again later or press Run quests.";
          } else {
            NS.els.emptyTitle.textContent = "No quests loaded yet";
            NS.els.emptyText.textContent = "Auto-run starts on Quest Home, or press Run quests.";
          }
        }
    
        renderStatusLine(counts, bucketCount);
    
        const ctaBusy = busy && !NS.reloadInProgress;
        NS.els.run.disabled = NS.runState === "stopping" || NS.reloadInProgress;
        NS.els.run.classList.toggle("tcq-btn-stop", ctaBusy);
        NS.els.run.classList.toggle("tcq-btn-primary", !ctaBusy);
        NS.els.runIcon.innerHTML = ctaBusy ? NS.ICONS.stop : NS.ICONS.play;
        NS.els.runLabel.textContent = NS.reloadInProgress
          ? "Reloading…"
          : NS.runState === "stopping"
            ? "Stopping…"
            : ctaBusy
              ? "Stop"
              : NS.runState === "done" || NS.runState === "error"
                ? "Run again"
                : "Run quests";
    
        NS.els.refresh.disabled = NS.reloadInProgress;
        NS.els.refresh.classList.toggle("is-spinning", NS.reloadInProgress);
    
        NS.updateRegionPanel();
        NS.paintPosition();
      }
    
      function regionalEnginePayload() {
        NS.pruneRegional(NS.regional);
        return {
          accepted: Object.values(NS.regional.accepted).map((entry) => ({
            id: entry.id,
            country: entry.country,
            quest: entry.quest,
            enrolledAt: entry.enrolledAt,
            acceptedAt: entry.acceptedAt,
            completed: Boolean(entry.completed),
            claimed: Boolean(entry.claimed),
            progress: entry.progress,
            target: entry.target,
            taskType: entry.taskType,
          })),
        };
      }
    
      window.addEventListener("message", (event) => {
        if (event.source !== window) return;
        const data = event.data;
        if (!data || data.prefix !== NS.MESSAGE_PREFIX) return;
    
        if (data.type === "QUEST_LIST") {
          applyList(data.data);
        } else if (data.type === "QUEST_UPDATE") {
          applyUpdate(data.data);
          if (NS.rememberRegionalUpdate(data.data)) {
            NS.saveRegionalCache();
            NS.regionSig = "";
            render();
          }
        } else if (data.type === "QUEST_STATUS") {
          applyStatus(data.data);
        } else if (data.type === "ENGINE_HELLO") {
          // The engine just started scanning; push the widget's saved options before it reads them.
          postOptions();
        } else if (data.type === "BRIDGE_REQUEST" && data.data && typeof data.data.id === "string") {
          handleBridgeRequest(data.data);
        }
      });
    
      function handleBridgeRequest(request) {
        const reply = (response) => {
          try {
            window.postMessage(
              {
                prefix: NS.MESSAGE_PREFIX,
                type: "BRIDGE_RESPONSE",
                data: { id: request.id, ...(response || { ok: false, error: "Empty bridge response." }) },
              },
              "*",
            );
          } catch (error) {
            /* ignore */
          }
        };
    
        try {
          chrome.runtime.sendMessage(
            {
              action: "discordSaysRequest",
              payload: {
                stage: request.stage,
                appId: request.appId,
                questId: request.questId,
                code: request.code,
                token: request.token,
                target: request.target,
                referrer: request.referrer,
              },
            },
            (response) => {
              const runtimeError = chrome.runtime.lastError;
              if (runtimeError) {
                reply({ ok: false, error: runtimeError.message || "Extension bridge unavailable." });
                return;
              }
              reply(response || { ok: false, error: "No response from the extension." });
            },
          );
        } catch (error) {
          reply({ ok: false, error: (error && error.message) || "Extension bridge unavailable." });
        }
      }
    
      try {
        chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
          if (!message) return false;
    
          if (message.action === "runQuests") {
            if (NS.runState === "scanning" || NS.runState === "running") {
              sendResponse({ ok: true, alreadyRunning: true });
            } else if (NS.runState === "stopping") {
              sendResponse({ ok: false, error: "Still stopping the previous run." });
            } else {
              startRun(false);
              sendResponse({ ok: true });
            }
          } else if (message.action === "getRunStatus") {
            sendResponse({
              ok: true,
              state: NS.runState,
              message: NS.runMessage,
              speedMode: NS.speedMode,
              autoClaim: NS.AUTO_CLAIM_ENABLED,
              buckets: bucketCounts(),
              quests: [...NS.quests.values()].map((quest) => ({
                id: quest.id,
                name: quest.name,
                taskType: quest.taskType,
                progress: quest.progress,
                target: quest.target,
                completed: quest.completed,
                claimed: quest.claimed,
                status: quest.status,
              })),
            });
          } else if (message.action === "reloadExtension") {
            // The widget's refresh button asks the background worker to rebuild the
            // extension; background answers and then reloads itself.
            try {
              chrome.runtime.sendMessage({ action: "reloadExtension" }, (response) => {
                const runtimeError = chrome.runtime.lastError;
                sendResponse(
                  runtimeError
                    ? { ok: false, error: runtimeError.message }
                    : response || { ok: false, error: "No response from background." },
                );
              });
            } catch (error) {
              sendResponse({ ok: false, error: (error && error.message) || "Extension unavailable." });
            }
            return true;
          }
          return false;
        });
      } catch (error) {
        /* extension context can be invalidated after a reload */
      }
    
      document.addEventListener(
        "pointerdown",
        (event) => {
          if (!NS.regionMenuOpen) return;
          const target = event.target;
          if (
            NS.els &&
            ((NS.els.regionMenu && NS.els.regionMenu.contains(target)) ||
              (NS.els.regionBtn && NS.els.regionBtn.contains(target)))
          ) {
            return;
          }
          NS.regionMenuOpen = false;
          NS.regionSearch = "";
          if (NS.els && NS.els.regionSearchInput) NS.els.regionSearchInput.value = "";
          NS.regionMenuSig = "";
          render();
        },
        true,
      );
    
      document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && NS.regionMenuOpen) {
          NS.regionMenuOpen = false;
          NS.regionSearch = "";
          if (NS.els && NS.els.regionSearchInput) NS.els.regionSearchInput.value = "";
          NS.regionMenuSig = "";
          render();
          return;
        }
        if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const key = String(event.key || "").toLowerCase();
        if (key !== "q" && key !== "r") return;
        if (!NS.widget || !document.body.contains(NS.widget)) return;
        event.preventDefault();
        if (key === "r") {
          resetExtensionAndReload();
          return;
        }
        NS.expanded = !NS.expanded;
        if (!NS.expanded) NS.regionMenuOpen = false;
        try {
          localStorage.setItem(NS.EXPANDED_KEY, String(NS.expanded));
        } catch (error) {
          /* ignore */
        }
        render();
        if (NS.expanded) requestState();
      });
    
      window.addEventListener("resize", NS.paintPosition);
    
      function startKeepAlive() {
        if (NS.keepAliveStarted) return;
        NS.keepAliveStarted = true;
        const connect = () => {
          let port = null;
          try {
            if (!chrome || !chrome.runtime || !chrome.runtime.id) return;
            if (typeof chrome.runtime.connect !== "function") return;
            port = chrome.runtime.connect({ name: "tcq-keepalive" });
          } catch (error) {
            try {
              if (!chrome || !chrome.runtime || !chrome.runtime.id) return;
            } catch (inner) {
              return;
            }
            setTimeout(connect, 5000);
            return;
          }
          NS.keepAlivePort = port;
          port.onMessage.addListener((message) => {
            if (message && message.type === "pong") NS.keepAliveAt = Date.now();
          });
          port.onDisconnect.addListener(() => {
            if (NS.keepAlivePort === port) NS.keepAlivePort = null;
            try {
              void chrome.runtime.lastError;
            } catch (error) {
              /* ignore */
            }
            setTimeout(connect, 5000);
          });
          try {
            port.postMessage({ type: "ping", at: Date.now() });
          } catch (error) {
            /* ignore */
          }
        };
        connect();
        setInterval(() => {
          try {
            if (NS.keepAlivePort) {
              NS.keepAlivePort.postMessage({ type: "ping", at: Date.now() });
            }
          } catch (error) {
            /* ignore */
          }
        }, 15000);
      }
    
      function watchNavigation() {
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") scheduleAutoRun(false);
        });
        setInterval(() => {
          if (location.pathname !== NS.lastPath) {
            NS.lastPath = location.pathname;
            if (!NS.isQuestPage()) {
              NS.autoRunPath = null;
              clearTimeout(NS.autoRunTimer);
              NS.autoRunTimer = null;
            }
            NS.ensureWidget();
          } else if (NS.isQuestPage() && (!NS.widget || !document.contains(NS.widget))) {
            NS.ensureWidget();
          }
        }, 300);
      }
    
      function init() {
        startKeepAlive();
        NS.ensureWidget();
        watchNavigation();
      }
    
      /* exports for other split files */
      NS.normalizeQuest = normalizeQuest;
      NS.persistQuestCache = persistQuestCache;
      NS.applyList = applyList;
      NS.applyUpdate = applyUpdate;
      NS.applyStatus = applyStatus;
      NS.setError = setError;
      NS.requestState = requestState;
      NS.setSpeedMode = setSpeedMode;
      NS.postOptions = postOptions;
      NS.resetExtensionAndReload = resetExtensionAndReload;
      NS.scheduleAutoRun = scheduleAutoRun;
      NS.startRun = startRun;
      NS.stopRun = stopRun;
      NS.spinRefresh = spinRefresh;
      NS.overallPercent = overallPercent;
      NS.questPercent = questPercent;
      NS.formatRemaining = formatRemaining;
      NS.formatDuration = formatDuration;
      NS.taskLabel = taskLabel;
      NS.sortedQuests = sortedQuests;
      NS.questBucket = questBucket;
      NS.bucketCounts = bucketCounts;
      NS.activeBucket = activeBucket;
      NS.createQuestEntry = createQuestEntry;
      NS.updateQuestEntry = updateQuestEntry;
      NS.renderList = renderList;
      NS.renderStatusLine = renderStatusLine;
      NS.render = render;
      NS.regionalEnginePayload = regionalEnginePayload;
      NS.handleBridgeRequest = handleBridgeRequest;
      NS.watchNavigation = watchNavigation;
      NS.startKeepAlive = startKeepAlive;
      NS.init = init;
    
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
      } else {
        init();
      }
    })();
    return;
  }

  // ---- MAIN world: hooks at document_start, engine only when injected ----
  if (!window.__tcqPageHooksLoaded) {
    window.__tcqPageHooksLoaded = true;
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
  }

  if (window.__TCQ_ENGINE_INJECTED__) {
    window.__TCQ_ENGINE_INJECTED__ = false;
    window.__QUEST_VERSION = "1.9.4";
    (function () {
      "use strict";
      const NS = {};
      window.__TCQEngineCurrent = NS;
    
      const MESSAGE_PREFIX = "DISCORD_QUEST_COMPLETER";
      const SPEED_KEY = "tcqSpeedMode";
      // Auto-accept is always on: quests are accepted as soon as a run starts.
      const AUTO_ACCEPT_ENABLED = true;
      // Auto-claim (and its hCaptcha flow) is disabled for now.
      const AUTO_CLAIM_ENABLED = false;
      // Discord answers a reward claim with an hCaptcha challenge; the claim POST
      // stays pending while the captcha modal is open, so bound the wait.
      const CLAIM_TIMEOUT_MS = 30000;
      // Values accepted by Discord's POST /quests/{id}/enroll `location` field.
      const ENROLL_LOCATION_QUEST_HOME = 11;
      const ENROLL_LOCATION_VIDEO_QUEST = 12;
      // Video progress pacing: Discord accepts timestamps up to the time elapsed since
      // enrollment plus a small grace window, so old enrollments can catch up quickly.
      const VIDEO_STEP_SECONDS = 8;
      const VIDEO_GRACE_SECONDS = 8;
    
      const AUTOMATABLE_TASKS = [
        "WATCH_VIDEO",
        "WATCH_VIDEO_ON_MOBILE",
        "PLAY_ON_DESKTOP",
        "STREAM_ON_DESKTOP",
        "PLAY_ACTIVITY",
        "ACHIEVEMENT_IN_ACTIVITY",
      ];
    
      const DETECTED_TASKS = [...AUTOMATABLE_TASKS];
      // Accepted regional quests relayed by the widget. They are not in
      // QuestsStore on this IP, so they behave as virtual store entries.
      NS.regionalEntries = [];
    
      // Each injection is a new run. A new run supersedes any previous one
      // immediately: the old run is flagged as aborted and every message it still
      // tries to post is dropped, so a late "running" or "Stopped by user." can
      // never overwrite the new run's state in the widget.
      const RUN_SEQ = (Number(window.__TANCRYPT_QUEST_RUN_SEQ) || 0) + 1;
      window.__TANCRYPT_QUEST_RUN_SEQ = RUN_SEQ;
      const superseded = () => window.__TANCRYPT_QUEST_RUN_SEQ !== RUN_SEQ;
    
      function post(type, data) {
        if (superseded()) return;
        window.postMessage({ prefix: MESSAGE_PREFIX, type, data }, "*");
      }
    
      function isAborted() {
        return window.__TANCRYPT_QUEST_ABORT === true || superseded();
      }
    
      function abortError() {
        const error = new Error("Stopped by user.");
        error.name = "AbortError";
        return error;
      }
    
      if (window.__TANCRYPT_QUEST_ACTIVE) {
        // Ask the previous run to unwind; it can no longer post messages and its
        // cleanup checks RUN_SEQ before touching the active flag below.
        window.__TANCRYPT_QUEST_ABORT = true;
      }
      window.__TANCRYPT_QUEST_ACTIVE = true;
      window.__TANCRYPT_QUEST_ABORT = false;
    
      NS.speedMode = "safe";
      NS.autoAccept = true;
      NS.autoClaim = AUTO_CLAIM_ENABLED;
      function readStoredOptions() {
        try {
          NS.speedMode = localStorage.getItem(SPEED_KEY) === "turbo" ? "turbo" : "safe";
        } catch (error) {
          /* Discord removes localStorage from the main world; the widget pushes speed */
        }
        NS.autoAccept = AUTO_ACCEPT_ENABLED;
        NS.autoClaim = AUTO_CLAIM_ENABLED;
      }
      readStoredOptions();
    
      NS.rateLimited = false;
      NS.enrollCooldownUntil = 0;
      NS.questStates = [];
      NS.lastStatus = { state: "idle", message: "" };
    
      function publicQuest(state) {
        const config = getConfig(state.quest);
        return {
          id: state.quest.id,
          name: state.questName,
          taskType: state.taskType,
          progress: Math.floor(state.currentProgress || 0),
          target: state.secondsNeeded || 0,
          completed: Boolean(state.completed),
          claimed: Boolean(state.claimed),
          expiresAt: parseDateMs(config.expiresAt || config.expires_at),
          status: state.status,
          detail: state.detail || "",
        };
      }
    
      function publishList() {
        post("QUEST_LIST", NS.questStates.map(publicQuest));
      }
    
      function publishQuest(state) {
        post("QUEST_UPDATE", publicQuest(state));
      }
    
      function publishStatus(state, message) {
        NS.lastStatus = { state, message: message || "" };
        post("QUEST_STATUS", NS.lastStatus);
      }
    
      window.__TANCRYPT_QUEST_REPUBLISH = () => {
        publishList();
        if (NS.lastStatus.state !== "idle") post("QUEST_STATUS", NS.lastStatus);
      };
    
      // Requests to *.discordsays.com are blocked by the page's CSP, so they are
      // relayed through the content script to the extension's background worker.
      NS.bridgeSequence = 0;
      const pendingBridgeRequests = new Map();
    
      window.addEventListener("message", (event) => {
        if (event.source !== window) return;
        const data = event.data;
        if (!data || data.prefix !== MESSAGE_PREFIX) return;
    
        if (data.type === "REQUEST_STATE") {
          if (typeof window.__TANCRYPT_QUEST_REPUBLISH === "function") {
            try {
              window.__TANCRYPT_QUEST_REPUBLISH();
            } catch (error) {
              /* ignore */
            }
          } else if (NS.lastStatus.state !== "idle") {
            post("QUEST_STATUS", NS.lastStatus);
          }
        } else if (data.type === "SET_SPEED" && data.data) {
          const mode = data.data.mode;
          if (mode === "safe" || mode === "normal") NS.speedMode = "safe";
          else if (mode === "turbo") NS.speedMode = "turbo";
        } else if (data.type === "SET_REGIONAL" && data.data) {
          applyRegionalSettings(data.data);
        } else if (data.type === "SET_OPTIONS" && data.data) {
          NS.autoAccept = AUTO_ACCEPT_ENABLED;
          NS.autoClaim = AUTO_CLAIM_ENABLED;
          notifySettingsApplied();
        } else if (data.type === "STOP") {
          window.__TANCRYPT_QUEST_ABORT = true;
        } else if (data.type === "BRIDGE_RESPONSE" && data.data && typeof data.data.id === "string") {
          const settle = pendingBridgeRequests.get(data.data.id);
          if (settle) settle(data.data);
        }
      });
    
      const settingsWaiters = [];
    
      function notifySettingsApplied() {
        while (settingsWaiters.length) {
          const resolve = settingsWaiters.shift();
          try {
            resolve();
          } catch (error) {
            /* ignore */
          }
        }
      }
    
      // Discord removes localStorage from the page's main world, so the widget's
      // saved options must be pushed over postMessage before the run starts.
      function waitForWidgetSettings(timeoutMs) {
        return new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(finish, timeoutMs);
          settingsWaiters.push(finish);
        });
      }
    
      function bridgeRequest(payload, timeoutMs) {
        return new Promise((resolve) => {
          const id = `bridge-${Date.now()}-${(NS.bridgeSequence += 1)}`;
          let settled = false;
          let timer = null;
          let abortWatcher = null;
          const finish = (response) => {
            if (settled) return;
            settled = true;
            pendingBridgeRequests.delete(id);
            if (timer) clearTimeout(timer);
            if (abortWatcher) clearInterval(abortWatcher);
            resolve(response || { ok: false, error: "The activity bridge returned no response." });
          };
          timer = setTimeout(
            () => finish({ ok: false, error: "The activity bridge timed out." }),
            timeoutMs || 30000,
          );
          abortWatcher = setInterval(() => {
            if (isAborted()) finish({ ok: false, error: "Stopped by user.", aborted: true });
          }, 300);
          pendingBridgeRequests.set(id, finish);
          post("BRIDGE_REQUEST", { id, ...payload });
        });
      }
    
      function sleep(ms) {
        return new Promise((resolve) => {
          const start = Date.now();
          const tick = () => {
            if (isAborted() || Date.now() - start >= ms) {
              resolve();
              return;
            }
            setTimeout(tick, Math.min(250, ms));
          };
          tick();
        });
      }
    
      function jitter(base, spread) {
        return base + Math.random() * spread;
      }
    
      function describeError(error, fallback) {
        let message =
          (error &&
            error.body &&
            typeof error.body.message === "string" &&
            error.body.message) ||
          (error && typeof error.message === "string" && error.message) ||
          (typeof error === "string" ? error : "") ||
          fallback ||
          "Unknown error";
        if (/<!doctype\s+html|<html[\s>]/i.test(message)) {
          const status = Number(error && (error.status || error.httpStatus)) || 0;
          message = status
            ? `Discord returned an unexpected response (${status}).`
            : "Discord returned an unexpected response. Reload the page and try again.";
        }
        message = message.replace(/\s+/g, " ").trim();
        if (message.length > 220) message = `${message.slice(0, 217)}…`;
        return message;
      }
    
      function effectiveTurbo() {
        return NS.speedMode === "turbo" && !NS.rateLimited;
      }
    
      function heartbeatInterval(taskType) {
        const turbo = effectiveTurbo();
        // Discord credits real elapsed time between heartbeats, but only while beats
        // keep arriving inside its inactivity window (a long gap credits nothing), so
        // stay comfortably under a minute even when backing off.
        if (taskType === "PLAY_ON_DESKTOP") {
          if (NS.rateLimited) return jitter(54000, 5000);
          return turbo ? jitter(32000, 4000) : 58000;
        }
        if (NS.rateLimited) return jitter(25000, 5000);
        if (turbo) return jitter(12000, 3000);
        return 20000;
      }
    
      function apiCaller(api, method) {
        if (!api) return null;
        const verb = String(method || "post").toLowerCase();
        if (verb === "delete") {
          if (typeof api.del === "function") return (options) => api.del(options);
          if (typeof api.delete === "function") return (options) => api.delete(options);
          return null;
        }
        if (typeof api[verb] !== "function") return null;
        return (options) => api[verb](options);
      }
    
      async function requestWithSafety(api, method, options, state, limits) {
        let attempt = 0;
        let rateLimitWaits = 0;
        const maxRateLimitWaits =
          limits && Number.isFinite(limits.maxRateLimitWaits) ? limits.maxRateLimitWaits : Infinity;
        const verb = String(method || "post").toLowerCase();
        for (;;) {
          if (isAborted()) throw abortError();
    
          try {
            const call = apiCaller(api, verb);
            if (!call) {
              throw new Error(`Discord's API client does not support ${verb.toUpperCase()} requests.`);
            }
            return await call({ ...options, rejectWithError: true });
          } catch (error) {
            if (isAborted()) throw abortError();
    
            const status = Number(error && (error.status || error.httpStatus)) || 0;
            const message = describeError(error, "");
            const errorCode = Number(
              (error && error.body && error.body.code) || (error && error.code) || 0,
            );
            const isNetwork = !status && /network|failed to fetch|load failed|timeout|unexpected response/i.test(message);
    
            if (status === 429) {
              NS.rateLimited = true;
              const retryAfterRaw = Number(
                (error && error.body && error.body.retry_after) ||
                  (error && error.retryAfter) ||
                  5,
              );
              if (rateLimitWaits >= maxRateLimitWaits) {
                throw Object.assign(error instanceof Error ? error : new Error(message), {
                  status,
                  body: (error && error.body) || null,
                  errorCode,
                  retryAfter: retryAfterRaw,
                });
              }
              rateLimitWaits += 1;
              const wait = Math.min(120000, Math.max(5000, retryAfterRaw * 1000)) + Math.random() * 1000;
              if (state) {
                state.detail = `Discord rate limit reached. Slowing down and waiting ${Math.round(wait / 1000)}s…`;
                publishQuest(state);
              }
              await sleep(wait);
              continue;
            }
    
            if ((status >= 500 || isNetwork) && attempt < 3) {
              attempt += 1;
              if (status >= 500) NS.rateLimited = true;
              const wait = Math.min(60000, 3000 * Math.pow(2, attempt) + Math.random() * 1500);
              if (state) {
                state.detail = `Discord hiccup${status ? ` (${status})` : ""}. Retrying in ${Math.round(wait / 1000)}s…`;
                publishQuest(state);
              }
              await sleep(wait);
              continue;
            }
    
            throw Object.assign(error instanceof Error ? error : new Error(message), {
              status,
              body: (error && error.body) || null,
              errorCode,
            });
          }
        }
      }
    
      function postWithSafety(api, options, state) {
        return requestWithSafety(api, "post", options, state);
      }
    
      /* ---------- webpack store detection ---------- */
    
      function tagOf(value) {
        try {
          return Object.prototype.toString.call(value);
        } catch (error) {
          return "";
        }
      }
    
      // Discord's i18n proxy returns a function for every property access, which makes
      // naive `typeof store.getQuest === "function"` checks match it. Always exclude it.
      function isIntlMessagesProxy(value) {
        return tagOf(value).includes("IntlMessagesProxy");
      }
    
      function hasMethod(value, name) {
        try {
          if (!value || isIntlMessagesProxy(value)) return false;
          if (typeof value[name] === "function") return true;
          const proto = value.__proto__;
          return Boolean(proto) && typeof proto[name] === "function";
        } catch (error) {
          return false;
        }
      }
    
      function isQuestsStore(value) {
        try {
          if (!value || typeof value !== "object" || isIntlMessagesProxy(value)) return false;
          const map = value.quests;
          if (!map || typeof map.values !== "function" || typeof map.get !== "function") return false;
          if (typeof value.getQuest !== "function") return false;
          const first = map.values().next().value;
          if (!first) return map instanceof Map;
          const got = value.getQuest(first.id);
          return got === first || Boolean(got && got.id === first.id);
        } catch (error) {
          return false;
        }
      }
    
      function isChannelStore(value) {
        return (
          hasMethod(value, "getChannel") &&
          hasMethod(value, "getSortedPrivateChannels") &&
          hasMethod(value, "getAllThreadsForParent")
        );
      }
    
      function isGuildChannelStore(value) {
        return hasMethod(value, "getSFWDefaultChannel") && hasMethod(value, "getAllGuilds");
      }
    
      function isSelectedChannelStore(value) {
        return hasMethod(value, "getVoiceChannelId") && hasMethod(value, "getCurrentlySelectedChannelId");
      }
    
      function isStreamerStore(value) {
        return hasMethod(value, "getStreamerActiveStreamMetadata");
      }
    
      function isUserStore(value) {
        try {
          if (!value || typeof value !== "object" || isIntlMessagesProxy(value)) return false;
          if (!hasMethod(value, "getCurrentUser")) return false;
          const user = value.getCurrentUser();
          return user == null || (typeof user === "object" && typeof user.id === "string");
        } catch (error) {
          return false;
        }
      }
    
      function isDispatcher(value) {
        return (
          hasMethod(value, "subscribe") &&
          hasMethod(value, "unsubscribe") &&
          hasMethod(value, "dispatch") &&
          hasMethod(value, "flushWaitQueue")
        );
      }
    
      function isHttpClient(value) {
        try {
          if (!value || typeof value !== "object" || isIntlMessagesProxy(value)) return false;
          // Discord's API client exposes exactly these methods. Low-level HTTP
          // libraries bundled in webpack (superagent etc.) have many extra exports
          // and would send malformed requests if picked up.
          const keys = Object.keys(value);
          if (keys.length < 5 || keys.length > 8) return false;
          const allowed = {
            get: true,
            post: true,
            put: true,
            patch: true,
            delete: true,
            del: true,
          };
          if (!keys.every((key) => allowed[key] === true)) return false;
          return (
            hasMethod(value, "get") &&
            hasMethod(value, "post") &&
            hasMethod(value, "put") &&
            hasMethod(value, "patch") &&
            (hasMethod(value, "del") || hasMethod(value, "delete"))
          );
        } catch (error) {
          return false;
        }
      }
    
      function moduleCandidates(exports) {
        const list = [];
        if (!exports) return list;
        if (typeof exports === "object" || typeof exports === "function") {
          if (!isIntlMessagesProxy(exports)) list.push(exports);
          let keys = [];
          try {
            keys = Object.keys(exports);
          } catch (error) {
            keys = [];
          }
          for (const key of keys) {
            if (key === "__esModule") continue;
            let value;
            try {
              value = exports[key];
            } catch (error) {
              continue;
            }
            if (!value) continue;
            if (isIntlMessagesProxy(value)) continue;
            if (typeof value === "object" || typeof value === "function") list.push(value);
          }
        }
        return list;
      }
    
      function loadStores(webpackRequire) {
        const stores = {
          QuestsStore: null,
          ChannelStore: null,
          GuildChannelStore: null,
          SelectedChannelStore: null,
          StreamerStore: null,
          UserStore: null,
          Dispatcher: null,
          api: null,
          apiWithDel: null,
        };
    
        const modules = webpackRequire && webpackRequire.c;
        if (!modules) return stores;
    
        const allFound = () =>
          stores.QuestsStore &&
          stores.api &&
          stores.ChannelStore &&
          stores.GuildChannelStore &&
          stores.SelectedChannelStore &&
          stores.StreamerStore &&
          stores.Dispatcher;
    
        for (const module of Object.values(modules)) {
          const exports = module && module.exports;
          if (!exports) continue;
    
          for (const candidate of moduleCandidates(exports)) {
            if (!stores.QuestsStore && isQuestsStore(candidate)) stores.QuestsStore = candidate;
            if (!stores.ChannelStore && isChannelStore(candidate)) stores.ChannelStore = candidate;
            if (!stores.GuildChannelStore && isGuildChannelStore(candidate)) stores.GuildChannelStore = candidate;
            if (!stores.SelectedChannelStore && isSelectedChannelStore(candidate)) stores.SelectedChannelStore = candidate;
            if (!stores.StreamerStore && isStreamerStore(candidate)) stores.StreamerStore = candidate;
            if (!stores.UserStore && isUserStore(candidate)) stores.UserStore = candidate;
            if (!stores.Dispatcher && isDispatcher(candidate)) stores.Dispatcher = candidate;
            if (!stores.api && isHttpClient(candidate)) stores.api = candidate;
            if (!stores.apiWithDel && hasMethod(candidate, "del") && isHttpClient(candidate)) {
              stores.apiWithDel = candidate;
            }
          }
    
          if (allFound() && stores.apiWithDel && stores.UserStore) break;
        }
    
        return stores;
      }
    
      /* ---------- quest data helpers ---------- */
    
      function getConfig(quest) {
        return (quest && quest.config) || {};
      }
    
      function getTaskConfig(quest) {
        const config = getConfig(quest);
        return (
          config.taskConfigV2 ||
          config.taskConfig ||
          config.task_config_v2 ||
          config.task_config ||
          null
        );
      }
    
      function getTaskData(quest, taskType) {
        const taskConfig = getTaskConfig(quest);
        return (taskConfig && taskConfig.tasks && taskConfig.tasks[taskType]) || null;
      }
    
      function getUserStatus(quest) {
        return (quest && (quest.userStatus || quest.user_status)) || {};
      }
    
      function getQuestName(quest) {
        const messages = getConfig(quest).messages || {};
        return (
          messages.questName ||
          messages.quest_name ||
          messages.gameTitle ||
          messages.game_title ||
          (quest && quest.id) ||
          "Quest"
        );
      }
    
      function parseDateMs(value) {
        if (typeof value === "number" && Number.isFinite(value)) {
          return value < 1e12 ? value * 1000 : value;
        }
        if (typeof value === "string" && value) {
          const parsed = Date.parse(value);
          if (Number.isFinite(parsed)) return parsed;
        }
        return 0;
      }
    
      function getEnrolledAtMs(quest) {
        const status = getUserStatus(quest);
        return parseDateMs(status.enrolledAt || status.enrolled_at);
      }
    
      function getApplicationId(quest, taskData) {
        const config = getConfig(quest);
        return (
          (taskData &&
            taskData.applications &&
            taskData.applications[0] &&
            taskData.applications[0].id) ||
          (config.application && config.application.id) ||
          config.applicationId ||
          config.application_id ||
          (quest && quest.applicationId) ||
          null
        );
      }
    
      // Discord can report the same video progress under either WATCH_VIDEO or
      // WATCH_VIDEO_ON_MOBILE depending on the quest's platform. Always check the
      // sibling key before giving up, otherwise a 2xx video-progress response looks
      // like "no progress" and the quest never finishes (or only updates locally).
      function progressEntryFor(status, taskType) {
        const progressMap = (status && status.progress) || {};
        if (taskType && progressMap[taskType] != null) return progressMap[taskType];
        if (taskType === "WATCH_VIDEO") return progressMap.WATCH_VIDEO_ON_MOBILE || null;
        if (taskType === "WATCH_VIDEO_ON_MOBILE") return progressMap.WATCH_VIDEO || null;
        return null;
      }
    
      function getQuestProgress(quest, taskType) {
        const status = getUserStatus(quest);
        const entry = progressEntryFor(status, taskType);
        const value = entry ? entry.value : null;
        if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, value);
    
        if (taskType === "STREAM_ON_DESKTOP") {
          if (typeof status.streamProgressSeconds === "number") return Math.max(0, status.streamProgressSeconds);
          if (typeof status.stream_progress_seconds === "number") return Math.max(0, status.stream_progress_seconds);
        }
        return 0;
      }
    
      function isQuestComplete(quest) {
        const status = getUserStatus(quest);
        if (
          status.completedAt ||
          status.completed_at ||
          status.claimedAt ||
          status.claimed_at
        ) {
          return true;
        }
        // Progress reaching the target is not enough to call a quest Done:
        // Discord only credits the reward once completed_at is set.
        const progressMap = status.progress && typeof status.progress === "object" ? status.progress : {};
        for (const key of Object.keys(progressMap)) {
          const entry = progressMap[key];
          if (entry && (entry.completed_at != null || entry.completedAt != null)) return true;
        }
        return false;
      }
    
      function isQuestClaimed(quest) {
        const status = getUserStatus(quest);
        return Boolean(status.claimedAt || status.claimed_at);
      }
    
      // Completed, unclaimed, unexpired quests whose reward can be claimed now.
      function getClaimableQuests(QuestsStore) {
        if (!QuestsStore || !QuestsStore.quests || typeof QuestsStore.quests.values !== "function") {
          return [];
        }
        const now = Date.now();
        const list = [];
        for (const quest of QuestsStore.quests.values()) {
          try {
            const config = getConfig(quest);
            const status = getUserStatus(quest);
            const expiresAt = parseDateMs(config.expiresAt || config.expires_at);
            if (expiresAt > 0 && expiresAt <= now) continue;
            if (isQuestClaimed(quest)) continue;
            // Discord only lets you claim once it has recorded the completion.
            if (!(status.completedAt || status.completed_at)) continue;
            list.push(quest);
          } catch (error) {
            /* ignore malformed entries */
          }
        }
        return list;
      }
    
      function readProgressFromBody(body, taskType, configVersion) {
        if (!body || typeof body !== "object") return null;
        const status = body.user_status || body.userStatus || body;
        const entry = progressEntryFor(status, taskType);
        if (entry && typeof entry.value === "number" && Number.isFinite(entry.value)) {
          return Math.floor(entry.value);
        }
        if (taskType === "STREAM_ON_DESKTOP") {
          const streamValue =
            typeof status.streamProgressSeconds === "number"
              ? status.streamProgressSeconds
              : typeof status.stream_progress_seconds === "number"
                ? status.stream_progress_seconds
                : configVersion === 1
                  ? body.streamProgressSeconds
                  : null;
          if (typeof streamValue === "number" && Number.isFinite(streamValue)) {
            return Math.floor(streamValue);
          }
        }
        return null;
      }
    
      function isCompletedBody(body) {
        if (!body || typeof body !== "object") return false;
        if (body.completed_at != null || body.completedAt != null) return true;
        const status = body.user_status || body.userStatus;
        if (!status || typeof status !== "object") return false;
        if (status.completed_at != null || status.completedAt != null) return true;
        const progressMap = status.progress && typeof status.progress === "object" ? status.progress : {};
        for (const key of Object.keys(progressMap)) {
          const entry = progressMap[key];
          if (entry && (entry.completed_at != null || entry.completedAt != null)) return true;
        }
        return false;
      }
    
      function questStoreCount(store) {
        try {
          const map = store && store.quests;
          if (!map || typeof map.values !== "function") return 0;
          if (typeof map.size === "number") return map.size;
          let count = 0;
          for (const _ of map.values()) {
            count += 1;
            if (count > 0) break;
          }
          return count;
        } catch (error) {
          return 0;
        }
      }
    
      function inferTaskType(quest) {
        const taskConfig = getTaskConfig(quest);
        const tasks = (taskConfig && taskConfig.tasks) || {};
        const supportedType = AUTOMATABLE_TASKS.find((type) => tasks[type] != null);
        if (supportedType) return supportedType;
        const taskKeys = Object.keys(tasks);
        if (taskKeys.length > 0) {
          return tasks.ACHIEVEMENT_IN_ACTIVITY != null ? "ACHIEVEMENT_IN_ACTIVITY" : taskKeys[0];
        }
        // Completed quests can arrive with a stripped task config; fall back to the
        // progress map so they still show up in the widget's Completed list.
        const progress = getUserStatus(quest).progress || {};
        const progressType = AUTOMATABLE_TASKS.find((type) => progress[type] != null);
        if (progressType) return progressType;
        const progressKeys = Object.keys(progress);
        return progressKeys[0] || null;
      }
    
      function normalizeRegionalQuest(raw) {
        if (!raw || typeof raw !== "object" || raw.id == null) return null;
        const quest = Object.assign({}, raw);
        quest.id = String(raw.id);
        let config = raw.config && typeof raw.config === "object" ? Object.assign({}, raw.config) : null;
        const rawTaskConfig = raw.task_config_v2 || raw.task_config || raw.taskConfig || raw.taskConfigV2 || null;
        if (!config) {
          config = {
            id: quest.id,
            expiresAt: raw.expires_at || raw.expiresAt || null,
            taskConfig: rawTaskConfig,
            taskConfigV2: rawTaskConfig,
            messages: raw.messages && typeof raw.messages === "object" ? Object.assign({}, raw.messages) : {},
            assets: raw.assets && typeof raw.assets === "object" ? Object.assign({}, raw.assets) : {},
            applicationId: (raw.application && raw.application.id) || raw.application_id || raw.applicationId || null,
            application: raw.application && typeof raw.application === "object" ? Object.assign({}, raw.application) : null,
          };
        } else {
          if (!config.id) config.id = quest.id;
          if (!config.expiresAt && (config.expires_at || raw.expires_at || raw.expiresAt)) {
            config.expiresAt = config.expires_at || raw.expires_at || raw.expiresAt;
          }
          if (!config.taskConfig) config.taskConfig = config.task_config_v2 || config.task_config || rawTaskConfig;
          if (!config.taskConfigV2) config.taskConfigV2 = config.task_config_v2 || config.taskConfig || rawTaskConfig;
          if (!config.messages || typeof config.messages !== "object") config.messages = {};
          if (!config.assets || typeof config.assets !== "object") config.assets = {};
          if (!config.application || typeof config.application !== "object") {
            config.application =
              raw.application && typeof raw.application === "object" ? Object.assign({}, raw.application) : null;
          }
          if (!config.applicationId) {
            config.applicationId =
              (config.application && config.application.id) || raw.application_id || raw.applicationId || null;
          }
        }
        const messages = config.messages;
        const name = messages.questName || messages.quest_name || messages.gameTitle || messages.game_title || quest.id;
        const game = messages.gameTitle || messages.game_title || messages.questName || messages.quest_name || "Discord";
        messages.questName = String(name);
        messages.quest_name = String(name);
        messages.gameTitle = String(game);
        messages.game_title = String(game);
        if (!config.application) config.application = { id: config.applicationId || "0", name: String(game) };
        else if (typeof config.application.name !== "string") config.application.name = String(game);
        if (!config.applicationId && config.application.id) config.applicationId = config.application.id;
        quest.config = config;
        if (!quest.application || typeof quest.application !== "object") quest.application = config.application;
        if (!Array.isArray(quest.features)) {
          quest.features = Array.isArray(config.features) ? config.features.slice() : [];
        }
        if (!Array.isArray(config.features)) {
          config.features = Array.isArray(raw.features) ? raw.features.slice() : quest.features.slice();
        }
        const rawStatus = raw.userStatus || raw.user_status || {};
        const status = {
          enrolledAt: rawStatus.enrolledAt || rawStatus.enrolled_at || null,
          completedAt: rawStatus.completedAt || rawStatus.completed_at || null,
          claimedAt: rawStatus.claimedAt || rawStatus.claimed_at || null,
          progress: rawStatus.progress && typeof rawStatus.progress === "object" ? rawStatus.progress : {},
        };
        if (typeof rawStatus.traffic_metadata_sealed === "string" && rawStatus.traffic_metadata_sealed.length > 10) {
          status.traffic_metadata_sealed = rawStatus.traffic_metadata_sealed;
        }
        quest.userStatus = status;
        quest.user_status = status;
        return quest;
      }
    
      function applyRegionalSettings(data) {
        const rows = data && Array.isArray(data.accepted) ? data.accepted : [];
        const out = [];
        for (const row of rows) {
          if (!row || typeof row !== "object") continue;
          const quest = normalizeRegionalQuest(row.quest);
          if (!quest) continue;
          const status = getUserStatus(quest);
          const enrolledAt = row.enrolledAt || status.enrolledAt || status.enrolled_at || new Date().toISOString();
          status.enrolledAt = enrolledAt;
          // Completion/claim timestamps must come from Discord's status, never
          // from the widget's local "completed" checkbox.
          quest.userStatus = status;
          quest.user_status = status;
          const taskType = inferTaskType(quest) || (typeof row.taskType === "string" ? row.taskType : "");
          out.push({
            id: quest.id,
            quest,
            taskType,
            enrolledAt,
            completed: Boolean(row.completed),
            progress: Number(row.progress) || 0,
            target: Number(row.target) || 0,
          });
        }
        NS.regionalEntries = out;
      }
    
      function overlayRegionalQuest(quest, entry) {
        try {
          const clone = Object.assign({}, quest);
          clone.config = Object.assign({}, quest.config || {});
          const status = Object.assign({}, getUserStatus(quest));
          const entryStatus = getUserStatus(entry.quest);
          if (!status.enrolledAt && !status.enrolled_at) {
            status.enrolledAt = entryStatus.enrolledAt || entry.enrolledAt || new Date().toISOString();
          }
          if (!status.progress || typeof status.progress !== "object") status.progress = {};
          const entryProgress = entryStatus.progress && typeof entryStatus.progress === "object" ? entryStatus.progress : {};
          if (Object.keys(entryProgress).length) {
            status.progress = Object.assign({}, status.progress);
            for (const key of Object.keys(entryProgress)) {
              const incoming = entryProgress[key];
              const existing = status.progress[key];
              const incomingValue = Number(incoming && incoming.value);
              const existingValue = Number(existing && existing.value);
              if (!existing || (Number.isFinite(incomingValue) && incomingValue > (Number.isFinite(existingValue) ? existingValue : -1))) {
                status.progress[key] = incoming;
              }
            }
          }
          clone.userStatus = status;
          clone.user_status = status;
          return clone;
        } catch (error) {
          return quest;
        }
      }
    
      function getQuestEntries(QuestsStore) {
        if (!QuestsStore || !QuestsStore.quests || typeof QuestsStore.quests.values !== "function") {
          return [];
        }
    
        const now = Date.now();
        const entries = [];
        const regionalById = new Map();
        for (const entry of NS.regionalEntries) {
          if (entry && entry.id) regionalById.set(String(entry.id), entry);
        }
        const seen = new Set();
    
        for (const rawQuest of QuestsStore.quests.values()) {
          try {
            const id = rawQuest && rawQuest.id != null ? String(rawQuest.id) : "";
            const regional = id ? regionalById.get(id) : null;
            const quest = regional ? overlayRegionalQuest(rawQuest, regional) : rawQuest;
            if (id) seen.add(id);
            const config = getConfig(quest);
            const status = getUserStatus(quest);
            const expiresAt = parseDateMs(config.expiresAt || config.expires_at);
            if (expiresAt > 0 && expiresAt <= now) continue;
    
            const taskType = inferTaskType(quest) || (regional && regional.taskType) || null;
            if (!taskType) continue;
    
            entries.push({
              quest,
              taskType,
              enrolled: Boolean(status.enrolledAt || status.enrolled_at),
            });
          } catch (error) {
            console.warn("[TanCrypt Auto Quest] Could not read quest:", error);
          }
        }
    
        // Regional quests accepted from another country are usually absent from
        // QuestsStore on this IP; expose them as virtual entries so the normal
        // runners complete them on the user's own session.
        for (const entry of NS.regionalEntries) {
          try {
            if (!entry || !entry.quest) continue;
            const id = String(entry.id);
            if (seen.has(id)) continue;
            seen.add(id);
            const quest = entry.quest;
            const config = getConfig(quest);
            const status = getUserStatus(quest);
            const expiresAt = parseDateMs(config.expiresAt || config.expires_at);
            if (expiresAt > 0 && expiresAt <= now) continue;
            const taskType = inferTaskType(quest) || entry.taskType || null;
            if (!taskType) continue;
            entries.push({
              quest,
              taskType,
              enrolled: Boolean(status.enrolledAt || status.enrolled_at || entry.enrolledAt),
            });
          } catch (error) {
            console.warn("[TanCrypt Auto Quest] Could not read regional quest:", error);
          }
        }
    
        return entries;
      }
    
      function initializeQuestState(entry) {
        const { quest, taskType, enrolled } = entry;
        const taskData = getTaskData(quest, taskType) || {};
        const config = getConfig(quest);
        const target = Number(taskData.target);
        const secondsNeeded = Number.isFinite(target) && target > 0 ? target : 0;
        const currentProgress = enrolled ? getQuestProgress(quest, taskType) : 0;
        const completed = isQuestComplete(quest);
        const claimed = isQuestClaimed(quest);
        const supported = AUTOMATABLE_TASKS.includes(taskType);
    
        let status = "queued";
        let detail = "";
        if (completed) {
          status = "completed";
          detail = claimed
            ? "Completed. Reward claimed."
            : "Completed — reward not claimed yet.";
        } else if (!supported) {
          status = "unsupported";
          detail = unsupportedReason(taskType);
          if (!enrolled) detail = `Not accepted. ${detail}`;
        } else if (!enrolled) {
          detail = "Waiting to be accepted…";
        } else {
          detail = "Waiting to start…";
        }
    
        return {
          quest,
          taskType,
          taskData,
          applicationId: getApplicationId(quest, taskData),
          secondsNeeded,
          currentProgress,
          completed,
          claimed,
          enrolled: Boolean(enrolled),
          status,
          supported,
          detail,
          configVersion: config.configVersion || config.config_version || 1,
          questName: getQuestName(quest),
        };
      }
    
      function unsupportedReason(taskType) {
        if (taskType === "ACHIEVEMENT_IN_GAME" || taskType === "PLAY_ON_XBOX" || taskType === "PLAY_ON_PLAYSTATION") {
          return `Quest type ${taskType} can only be completed on the game${taskType === "ACHIEVEMENT_IN_GAME" ? "" : " console"} itself.`;
        }
        return `Quest type ${taskType} is not supported yet.`;
      }
    
      function preferredEnrollLocation(quest, taskType) {
        const taskConfig = getTaskConfig(quest);
        const tasks = (taskConfig && taskConfig.tasks) || {};
        const applicationId = getApplicationId(quest, getTaskData(quest, taskType));
        const featureList = Array.isArray(quest && quest.features)
          ? quest.features
          : Array.isArray(getConfig(quest).features)
            ? getConfig(quest).features
            : [];
        const featureFlag = featureList.some(
          (feature) => Number(feature) === 44 || (feature && Number(feature.id) === 44),
        );
        const isVideo = tasks.WATCH_VIDEO != null || tasks.WATCH_VIDEO_ON_MOBILE != null;
    
        if (featureFlag || isVideo || !applicationId) return ENROLL_LOCATION_VIDEO_QUEST;
        return ENROLL_LOCATION_QUEST_HOME;
      }
    
      function buildEnrollBody(quest, taskType, location) {
        const status = getUserStatus(quest);
        const traffic =
          (quest && (quest.trafficMetadataSealed || quest.traffic_metadata_sealed)) ||
          status.trafficMetadataSealed ||
          status.traffic_metadata_sealed ||
          null;
        const body = {
          location,
          is_targeted: false,
          metadata_sealed: null,
        };
        if (typeof traffic === "string" && traffic.length > 10) {
          body.traffic_metadata_sealed = traffic;
        }
        return body;
      }
    
      function mergeUserStatus(quest, body) {
        try {
          const status = body.user_status || body.userStatus || body;
          if (!status || typeof status !== "object") return;
          const previous = (quest && (quest.userStatus || quest.user_status)) || {};
          const previousCamel = quest.userStatus || {};
          const normalized = {
            ...previousCamel,
            ...status,
            enrolledAt:
              status.enrolledAt ||
              status.enrolled_at ||
              previous.enrolledAt ||
              previous.enrolled_at ||
              null,
            completedAt:
              status.completedAt ||
              status.completed_at ||
              previous.completedAt ||
              previous.completed_at ||
              null,
            claimedAt:
              status.claimedAt ||
              status.claimed_at ||
              previous.claimedAt ||
              previous.claimed_at ||
              null,
            progress: status.progress || previous.progress || {},
            streamProgressSeconds:
              status.streamProgressSeconds != null
                ? status.streamProgressSeconds
                : status.stream_progress_seconds != null
                  ? status.stream_progress_seconds
                  : previous.streamProgressSeconds != null
                    ? previous.streamProgressSeconds
                    : previous.stream_progress_seconds,
            lastStreamHeartbeatAt:
              status.lastStreamHeartbeatAt ||
              status.last_stream_heartbeat_at ||
              previous.lastStreamHeartbeatAt ||
              previous.last_stream_heartbeat_at ||
              null,
          };
          quest.userStatus = normalized;
        } catch (error) {
          /* ignore */
        }
      }
    
      async function enrollQuest(state, api) {
        const now = Date.now();
        if (NS.enrollCooldownUntil > now) {
          const minutes = Math.max(1, Math.ceil((NS.enrollCooldownUntil - now) / 60000));
          return {
            ok: false,
            rateLimited: true,
            error: `Enrollment cooldown active (${minutes} min remaining).`,
          };
        }
    
        const preferred = preferredEnrollLocation(state.quest, state.taskType);
        const locations =
          preferred === ENROLL_LOCATION_VIDEO_QUEST
            ? [ENROLL_LOCATION_VIDEO_QUEST, ENROLL_LOCATION_QUEST_HOME]
            : [ENROLL_LOCATION_QUEST_HOME, ENROLL_LOCATION_VIDEO_QUEST];
        let lastError = null;
    
        for (let index = 0; index < locations.length; index += 1) {
          if (isAborted()) throw abortError();
    
          const body = buildEnrollBody(state.quest, state.taskType, locations[index]);
          try {
            const response = await api.post({
              url: `/quests/${state.quest.id}/enroll`,
              body,
              rejectWithError: true,
            });
            const httpStatus = Number(response && response.status) || 200;
            const responseBody = (response && response.body) || {};
    
            if (httpStatus >= 400) {
              const apiMessage = describeError(
                { body: responseBody, message: responseBody && responseBody.message },
                `Discord rejected enrollment (${httpStatus}).`,
              );
              lastError = { status: httpStatus, message: apiMessage, body: responseBody };
              if (httpStatus === 429) break;
              if (httpStatus === 400 && index === 0) continue;
              break;
            }
    
            const statusObj =
              responseBody.user_status ||
              responseBody.userStatus ||
              (responseBody.enrolled_at || responseBody.enrolledAt ? responseBody : null);
            if (statusObj && (statusObj.enrolled_at || statusObj.enrolledAt)) {
              mergeUserStatus(state.quest, responseBody);
              return { ok: true };
            }
            if (httpStatus === 200 || httpStatus === 204) {
              if (!getUserStatus(state.quest).enrolledAt) {
                mergeUserStatus(state.quest, {
                  userStatus: { enrolledAt: new Date().toISOString(), progress: {} },
                });
              }
              return { ok: true };
            }
            lastError = {
              status: httpStatus,
              message: "Discord did not accept this quest.",
              body: responseBody,
            };
          } catch (error) {
            if (error && error.name === "AbortError") throw error;
            const httpStatus = Number(error && (error.status || error.httpStatus)) || 0;
            const errorBody = (error && error.body) || null;
            const apiMessage = describeError(error, "Unknown error");
            lastError = {
              status: httpStatus,
              message: apiMessage,
              body: errorBody,
              retryAfter: error && error.retryAfter,
            };
    
            if (httpStatus === 429 || (errorBody && Number(errorBody.retry_after) > 0)) {
              const retryAfter =
                Number((errorBody && errorBody.retry_after) || (error && error.retryAfter) || 60) || 60;
              NS.enrollCooldownUntil = Date.now() + Math.min(retryAfter, 3600) * 1000;
              const minutes = Math.max(1, Math.ceil((NS.enrollCooldownUntil - Date.now()) / 60000));
              return {
                ok: false,
                rateLimited: true,
                retryAfter,
                error: `Discord enrollment cooldown: try again in ${minutes} min.`,
              };
            }
            if (httpStatus === 400 && index === 0) continue;
            break;
          }
        }
    
        const status = lastError && lastError.status;
        const message = (lastError && lastError.message) || "Could not accept quest.";
        return {
          ok: false,
          error: status ? `Discord rejected enrollment (${status}: ${message})` : message,
        };
      }
    
      /* exports for other split files */
      NS.MESSAGE_PREFIX = MESSAGE_PREFIX;
      NS.SPEED_KEY = SPEED_KEY;
      NS.AUTO_ACCEPT_ENABLED = AUTO_ACCEPT_ENABLED;
      NS.AUTO_CLAIM_ENABLED = AUTO_CLAIM_ENABLED;
      NS.CLAIM_TIMEOUT_MS = CLAIM_TIMEOUT_MS;
      NS.ENROLL_LOCATION_QUEST_HOME = ENROLL_LOCATION_QUEST_HOME;
      NS.ENROLL_LOCATION_VIDEO_QUEST = ENROLL_LOCATION_VIDEO_QUEST;
      NS.VIDEO_STEP_SECONDS = VIDEO_STEP_SECONDS;
      NS.VIDEO_GRACE_SECONDS = VIDEO_GRACE_SECONDS;
      NS.AUTOMATABLE_TASKS = AUTOMATABLE_TASKS;
      NS.DETECTED_TASKS = DETECTED_TASKS;
      NS.RUN_SEQ = RUN_SEQ;
      NS.superseded = superseded;
      NS.post = post;
      NS.isAborted = isAborted;
      NS.abortError = abortError;
      NS.readStoredOptions = readStoredOptions;
      NS.publicQuest = publicQuest;
      NS.publishList = publishList;
      NS.publishQuest = publishQuest;
      NS.publishStatus = publishStatus;
      NS.pendingBridgeRequests = pendingBridgeRequests;
      NS.settingsWaiters = settingsWaiters;
      NS.notifySettingsApplied = notifySettingsApplied;
      NS.waitForWidgetSettings = waitForWidgetSettings;
      NS.bridgeRequest = bridgeRequest;
      NS.sleep = sleep;
      NS.jitter = jitter;
      NS.describeError = describeError;
      NS.effectiveTurbo = effectiveTurbo;
      NS.heartbeatInterval = heartbeatInterval;
      NS.apiCaller = apiCaller;
      NS.requestWithSafety = requestWithSafety;
      NS.postWithSafety = postWithSafety;
      NS.tagOf = tagOf;
      NS.isIntlMessagesProxy = isIntlMessagesProxy;
      NS.hasMethod = hasMethod;
      NS.isQuestsStore = isQuestsStore;
      NS.isChannelStore = isChannelStore;
      NS.isGuildChannelStore = isGuildChannelStore;
      NS.isSelectedChannelStore = isSelectedChannelStore;
      NS.isStreamerStore = isStreamerStore;
      NS.isUserStore = isUserStore;
      NS.isDispatcher = isDispatcher;
      NS.isHttpClient = isHttpClient;
      NS.moduleCandidates = moduleCandidates;
      NS.loadStores = loadStores;
      NS.getConfig = getConfig;
      NS.getTaskConfig = getTaskConfig;
      NS.getTaskData = getTaskData;
      NS.getUserStatus = getUserStatus;
      NS.getQuestName = getQuestName;
      NS.parseDateMs = parseDateMs;
      NS.getEnrolledAtMs = getEnrolledAtMs;
      NS.getApplicationId = getApplicationId;
      NS.progressEntryFor = progressEntryFor;
      NS.getQuestProgress = getQuestProgress;
      NS.isQuestComplete = isQuestComplete;
      NS.isQuestClaimed = isQuestClaimed;
      NS.getClaimableQuests = getClaimableQuests;
      NS.readProgressFromBody = readProgressFromBody;
      NS.isCompletedBody = isCompletedBody;
      NS.questStoreCount = questStoreCount;
      NS.inferTaskType = inferTaskType;
      NS.normalizeRegionalQuest = normalizeRegionalQuest;
      NS.applyRegionalSettings = applyRegionalSettings;
      NS.overlayRegionalQuest = overlayRegionalQuest;
      NS.getQuestEntries = getQuestEntries;
      NS.initializeQuestState = initializeQuestState;
      NS.unsupportedReason = unsupportedReason;
      NS.preferredEnrollLocation = preferredEnrollLocation;
      NS.buildEnrollBody = buildEnrollBody;
      NS.mergeUserStatus = mergeUserStatus;
      NS.enrollQuest = enrollQuest;
    })();
    
    (function () {
      "use strict";
      const NS = window.__TCQEngineCurrent;
      if (!NS) return;
    
      /* ---------- quest runners ---------- */
    
      async function sendVideoProgress(state, api, timestamp) {
        try {
          const response = await NS.postWithSafety(
            api,
            {
              url: `/quests/${state.quest.id}/video-progress`,
              body: { timestamp },
            },
            state,
          );
    
          const body = (response && response.body) || {};
          NS.mergeUserStatus(state.quest, body);
    
          if (NS.isCompletedBody(body)) {
            state.currentProgress = state.secondsNeeded;
            state.completed = true;
            NS.publishQuest(state);
            return { ok: true, completed: true };
          }
    
          // Only server-reported progress counts. Never fall back to the local
          // timestamp: a 2xx response without progress must not mark the quest
          // Done while Discord still has it incomplete.
          const serverProgress = NS.readProgressFromBody(body, state.taskType, state.configVersion);
          if (serverProgress != null) {
            state.currentProgress = Math.max(
              state.currentProgress,
              Math.min(state.secondsNeeded, serverProgress),
            );
            NS.publishQuest(state);
            return { ok: true, completed: false, credited: true };
          }
          NS.publishQuest(state);
          return { ok: true, completed: false, credited: false };
        } catch (error) {
          if (error && error.name === "AbortError") throw error;
          console.warn("[TanCrypt Auto Quest] video-progress failed:", error);
          return { ok: false, completed: false, error };
        }
      }
    
      async function runVideoQuest(state, api) {
        if (state.secondsNeeded <= 0) {
          throw new Error("Video quest is missing its target duration.");
        }
    
        if (NS.effectiveTurbo()) {
          state.detail = "Turbo: jumping to the end of the video…";
          NS.publishQuest(state);
          const jump = await sendVideoProgress(state, api, state.secondsNeeded);
          if (state.completed) return;
          if (jump.error && jump.error.name === "AbortError") throw jump.error;
          state.currentProgress = NS.getQuestProgress(state.quest, state.taskType);
          state.detail = "Turbo jump was not accepted; catching up with safe pacing.";
          NS.publishQuest(state);
        }
    
        // Discord allows video progress up to the time elapsed since the quest was
        // enrolled (plus a grace window), so an older enrollment can catch up fast
        // while a fresh one paces itself at ~8s per update.
        let anchor = NS.getEnrolledAtMs(state.quest);
        if (!anchor) anchor = Date.now() - Math.floor(state.currentProgress) * 1000;
        let lastAdvanceAt = Date.now();
    
        while (!state.completed) {
          if (NS.isAborted()) throw NS.abortError();
    
          const elapsed = Math.floor((Date.now() - anchor) / 1000) + NS.VIDEO_GRACE_SECONDS;
          const next = Math.min(
            state.secondsNeeded,
            Math.floor(state.currentProgress) + NS.VIDEO_STEP_SECONDS,
          );
    
          if (next <= state.currentProgress) {
            // Discord already reports the target value but has not marked the
            // quest completed yet. Re-send the target timestamp to prompt it,
            // without ever marking Done locally.
            const retry = await sendVideoProgress(state, api, state.secondsNeeded);
            if (state.completed) break;
            if (!retry.ok) {
              throw new Error(NS.describeError(retry.error, "Discord rejected video progress."));
            }
            if (Date.now() - lastAdvanceAt > 120000) {
              throw new Error(
                "Discord has not marked this video quest complete yet. Reload Quest Home and try again.",
              );
            }
            await NS.sleep(NS.heartbeatInterval("WATCH_VIDEO"));
            continue;
          }
    
          if (elapsed >= next) {
            const before = state.currentProgress;
            const timestamp = Math.min(
              state.secondsNeeded,
              next + Math.floor(Math.random() * 2),
            );
            const result = await sendVideoProgress(state, api, timestamp);
            if (state.completed) break;
            if (!result.ok) {
              throw new Error(NS.describeError(result.error, "Discord rejected video progress."));
            }
            if (state.currentProgress > before) {
              lastAdvanceAt = Date.now();
            }
          }
    
          if (Date.now() - lastAdvanceAt > 120000) {
            throw new Error(
              "Discord did not credit any video progress. Reload Quest Home and try again.",
            );
          }
    
          state.detail = `Video progress ${Math.floor(state.currentProgress)}/${state.secondsNeeded}`;
          NS.publishQuest(state);
          await NS.sleep(NS.effectiveTurbo() ? 400 : 750);
        }
      }
    
      async function runDesktopQuest(state, api) {
        if (!state.applicationId) {
          throw new Error("Desktop quest is missing its application id.");
        }
    
        let stall = 0;
        let last = state.currentProgress;
    
        while (!state.completed) {
          if (NS.isAborted()) throw NS.abortError();
    
          const response = await NS.postWithSafety(
            api,
            {
              url: `/quests/${state.quest.id}/heartbeat`,
              body: { application_id: state.applicationId, terminal: false },
            },
            state,
          );
    
          const body = (response && response.body) || {};
          NS.mergeUserStatus(state.quest, body);
          const progress = NS.readProgressFromBody(body, "PLAY_ON_DESKTOP", state.configVersion);
          if (progress != null) {
            state.currentProgress = Math.max(
              state.currentProgress,
              Math.min(state.secondsNeeded, progress),
            );
          }
    
          if (NS.isCompletedBody(body) || (progress != null && progress >= state.secondsNeeded)) {
            // Finalize with a terminal heartbeat and trust only the server's confirmation.
            let finalBody = null;
            try {
              const finalResponse = await NS.postWithSafety(
                api,
                {
                  url: `/quests/${state.quest.id}/heartbeat`,
                  body: { application_id: state.applicationId, terminal: true },
                },
                state,
              );
              finalBody = (finalResponse && finalResponse.body) || null;
              if (finalBody) NS.mergeUserStatus(state.quest, finalBody);
            } catch (error) {
              if (error && error.name === "AbortError") throw error;
              finalBody = null;
            }
            if (finalBody) {
              const finalProgress = NS.readProgressFromBody(finalBody, "PLAY_ON_DESKTOP", state.configVersion);
              if (finalProgress != null) {
                state.currentProgress = Math.max(
                  state.currentProgress,
                  Math.min(state.secondsNeeded, finalProgress),
                );
              }
              if (NS.isCompletedBody(finalBody)) {
                state.completed = true;
                state.currentProgress = state.secondsNeeded;
                state.detail = `Desktop progress ${state.secondsNeeded}/${state.secondsNeeded}`;
                NS.publishQuest(state);
                break;
              }
            }
          }
    
          state.detail = `Desktop progress ${Math.floor(state.currentProgress)}/${state.secondsNeeded}`;
          NS.publishQuest(state);
    
          if (state.currentProgress > last) {
            last = state.currentProgress;
            stall = 0;
          } else {
            stall += 1;
          }
    
          if (stall >= 5) {
            throw new Error("Desktop progress stopped advancing. Keep Discord open and try again.");
          }
    
          await NS.sleep(NS.heartbeatInterval("PLAY_ON_DESKTOP"));
        }
      }
    
      function getActivityStreamKey(stores) {
        const read = (store, method) => {
          try {
            return store && typeof store[method] === "function" ? store[method]() : null;
          } catch (error) {
            return null;
          }
        };
    
        let ownerId = null;
        try {
          const user = stores.UserStore ? stores.UserStore.getCurrentUser() : null;
          ownerId = (user && user.id != null && String(user.id)) || null;
        } catch (error) {
          ownerId = null;
        }
    
        if (ownerId) {
          const privateChannels = read(stores.ChannelStore, "getSortedPrivateChannels");
          if (Array.isArray(privateChannels) && privateChannels[0] && privateChannels[0].id) {
            return `call:${privateChannels[0].id}:${ownerId}`;
          }
    
          const guilds = read(stores.GuildChannelStore, "getAllGuilds");
          if (guilds && typeof guilds === "object") {
            for (const guild of Object.values(guilds)) {
              const voice = guild && guild.VOCAL && guild.VOCAL[0];
              const channel = voice && voice.channel;
              const channelId = (channel && channel.id) || (voice && (voice.channelId || voice.id));
              if (!channelId) continue;
              const guildId = (channel && channel.guild_id) || (guild && guild.id) || (voice && voice.guildId);
              if (guildId) return `guild:${guildId}:${channelId}:${ownerId}`;
            }
          }
        }
    
        const voiceChannelId =
          read(stores.SelectedChannelStore, "getVoiceChannelId") ||
          read(stores.ChannelStore, "getVoiceChannelId");
        if (voiceChannelId) return `call:${voiceChannelId}:${ownerId || 1}`;
    
        const privateChannels = read(stores.ChannelStore, "getSortedPrivateChannels");
        if (Array.isArray(privateChannels) && privateChannels[0] && privateChannels[0].id) {
          return `call:${privateChannels[0].id}:${ownerId || 1}`;
        }
    
        const guilds = read(stores.GuildChannelStore, "getAllGuilds");
        if (guilds && typeof guilds === "object") {
          for (const guild of Object.values(guilds)) {
            const voice = guild && guild.VOCAL && guild.VOCAL[0];
            const channel = voice && voice.channel;
            const channelId = (channel && channel.id) || (voice && (voice.channelId || voice.id));
            if (!channelId) continue;
            const guildId = (channel && channel.guild_id) || (guild && guild.id);
            if (guildId && ownerId) return `guild:${guildId}:${channelId}:${ownerId}`;
            if (channelId) return `call:${channelId}:${ownerId || 1}`;
          }
        }
    
        return null;
      }
    
      function activityHeartbeatBody(state, streamKey, terminal) {
        const body = { stream_key: streamKey, terminal: Boolean(terminal) };
        if (state.applicationId) body.application_id = String(state.applicationId);
        return body;
      }
    
      async function runActivityQuest(state, stores) {
        const streamKey = getActivityStreamKey(stores);
        if (!streamKey) {
          throw new Error(
            "Could not find a voice channel or direct message to use. Open a direct message or join a voice channel, then try again.",
          );
        }
    
        let stall = 0;
        let last = state.currentProgress;
    
        while (!state.completed) {
          if (NS.isAborted()) throw NS.abortError();
    
          const response = await NS.postWithSafety(
            stores.api,
            {
              url: `/quests/${state.quest.id}/heartbeat`,
              body: activityHeartbeatBody(state, streamKey, false),
            },
            state,
          );
    
          const body = (response && response.body) || {};
          NS.mergeUserStatus(state.quest, body);
          const progress = NS.readProgressFromBody(body, "PLAY_ACTIVITY", state.configVersion);
          if (progress != null) {
            state.currentProgress = Math.max(
              state.currentProgress,
              Math.min(state.secondsNeeded, progress),
            );
          }
    
          if (NS.isCompletedBody(body) || (progress != null && progress >= state.secondsNeeded)) {
            let finalBody = null;
            try {
              const finalResponse = await NS.postWithSafety(
                stores.api,
                {
                  url: `/quests/${state.quest.id}/heartbeat`,
                  body: activityHeartbeatBody(state, streamKey, true),
                },
                state,
              );
              finalBody = (finalResponse && finalResponse.body) || null;
              if (finalBody) NS.mergeUserStatus(state.quest, finalBody);
            } catch (error) {
              if (error && error.name === "AbortError") throw error;
              finalBody = null;
            }
            if (finalBody) {
              const finalProgress = NS.readProgressFromBody(finalBody, "PLAY_ACTIVITY", state.configVersion);
              if (finalProgress != null) {
                state.currentProgress = Math.max(
                  state.currentProgress,
                  Math.min(state.secondsNeeded, finalProgress),
                );
              }
              if (NS.isCompletedBody(finalBody)) {
                state.completed = true;
                state.currentProgress = state.secondsNeeded;
                state.detail = `Activity progress ${state.secondsNeeded}/${state.secondsNeeded}`;
                NS.publishQuest(state);
                break;
              }
            }
          }
    
          state.detail = `Activity progress ${Math.floor(state.currentProgress)}/${state.secondsNeeded}`;
          NS.publishQuest(state);
    
          if (state.currentProgress > last) {
            last = state.currentProgress;
            stall = 0;
          } else {
            stall += 1;
          }
    
          if (stall >= 6) {
            throw new Error(
              "Activity progress stopped advancing. Join a voice channel, start the activity, then try again.",
            );
          }
    
          await NS.sleep(NS.heartbeatInterval("PLAY_ACTIVITY"));
        }
      }
    
      /* ---------- achievement quests ---------- */
    
      function numericId(value) {
        const text = value == null ? "" : String(value);
        return /^\d{5,25}$/.test(text) ? text : null;
      }
    
      function parseActivityBody(body) {
        if (typeof body === "string") {
          try {
            return JSON.parse(body);
          } catch (error) {
            return body;
          }
        }
        return body;
      }
    
      function activityResponseError(stage, response) {
        const status = Number(response && response.status) || 0;
        const body = parseActivityBody(response && response.body);
        let detail = "";
        if (body && typeof body === "object") {
          if (typeof body.message === "string" && body.message.trim()) detail = body.message.trim();
          else if (typeof body.error === "string" && body.error.trim()) detail = body.error.trim();
          else if (typeof body.code === "number" || typeof body.code === "string") detail = `code ${body.code}`;
        } else if (typeof body === "string" && body.trim()) {
          detail = body.trim().slice(0, 200);
        } else if (response && response.error) {
          detail = String(response.error);
        }
        return new Error(
          `${stage} failed${status ? ` (HTTP ${status})` : ""}${detail ? `: ${detail}` : ""}`,
        );
      }
    
      function activityErrorCode(error) {
        if (!error) return 0;
        const body = parseActivityBody(error.body);
        const candidates = [
          body && typeof body === "object" ? body.code : null,
          error.errorCode,
          error.code,
        ];
        for (const candidate of candidates) {
          const code = Number(candidate);
          if (Number.isFinite(code) && code > 0) return code;
        }
        return 0;
      }
    
      async function listOAuthGrants(api) {
        const call = NS.apiCaller(api, "get");
        if (!call) throw new Error("Discord's API client does not support GET requests.");
        const response = await call({ url: "/oauth2/tokens", rejectWithError: true });
        const body = (response && response.body) || [];
        return Array.isArray(body) ? body : [];
      }
    
      async function revokeCreatedOAuthGrants(api, appId, preGrantIds) {
        if (!preGrantIds) return;
        try {
          const grants = await listOAuthGrants(api);
          const created = grants.filter(
            (grant) =>
              grant &&
              grant.id != null &&
              grant.application &&
              String(grant.application.id) === appId &&
              !preGrantIds.has(String(grant.id)),
          );
          const deleteCall = NS.apiCaller(api, "delete");
          if (!deleteCall) return;
          for (const grant of created) {
            try {
              await deleteCall({ url: `/oauth2/tokens/${grant.id}`, rejectWithError: true });
            } catch (error) {
              console.warn("[TanCrypt Auto Quest] Could not revoke temporary OAuth grant:", error);
            }
          }
        } catch (error) {
          console.warn("[TanCrypt Auto Quest] Temporary OAuth grant cleanup failed:", error);
        }
      }
    
      function listQuestRecords(body) {
        if (Array.isArray(body)) return body;
        if (body && typeof body === "object") {
          if (Array.isArray(body.quests)) return body.quests;
          if (body.quests && typeof body.quests === "object") return Object.values(body.quests);
        }
        return [];
      }
    
      function findQuestRecord(body, questId) {
        return listQuestRecords(body).find((item) => item && String(item.id) === String(questId)) || null;
      }
    
      /* ---------- reward claiming ---------- */
    
      // Discord challenges a reward claim with its own hCaptcha widget. The modal
      // opens itself when the claim POST gets a captcha response; calling the
      // widget's execute() API lets the page's trusted hCaptcha session issue the
      // token, and Discord then retries the claim automatically. If hCaptcha serves
      // an image challenge instead of passing, stop and leave the claim to the user.
      function autoSolveClaimCaptcha(onChallenge) {
        let executed = 0;
        let lastExecuteAt = 0;
        let challengeSeen = false;
        let stopped = false;
        let widgetSeenAt = 0;
    
        const isChallengeVisible = () => {
          try {
            const frames = document.querySelectorAll("iframe");
            for (const frame of frames) {
              const src = frame.src || "";
              if (!/hcaptcha\.com/.test(src) || !/frame=challenge/.test(src)) continue;
              const rect = frame.getBoundingClientRect();
              if (rect.width > 50 && rect.height > 50 && rect.top > -100 && rect.top < window.innerHeight) {
                return true;
              }
            }
          } catch (error) {
            /* ignore */
          }
          return false;
        };
    
        const timer = setInterval(() => {
          if (stopped) return;
          try {
            if (isChallengeVisible()) {
              challengeSeen = true;
              if (typeof onChallenge === "function") {
                try {
                  onChallenge();
                } catch (error) {
                  /* ignore */
                }
              }
              return;
            }
            const host = document.querySelector("iframe[data-hcaptcha-widget-id]");
            const widgetId = host && host.getAttribute("data-hcaptcha-widget-id");
            if (!widgetId) return;
            const hcaptcha = window.hcaptcha;
            if (!hcaptcha || typeof hcaptcha.execute !== "function") return;
    
            let token = "";
            try {
              token = String(hcaptcha.getResponse(widgetId) || "");
            } catch (error) {
              token = "";
            }
            if (token) return;
    
            // Let the freshly opened widget finish initializing before asking it
            // for a passive token; on a cold page load hCaptcha's script and
            // iframe can appear a moment before the widget is ready.
            const now = Date.now();
            if (!widgetSeenAt) {
              widgetSeenAt = now;
              return;
            }
            if (now - widgetSeenAt < 700) return;
            if (executed >= 8 || now - lastExecuteAt < 2000) return;
            executed += 1;
            lastExecuteAt = now;
            try {
              const result = hcaptcha.execute(widgetId);
              if (result && typeof result.catch === "function") {
                result.catch(() => {
                  /* rejection just means the challenge needs a person */
                });
              }
            } catch (error) {
              /* ignore */
            }
          } catch (error) {
            /* ignore */
          }
        }, 300);
    
        return {
          finish() {
            if (stopped) return { executed, challengeSeen };
            stopped = true;
            clearInterval(timer);
            return { executed, challengeSeen };
          },
        };
      }
    
      NS.claimChain = Promise.resolve();
      // Quests Discord answers with "Unknown Message" on claim (broken/removed
      // records that still sit in QuestsStore) are skipped for this page session.
      const unclaimableQuestIds = new Set();
    
      function enqueueClaim(task) {
        const run = NS.claimChain.then(task, task);
        NS.claimChain = run.then(
          () => undefined,
          () => undefined,
        );
        return run;
      }
    
      function getPrimaryTaskInfo(quest) {
        const taskConfig = NS.getTaskConfig(quest);
        const tasks = (taskConfig && taskConfig.tasks) || {};
        const types = Object.keys(tasks);
        const taskType = types.find((type) => NS.AUTOMATABLE_TASKS.includes(type)) || types[0] || "";
        const taskData = (taskType && tasks[taskType]) || {};
        const target = Number(taskData.target);
        const config = NS.getConfig(quest);
        return {
          taskType,
          target: Number.isFinite(target) && target > 0 ? target : 0,
          progress: taskType ? NS.getQuestProgress(quest, taskType) : 0,
          expiresAt: NS.parseDateMs(config.expiresAt || config.expires_at),
        };
      }
    
      function markQuestClaimed(quest) {
        const state = NS.questStates.find(
          (item) => item.quest && String(item.quest.id) === String(quest.id),
        );
        if (state) {
          state.claimed = true;
          state.status = "completed";
          if (!state.detail || !/reward claimed/i.test(state.detail)) {
            state.detail = "Completed. Reward claimed.";
          }
          NS.publishQuest(state);
          return;
        }
        // Quests completed before this run aren't in the active list, so publish a
        // standalone update to show the claimed reward in the widget.
        const info = getPrimaryTaskInfo(quest);
        NS.post("QUEST_UPDATE", {
          id: quest.id,
          name: NS.getQuestName(quest),
          taskType: info.taskType,
          progress: Math.max(info.progress, info.target),
          target: info.target,
          completed: true,
          claimed: true,
          expiresAt: info.expiresAt,
          status: "completed",
          detail: "Completed. Reward claimed.",
        });
      }
    
      async function claimRewardWithAutoCaptcha(api, quest, state) {
        const questId = quest.id;
        const traffic =
          quest.trafficMetadataSealed || quest.traffic_metadata_sealed || null;
        const body = {
          platform: 0,
          location: NS.ENROLL_LOCATION_QUEST_HOME,
          is_targeted: false,
          metadata_sealed: null,
          traffic_metadata_sealed:
            typeof traffic === "string" && traffic.length > 10 ? traffic : null,
        };
    
        let reportChallenge = null;
        const challengeDetected = new Promise((resolve) => {
          reportChallenge = () => resolve({ __claimChallenge: true });
        });
        const solver = autoSolveClaimCaptcha(reportChallenge);
        try {
          let response = null;
          try {
            response = await Promise.race([
              NS.requestWithSafety(
                api,
                "post",
                { url: `/quests/${questId}/claim-reward`, body },
                state || null,
                // Let the sweep, not this call, decide whether to wait and retry
                // after a rate-limit response.
                { maxRateLimitWaits: 0 },
              ),
              NS.sleep(NS.CLAIM_TIMEOUT_MS).then(() => ({ __claimTimedOut: true })),
              challengeDetected,
            ]);
          } catch (error) {
            if (error && error.name === "AbortError") throw error;
            const info = solver.finish();
            if (NS.isAborted()) throw NS.abortError();
            const status = Number(error && (error.status || error.httpStatus)) || 0;
            const errorBody = (error && error.body) || null;
            const errorCode = Number(
              (errorBody && errorBody.code) || (error && error.errorCode) || 0,
            );
            const message = NS.describeError(error, "Could not claim reward.");
    
            if (
              info.challengeSeen ||
              (errorBody && /captcha/i.test(JSON.stringify(errorBody))) ||
              /captcha/i.test(message)
            ) {
              return { claimed: false, challenge: true };
            }
            if (status === 429) {
              return {
                claimed: false,
                rateLimited: true,
                retryAfter: Number((errorBody && errorBody.retry_after) || (error && error.retryAfter)) || 0,
              };
            }
            if (status === 403 && errorCode === 10008) {
              return { claimed: false, unclaimable: true };
            }
            return {
              claimed: false,
              failed: true,
              error: errorCode ? `${message} (code ${errorCode})` : message,
            };
          }
    
          const info = solver.finish();
          if (NS.isAborted()) throw NS.abortError();
          if (response && response.__claimChallenge) {
            return { claimed: false, challenge: true };
          }
          if (!response || response.__claimTimedOut) {
            if (info.challengeSeen) return { claimed: false, challenge: true };
            return { claimed: false, failed: true, error: "Timed out claiming reward." };
          }
    
          const responseBody = response.body || {};
          const claimedAt = responseBody.claimed_at || responseBody.claimedAt || null;
          const errors = Array.isArray(responseBody.errors) ? responseBody.errors : [];
          const status = Number(response.status) || 200;
          const success = Boolean(claimedAt) || (status >= 200 && status < 300 && errors.length === 0);
          if (success) {
            const userStatus = NS.getUserStatus(quest);
            NS.mergeUserStatus(quest, {
              claimed_at: claimedAt || new Date().toISOString(),
              completed_at:
                userStatus.completedAt || userStatus.completed_at || new Date().toISOString(),
            });
            return { claimed: true };
          }
    
          const errorText = errors
            .map((item) => (item && (item.message || item.code)) || String(item))
            .filter(Boolean)
            .join(", ");
          if (/captcha/i.test(errorText)) return { claimed: false, challenge: true };
          if (/unknown message|10008/i.test(errorText)) return { claimed: false, unclaimable: true };
          return {
            claimed: false,
            failed: true,
            error: errorText || "Discord did not confirm the reward.",
          };
        } finally {
          solver.finish();
        }
      }
    
      function claimSpacingMs() {
        return NS.effectiveTurbo()
          ? 900 + Math.random() * 500
          : 2200 + Math.random() * 900;
      }
    
      async function sweepClaimableRewards(stores) {
        const result = {
          claimed: 0,
          failed: 0,
          skipped: 0,
          challenge: false,
          rateLimited: false,
          retryAfter: 0,
          error: "",
          total: 0,
        };
        const api = stores && stores.api;
        const QuestsStore = stores && stores.QuestsStore;
        if (!NS.autoClaim || !api || !QuestsStore) return result;
    
        // Refresh statuses so rewards for quests completed earlier (or in a
        // previous session) are included in the sweep.
        try {
          const me = await NS.requestWithSafety(api, "get", { url: "/quests/@me" }, null, {
            maxRateLimitWaits: 1,
          });
          for (const record of listQuestRecords(me && me.body)) {
            const id = String((record && (record.id || (record.quest && record.quest.id))) || "");
            if (!id) continue;
            let existing = null;
            try {
              existing = QuestsStore.quests.get(id) || (QuestsStore.getQuest && QuestsStore.getQuest(id));
            } catch (error) {
              existing = null;
            }
            if (existing) NS.mergeUserStatus(existing, record);
          }
        } catch (error) {
          if (error && error.name === "AbortError") throw error;
          /* continue with whatever the store already has */
        }
    
        const claimable = NS.getClaimableQuests(QuestsStore).filter(
          (quest) => !unclaimableQuestIds.has(String(quest.id)),
        );
        result.total = claimable.length;
        for (let index = 0; index < claimable.length; index += 1) {
          if (NS.isAborted()) throw NS.abortError();
          const quest = claimable[index];
          if (NS.isQuestClaimed(quest)) continue;
          NS.publishStatus(
            "running",
            `Claiming rewards… (${index + 1}/${claimable.length})`,
          );
          let outcome = null;
          let rateLimitWaits = 0;
          for (;;) {
            outcome = await enqueueClaim(() => claimRewardWithAutoCaptcha(api, quest, null));
            if (NS.isAborted()) throw NS.abortError();
            if (!outcome || !outcome.rateLimited || rateLimitWaits >= 2) break;
            rateLimitWaits += 1;
            const retrySeconds = Math.floor(
              Math.min(120, Math.max(8, outcome.retryAfter || 5)) + Math.random() * 2,
            );
            NS.publishStatus(
              "running",
              `Discord rate-limited reward claims — waiting ${retrySeconds}s before retrying…`,
            );
            await NS.sleep(retrySeconds * 1000);
            if (NS.isAborted()) throw NS.abortError();
          }
          if (outcome && outcome.claimed) {
            result.claimed += 1;
            markQuestClaimed(quest);
          } else if (outcome && outcome.unclaimable) {
            // Discord doesn't know this quest (broken record); skip it and keep
            // claiming the rest instead of failing the whole sweep.
            result.skipped += 1;
            unclaimableQuestIds.add(String(quest.id));
            continue;
          } else if (outcome && outcome.challenge) {
            result.challenge = true;
            break;
          } else if (outcome && outcome.rateLimited) {
            result.rateLimited = true;
            result.retryAfter = outcome.retryAfter || 0;
            break;
          } else {
            result.failed += 1;
            result.error = (outcome && outcome.error) || "Discord did not confirm the reward.";
            break;
          }
          if (index < claimable.length - 1) {
            await NS.sleep(claimSpacingMs());
          }
        }
        return result;
      }
    
      function hasClaimIssue(result) {
        return Boolean(result && (result.challenge || result.rateLimited || result.failed > 0));
      }
    
      function describeClaimResult(result) {
        if (!result) return "";
        const parts = [];
        if (result.claimed > 0) {
          parts.push(`Claimed ${result.claimed} reward${result.claimed === 1 ? "" : "s"}.`);
        }
        if (result.skipped > 0) {
          parts.push(
            `${result.skipped} completed quest${result.skipped === 1 ? " is" : "s are"} not claimable (Discord has no reward record for ${result.skipped === 1 ? "it" : "them"}).`,
          );
        }
        if (result.challenge) {
          parts.push("Discord asked for an image captcha — finish the remaining claims on Quest Home.");
        } else if (result.rateLimited) {
          parts.push(
            `Discord rate-limited reward claims${result.retryAfter > 0 ? ` for ${Math.max(1, Math.ceil(result.retryAfter))}s` : ""}. Try again shortly.`,
          );
        } else if (result.failed > 0) {
          parts.push(
            `${result.failed} reward${result.failed === 1 ? "" : "s"} could not be claimed automatically${result.error ? `: ${result.error}` : "."}`,
          );
        }
        return parts.length ? ` ${parts.join(" ")}` : "";
      }
    
      async function verifyAchievementCompleted(state, api) {
        for (let attempt = 0; attempt < 6; attempt += 1) {
          if (NS.isAborted()) throw NS.abortError();
          let response = null;
          try {
            response = await NS.requestWithSafety(api, "get", { url: "/quests/@me" }, state);
          } catch (error) {
            if (error && error.name === "AbortError") throw error;
            console.warn("[TanCrypt Auto Quest] Could not verify quest status:", error);
            return false;
          }
          const record = findQuestRecord(response && response.body, state.quest.id);
          if (record) {
            NS.mergeUserStatus(state.quest, record);
            if (NS.isCompletedBody(record)) return true;
            const progress = NS.readProgressFromBody(record, "ACHIEVEMENT_IN_ACTIVITY", state.configVersion);
            if (progress != null) {
              state.currentProgress = Math.max(
                state.currentProgress,
                Math.min(state.secondsNeeded, progress),
              );
              if (NS.isCompletedBody(record)) return true;
            }
          }
          if (attempt < 5) await NS.sleep(NS.effectiveTurbo() ? 600 : 1000);
        }
        return false;
      }
    
      /* exports for other split files */
      NS.sendVideoProgress = sendVideoProgress;
      NS.runVideoQuest = runVideoQuest;
      NS.runDesktopQuest = runDesktopQuest;
      NS.getActivityStreamKey = getActivityStreamKey;
      NS.activityHeartbeatBody = activityHeartbeatBody;
      NS.runActivityQuest = runActivityQuest;
      NS.numericId = numericId;
      NS.parseActivityBody = parseActivityBody;
      NS.activityResponseError = activityResponseError;
      NS.activityErrorCode = activityErrorCode;
      NS.listOAuthGrants = listOAuthGrants;
      NS.revokeCreatedOAuthGrants = revokeCreatedOAuthGrants;
      NS.listQuestRecords = listQuestRecords;
      NS.findQuestRecord = findQuestRecord;
      NS.autoSolveClaimCaptcha = autoSolveClaimCaptcha;
      NS.unclaimableQuestIds = unclaimableQuestIds;
      NS.enqueueClaim = enqueueClaim;
      NS.getPrimaryTaskInfo = getPrimaryTaskInfo;
      NS.markQuestClaimed = markQuestClaimed;
      NS.claimRewardWithAutoCaptcha = claimRewardWithAutoCaptcha;
      NS.claimSpacingMs = claimSpacingMs;
      NS.sweepClaimableRewards = sweepClaimableRewards;
      NS.hasClaimIssue = hasClaimIssue;
      NS.describeClaimResult = describeClaimResult;
      NS.verifyAchievementCompleted = verifyAchievementCompleted;
    })();
    
    (function () {
      "use strict";
      const NS = window.__TCQEngineCurrent;
      if (!NS) return;
    
      async function completeAchievementViaActivity(state, api) {
        const appId = NS.numericId(state.applicationId);
        if (!appId) {
          throw new Error("Achievement quest is missing its application id.");
        }
    
        // Snapshot the app's existing grants first. If this fails, abort before
        // authorizing so we never create a grant we cannot later identify and revoke.
        let preGrantIds = null;
        try {
          const before = await NS.listOAuthGrants(api);
          preGrantIds = new Set(
            before
              .filter(
                (grant) =>
                  grant &&
                  grant.id != null &&
                  grant.application &&
                  String(grant.application.id) === appId,
              )
              .map((grant) => String(grant.id)),
          );
        } catch (error) {
          if (error && error.name === "AbortError") throw error;
          throw new Error(
            "Could not check your existing Discord authorizations, so the activity connection was stopped for safety.",
          );
        }
    
        let authorizationStarted = false;
        try {
          if (NS.isAborted()) throw NS.abortError();
    
          state.detail = "Authorizing with the game activity…";
          NS.publishQuest(state);
    
          // 1) OAuth2 authorization code for the activity's application.
          authorizationStarted = true;
          const authorizeResponse = await NS.requestWithSafety(
            api,
            "post",
            {
              url: "/oauth2/authorize",
              query: {
                response_type: "code",
                client_id: appId,
                scope: "identify applications.commands applications.entitlements",
              },
              body: {
                permissions: "0",
                authorize: true,
                integration_type: 1,
                location_context: { guild_id: "10000", channel_id: "10000", channel_type: 10000 },
              },
            },
            state,
          );
          if (NS.isAborted()) throw NS.abortError();
          const location = authorizeResponse && authorizeResponse.body && authorizeResponse.body.location;
          if (!location) throw new Error("Discord did not return an authorization code.");
          let authCode = null;
          try {
            authCode = new URL(location).searchParams.get("code");
          } catch (error) {
            authCode = null;
          }
          if (!authCode) throw new Error("Discord's authorization response did not include a code.");
    
          // 2) Proxy ticket used to build the activity's referrer.
          const ticketResponse = await NS.requestWithSafety(
            api,
            "post",
            { url: `/applications/${appId}/proxy-tickets`, body: {} },
            state,
          );
          if (NS.isAborted()) throw NS.abortError();
          const proxyTicket = ticketResponse && ticketResponse.body && ticketResponse.body.ticket;
          if (!proxyTicket) throw new Error("Discord did not return an activity ticket.");
    
          const referrer = `https://${appId}.discordsays.com/?instance_id=example-cl-instance&platform=desktop&discord_proxy_ticket=${encodeURIComponent(proxyTicket)}`;
    
          // 3) Exchange the OAuth code for an activity session token. The page CSP
          // blocks discordsays.com, so the extension background performs this POST.
          const authBridge = await NS.bridgeRequest({
            stage: "authorize",
            appId,
            questId: String(state.quest.id),
            code: authCode,
            referrer,
          });
          if (authBridge && authBridge.aborted) throw NS.abortError();
          if (NS.isAborted()) throw NS.abortError();
          if (!authBridge || !authBridge.ok) {
            throw NS.activityResponseError("Activity authorize", authBridge);
          }
          const authBody = NS.parseActivityBody(authBridge.body);
          const sessionToken = authBody && typeof authBody === "object" ? authBody.token : null;
          if (!sessionToken) throw new Error("The activity backend did not return a session token.");
    
          // 4) Report the target progress directly to the activity backend.
          state.detail = "Reporting achievement to the activity backend…";
          NS.publishQuest(state);
          const progressBridge = await NS.bridgeRequest({
            stage: "progress",
            appId,
            questId: String(state.quest.id),
            token: sessionToken,
            target: state.secondsNeeded,
            referrer,
          });
          if (progressBridge && progressBridge.aborted) throw NS.abortError();
          if (NS.isAborted()) throw NS.abortError();
          if (!progressBridge || !progressBridge.ok) {
            throw NS.activityResponseError("Activity progress", progressBridge);
          }
    
          // 5) Confirm Discord marked the quest complete and sync local status.
          const verified = await NS.verifyAchievementCompleted(state, api);
          if (!verified) {
            throw new Error(
              "The activity accepted the progress, but Discord has not marked the quest complete yet. Reload Quest Home to check.",
            );
          }
          state.currentProgress = state.secondsNeeded;
          state.completed = true;
          state.detail = "Completed.";
          NS.publishQuest(state);
        } catch (error) {
          if (error && error.name === "AbortError") throw error;
          const code = NS.activityErrorCode(error);
          if (code === 50165 || /50165/.test(NS.describeError(error, ""))) {
            throw new Error(
              "This activity is age-gated or unavailable on your account, so Discord will not launch it.",
            );
          }
          throw error;
        } finally {
          if (preGrantIds && authorizationStarted) {
            await NS.revokeCreatedOAuthGrants(api, appId, preGrantIds);
          }
        }
      }
    
      async function runAchievementQuest(state, stores) {
        const api = stores.api;
        if (state.secondsNeeded <= 0) {
          throw new Error("Achievement quest is missing its target progress.");
        }
    
        // Fast path: some achievement quests credit progress from a regular activity
        // heartbeat. Probe once, and only keep beating if Discord actually credited it.
        const streamKey = NS.getActivityStreamKey(stores);
        if (streamKey) {
          state.detail = "Checking the activity heartbeat…";
          NS.publishQuest(state);
          try {
            const response = await NS.postWithSafety(
              api,
              {
                url: `/quests/${state.quest.id}/heartbeat`,
                body: NS.activityHeartbeatBody(state, streamKey, false),
              },
              state,
            );
            const body = (response && response.body) || {};
            NS.mergeUserStatus(state.quest, body);
            const progress = NS.readProgressFromBody(body, "ACHIEVEMENT_IN_ACTIVITY", state.configVersion);
            if (progress != null) {
              state.currentProgress = Math.max(
                state.currentProgress,
                Math.min(state.secondsNeeded, progress),
              );
            }
            if (NS.isCompletedBody(body)) {
              state.currentProgress = state.secondsNeeded;
              state.completed = true;
            }
            NS.publishQuest(state);
    
            if (!state.completed && state.currentProgress > 0) {
              let stall = 0;
              let last = state.currentProgress;
              while (!state.completed) {
                if (NS.isAborted()) throw NS.abortError();
                state.detail = `Achievement progress ${Math.floor(state.currentProgress)}/${state.secondsNeeded}`;
                NS.publishQuest(state);
                await NS.sleep(NS.heartbeatInterval("PLAY_ACTIVITY"));
                if (NS.isAborted()) throw NS.abortError();
                const beat = await NS.postWithSafety(
                  api,
                  {
                    url: `/quests/${state.quest.id}/heartbeat`,
                    body: NS.activityHeartbeatBody(state, streamKey, false),
                  },
                  state,
                );
                const beatBody = (beat && beat.body) || {};
                NS.mergeUserStatus(state.quest, beatBody);
                const value = NS.readProgressFromBody(
                  beatBody,
                  "ACHIEVEMENT_IN_ACTIVITY",
                  state.configVersion,
                );
                if (value != null) {
                  state.currentProgress = Math.max(
                    state.currentProgress,
                    Math.min(state.secondsNeeded, value),
                  );
                }
                if (NS.isCompletedBody(beatBody)) {
                  try {
                    const finalResponse = await NS.postWithSafety(
                      api,
                      {
                        url: `/quests/${state.quest.id}/heartbeat`,
                        body: NS.activityHeartbeatBody(state, streamKey, true),
                      },
                      state,
                    );
                    const finalBody = (finalResponse && finalResponse.body) || null;
                    if (finalBody) NS.mergeUserStatus(state.quest, finalBody);
                    if (finalBody && NS.isCompletedBody(finalBody)) {
                      state.completed = true;
                      state.currentProgress = state.secondsNeeded;
                    }
                  } catch (error) {
                    if (error && error.name === "AbortError") throw error;
                  }
                  if (state.completed) break;
                }
                if (state.currentProgress > last) {
                  last = state.currentProgress;
                  stall = 0;
                } else {
                  stall += 1;
                }
                if (stall >= 3) break;
              }
              if (state.completed) {
                state.detail = "Completed.";
                NS.publishQuest(state);
                return;
              }
            } else if (state.completed) {
              state.detail = "Completed.";
              NS.publishQuest(state);
              return;
            }
          } catch (error) {
            if (error && error.name === "AbortError") throw error;
            console.info(
              "[TanCrypt Auto Quest] Achievement heartbeat probe did not credit progress; using the activity backend.",
            );
          }
        }
    
        await completeAchievementViaActivity(state, api);
      }
    
      function readStreamProgress(body, state) {
        const status = body.userStatus || body.user_status || body || {};
        if (state.configVersion === 1) {
          const value =
            status.streamProgressSeconds != null
              ? status.streamProgressSeconds
              : status.stream_progress_seconds != null
                ? status.stream_progress_seconds
                : body.streamProgressSeconds != null
                  ? body.streamProgressSeconds
                  : body.stream_progress_seconds;
          if (typeof value === "number" && Number.isFinite(value)) return value;
        }
        const generic = NS.readProgressFromBody(body, "STREAM_ON_DESKTOP", state.configVersion);
        if (generic != null) return generic;
        return null;
      }
    
      async function runStreamQuest(state, stores) {
        if (!stores.StreamerStore || !stores.Dispatcher) {
          throw new Error("Discord's stream module was not found. Reload the page and try again.");
        }
        if (!state.applicationId) {
          throw new Error("Stream quest is missing its application id.");
        }
    
        const streamerStore = stores.StreamerStore;
        const dispatcher = stores.Dispatcher;
        const original = streamerStore.getStreamerActiveStreamMetadata;
    
        state.detail = "Waiting for a stream — join a voice channel and stream your screen.";
        NS.publishQuest(state);
    
        streamerStore.getStreamerActiveStreamMetadata = () => ({
          id: state.applicationId,
          pid: Math.floor(Math.random() * 30000) + 1000,
          sourceName: null,
        });
    
        try {
          await new Promise((resolve, reject) => {
            let settled = false;
            let poll = null;
            let timeout = null;
    
            const cleanup = () => {
              if (timeout) clearTimeout(timeout);
              timeout = null;
              if (poll) clearInterval(poll);
              poll = null;
              try {
                dispatcher.unsubscribe("QUESTS_SEND_HEARTBEAT_SUCCESS", onHeartbeat);
              } catch (error) {
                /* ignore */
              }
            };
    
            const finish = (error) => {
              if (settled) return;
              settled = true;
              cleanup();
              if (error) reject(error);
              else resolve();
            };
    
            const armTimeout = (message) => {
              if (timeout) clearTimeout(timeout);
              timeout = setTimeout(() => {
                if (settled) return;
                if (state.completed) {
                  finish();
                  return;
                }
                finish(new Error(message));
              }, 90000);
            };
    
            const applyProgress = (progress, complete) => {
              if (NS.isAborted()) {
                finish(NS.abortError());
                return;
              }
              if (typeof progress !== "number" || !Number.isFinite(progress)) return;
              state.currentProgress = Math.max(
                state.currentProgress,
                Math.min(state.secondsNeeded, Math.floor(progress)),
              );
              state.detail = `Stream progress ${Math.floor(state.currentProgress)}/${state.secondsNeeded}`;
              NS.publishQuest(state);
              if (complete && state.currentProgress >= state.secondsNeeded) {
                state.completed = true;
                finish();
              }
            };
    
            const onHeartbeat = (event) => {
              try {
                if (settled) return;
                const body = (event && typeof event === "object" ? event : {}) || {};
                const eventQuestId =
                  body.quest_id != null
                    ? String(body.quest_id)
                    : body.questId != null
                      ? String(body.questId)
                      : body.id != null && body.user_status == null && body.userStatus == null
                        ? String(body.id)
                        : "";
                if (eventQuestId && eventQuestId !== String(state.quest.id)) return;
                NS.mergeUserStatus(state.quest, body);
                const eventProgress = readStreamProgress(body, state);
                const confirmed = NS.isCompletedBody(body);
                const shownProgress =
                  eventProgress != null
                    ? eventProgress
                    : NS.getQuestProgress(state.quest, state.taskType);
                if (state.currentProgress < state.secondsNeeded) {
                  armTimeout("Stream interrupted. Rejoin voice and resume streaming.");
                }
                applyProgress(shownProgress, confirmed);
              } catch (error) {
                finish(error);
              }
            };
    
            armTimeout(
              "No stream detected. Join a voice channel, start streaming your screen, then run again.",
            );
            dispatcher.subscribe("QUESTS_SEND_HEARTBEAT_SUCCESS", onHeartbeat);
    
            poll = setInterval(() => {
              if (settled) return;
              if (NS.isAborted()) {
                finish(NS.abortError());
                return;
              }
              applyProgress(NS.getQuestProgress(state.quest, state.taskType), false);
            }, 1500);
          });
        } finally {
          try {
            streamerStore.getStreamerActiveStreamMetadata = original;
          } catch (error) {
            /* ignore */
          }
        }
      }
    
      async function processState(state, stores) {
        if (NS.isAborted()) return;
    
        if (state.completed) {
          state.status = "completed";
          state.detail = NS.isQuestClaimed(state.quest)
            ? "Completed. Reward claimed."
            : "Completed — reward not claimed yet.";
          NS.publishQuest(state);
          return;
        }
    
        if (!state.supported) {
          state.status = "unsupported";
          state.detail = state.enrolled
            ? NS.unsupportedReason(state.taskType)
            : `Accept it on Quest Home first. ${NS.unsupportedReason(state.taskType)}`;
          NS.publishQuest(state);
          return;
        }
    
        if (!state.enrolled) {
          state.status = "queued";
          state.detail = "Not accepted — Discord did not let the extension enroll this quest.";
          NS.publishQuest(state);
          return;
        }
    
        state.status = "active";
        state.detail = `Running ${state.taskType}…`;
        NS.publishQuest(state);
    
        try {
          if (state.taskType === "WATCH_VIDEO" || state.taskType === "WATCH_VIDEO_ON_MOBILE") {
            await NS.runVideoQuest(state, stores.api);
          } else if (state.taskType === "PLAY_ON_DESKTOP") {
            await NS.runDesktopQuest(state, stores.api);
          } else if (state.taskType === "PLAY_ACTIVITY") {
            await NS.runActivityQuest(state, stores);
          } else if (state.taskType === "ACHIEVEMENT_IN_ACTIVITY") {
            await runAchievementQuest(state, stores);
          } else if (state.taskType === "STREAM_ON_DESKTOP") {
            await runStreamQuest(state, stores);
          } else {
            state.status = "unsupported";
            state.detail = NS.unsupportedReason(state.taskType);
            NS.publishQuest(state);
            return;
          }
    
          if (state.completed) {
            state.status = "completed";
            state.detail = NS.isQuestClaimed(state.quest)
              ? "Completed. Reward claimed."
              : "Completed — reward not claimed yet.";
          } else if (state.status !== "failed" && state.status !== "unsupported") {
            state.status = "failed";
            state.detail = "Quest did not complete.";
          }
        } catch (error) {
          if (error && error.name === "AbortError") {
            state.status = "queued";
            state.detail = "Stopped.";
            NS.publishQuest(state);
            return;
          }
          state.status = "failed";
          state.detail = NS.describeError(error, "Quest failed.");
          console.warn(`[TanCrypt Auto Quest] ${state.questName} failed:`, error);
        }
    
        NS.publishQuest(state);
      }
    
      async function runPool(items, concurrency, worker) {
        if (items.length === 0) return;
        let index = 0;
        const workers = [];
        const count = Math.max(1, Math.min(concurrency, items.length));
        for (let i = 0; i < count; i += 1) {
          workers.push(
            (async () => {
              while (index < items.length) {
                if (NS.isAborted()) return;
                const item = items[index];
                index += 1;
                await worker(item);
              }
            })(),
          );
        }
        await Promise.all(workers);
      }
    
      /* ---------- main ---------- */
    
      async function runQuestCode(webpackRequire) {
        if (NS.superseded()) return;
        try {
          window.__TANCRYPT_QUEST_ABORT = false;
          NS.rateLimited = false;
    
          NS.readStoredOptions();
    
          // Give the widget a moment to push the options it has saved.
          NS.post("ENGINE_HELLO", {});
          await NS.waitForWidgetSettings(350);
          NS.readStoredOptions();
    
          const version = window.__QUEST_VERSION || "unknown";
          if ("__QUEST_VERSION" in window) {
            try {
              delete window.__QUEST_VERSION;
            } catch (error) {
              /* ignore */
            }
          }
          console.info(
            `[TanCrypt Auto Quest] Initializing… (v${version}, ${NS.speedMode} speed, auto-accept ${NS.autoAccept ? "on" : "off"}, auto-claim ${NS.autoClaim ? "on" : "off"})`,
          );
    
          NS.publishStatus("scanning", "Scanning for quests…");
    
          // Discord populates QuestsStore asynchronously after page load. Poll
          // quickly and publish the first snapshot immediately so completed quests
          // show up right away, then let the store settle before starting work.
          const waitStartedAt = Date.now();
          let stores = NS.loadStores(webpackRequire);
          while (
            !NS.isAborted() &&
            (!stores.QuestsStore || !stores.api) &&
            Date.now() - waitStartedAt < 15000
          ) {
            await NS.sleep(80);
            stores = NS.loadStores(webpackRequire);
          }
    
          let lastStoreCount = -1;
          let storeStableSince = 0;
          let previewKey = "";
          while (
            !NS.isAborted() &&
            stores.QuestsStore &&
            stores.api &&
            Date.now() - waitStartedAt < 15000
          ) {
            const storeCount = NS.questStoreCount(stores.QuestsStore);
            if (storeCount > 0) {
              const previewEntries = NS.getQuestEntries(stores.QuestsStore);
              if (previewEntries.length > 0) {
                // Paint the first snapshot immediately, then repaint if Discord
                // adds more quests while the store finishes loading.
                const key = `${storeCount}:${previewEntries.length}`;
                if (key !== previewKey) {
                  previewKey = key;
                  NS.questStates = previewEntries.map(NS.initializeQuestState);
                  NS.publishList();
                }
              }
              if (storeCount !== lastStoreCount) {
                lastStoreCount = storeCount;
                storeStableSince = Date.now();
              } else {
                // Tiny stores can be a boot placeholder; wait a little longer.
                const settleMs = storeCount <= 3 ? 650 : 280;
                if (Date.now() - storeStableSince >= settleMs) break;
              }
            }
            await NS.sleep(75);
          }
    
          if (NS.isAborted()) {
            NS.publishStatus("idle", "Stopped by user.");
            return;
          }
    
          if (!stores.QuestsStore || !stores.api) {
            NS.publishStatus(
              "error",
              "Could not read Discord quest data. Reload the page and try again.",
            );
            return;
          }
          if (stores.apiWithDel) stores.api = stores.apiWithDel;
    
          const entries = NS.getQuestEntries(stores.QuestsStore);
          console.info(
            `[TanCrypt Auto Quest] Scan: ${NS.questStoreCount(stores.QuestsStore)} quests in store, ${entries.length} tracked (active + completed).`,
          );
          if (entries.length === 0) {
            NS.questStates = [];
            NS.publishList();
            let claimNote = "";
            let claimIssue = false;
            if (NS.autoClaim) {
              const claimResult = await NS.sweepClaimableRewards(stores);
              if (NS.isAborted()) {
                NS.publishStatus("idle", "Stopped by user.");
                return;
              }
              claimNote = NS.describeClaimResult(claimResult);
              claimIssue = NS.hasClaimIssue(claimResult);
            }
            NS.publishStatus(
              claimIssue ? "error" : "done",
              `No active quests found.${claimNote || " Check Quest Home again later."}`,
            );
            return;
          }
    
          NS.questStates = entries.map(NS.initializeQuestState);
          NS.publishList();
    
          NS.publishStatus("scanning", "Checking and accepting quests…");
    
          if (NS.autoAccept) {
            const toAccept = NS.questStates.filter(
              (state) => state.supported && !state.enrolled && !state.completed,
            );
            let acceptedCount = 0;
    
            for (const state of toAccept) {
              if (NS.isAborted()) break;
              if (state.enrolled) continue;
    
              state.detail = "Accepting quest…";
              NS.publishQuest(state);
    
              const result = await NS.enrollQuest(state, stores.api);
              if (result.ok) {
                state.enrolled = true;
                state.currentProgress = NS.getQuestProgress(state.quest, state.taskType);
                state.completed = NS.isQuestComplete(state.quest);
                state.status = state.completed ? "completed" : "queued";
                state.detail = state.completed
                  ? "Completed — reward not claimed yet."
                  : "Accepted — queued.";
                acceptedCount += 1;
              } else {
                state.status = "queued";
                state.detail = `Could not accept quest: ${result.error}`;
                NS.publishQuest(state);
                if (result.rateLimited) break;
                continue;
              }
              NS.publishQuest(state);
    
              if (!NS.isAborted() && toAccept.length > 1) {
                await NS.sleep(NS.effectiveTurbo() ? NS.jitter(200, 300) : NS.jitter(700, 1200));
              }
            }
    
            if (acceptedCount > 0) {
              console.info(`[TanCrypt Auto Quest] Accepted ${acceptedCount} quest(s).`);
            }
          }
    
          if (NS.isAborted()) {
            NS.publishStatus("idle", "Stopped by user.");
            return;
          }
    
          const pending = NS.questStates.filter((state) => state.supported && state.enrolled && !state.completed && state.status !== "failed");
          const waitingUnaccepted = NS.questStates.filter(
            (state) => state.supported && !state.enrolled && !state.completed,
          ).length;
    
          if (pending.length === 0) {
            const unsupportedCount = NS.questStates.filter((state) => state.status === "unsupported").length;
            const failedCount = NS.questStates.filter((state) => state.status === "failed").length;
            const completedCount = NS.questStates.filter((state) => state.completed).length;
            let message = "No active quests found.";
            if (unsupportedCount > 0) {
              message = `Finished. ${unsupportedCount} quest${unsupportedCount === 1 ? " needs" : "s need"} manual completion.`;
            } else if (failedCount > 0) {
              message = `${failedCount} quest${failedCount === 1 ? "" : "s"} could not be started. Check the panel for details.`;
            } else if (waitingUnaccepted > 0) {
              message = "Accept the quests on Quest Home, then run again.";
            } else if (completedCount > 0) {
              message = "All quests are complete.";
            }
            let claimNote = "";
            let claimIssue = false;
            if (NS.autoClaim) {
              NS.publishStatus("running", "Checking for unclaimed rewards…");
              const claimResult = await NS.sweepClaimableRewards(stores);
              if (NS.isAborted()) {
                NS.publishStatus("idle", "Stopped by user.");
                return;
              }
              claimNote = NS.describeClaimResult(claimResult);
              claimIssue = NS.hasClaimIssue(claimResult);
            }
            NS.publishStatus(
              failedCount > 0 || claimIssue ? "error" : "done",
              `${message}${claimNote}`,
            );
            return;
          }
    
          NS.publishStatus(
            "running",
            `Running ${pending.length} quest${pending.length === 1 ? "" : "s"}…`,
          );
    
          const turbo = NS.effectiveTurbo();
          const videoStates = pending.filter(
            (state) => state.taskType === "WATCH_VIDEO" || state.taskType === "WATCH_VIDEO_ON_MOBILE",
          );
          const heartbeatStates = pending.filter(
            (state) => state.taskType === "PLAY_ON_DESKTOP" || state.taskType === "PLAY_ACTIVITY",
          );
          const streamStates = pending.filter((state) => state.taskType === "STREAM_ON_DESKTOP");
          const achievementStates = pending.filter((state) => state.taskType === "ACHIEVEMENT_IN_ACTIVITY");
    
          // Heartbeat quests are bound by Discord's real-time clocks, so running
          // every desktop quest at once is what actually makes Turbo faster.
          const videoConcurrency = turbo ? 4 : 2;
          const heartbeatConcurrency = turbo ? 16 : 4;
          const streamConcurrency = turbo ? 4 : 2;
          // Achievement quests create and revoke OAuth grants, so run them one at a time.
          const achievementConcurrency = 1;
    
          await Promise.all([
            runPool(videoStates, videoConcurrency, (state) => processState(state, stores)),
            runPool(heartbeatStates, heartbeatConcurrency, (state) => processState(state, stores)),
            runPool(streamStates, streamConcurrency, (state) => processState(state, stores)),
            runPool(achievementStates, achievementConcurrency, (state) => processState(state, stores)),
          ]);
    
          if (NS.isAborted()) {
            for (const state of NS.questStates) {
              if (state.status === "active") {
                state.status = "queued";
                state.detail = "Stopped.";
                NS.publishQuest(state);
              }
            }
            NS.publishStatus("idle", "Stopped by user.");
            return;
          }
    
          let claimNote = "";
          let claimIssue = false;
          if (NS.autoClaim) {
            NS.publishStatus("running", "Checking for unclaimed rewards…");
            const claimResult = await NS.sweepClaimableRewards(stores);
            if (NS.isAborted()) {
              for (const state of NS.questStates) {
                if (state.status === "active") {
                  state.status = "queued";
                  state.detail = "Stopped.";
                  NS.publishQuest(state);
                }
              }
              NS.publishStatus("idle", "Stopped by user.");
              return;
            }
            claimNote = NS.describeClaimResult(claimResult);
            claimIssue = NS.hasClaimIssue(claimResult);
          }
    
          const failed = NS.questStates.filter((state) => state.status === "failed").length;
          const unsupported = NS.questStates.filter((state) => state.status === "unsupported").length;
          const suffix = NS.rateLimited ? " Safe pacing stayed on after a rate-limit warning." : "";
          let waitingSuffix =
            waitingUnaccepted > 0 ? ` ${waitingUnaccepted} quest${waitingUnaccepted === 1 ? "" : "s"} still need to be accepted.` : "";
          if (waitingUnaccepted > 0 && NS.enrollCooldownUntil > Date.now()) {
            const minutes = Math.max(1, Math.ceil((NS.enrollCooldownUntil - Date.now()) / 60000));
            waitingSuffix += ` Enrollment cooldown: try again in ${minutes} min.`;
          }
    
          if (failed > 0) {
            NS.publishStatus(
              "error",
              `${failed} quest${failed === 1 ? "" : "s"} failed. Check the panel for details.${claimNote}${suffix}`,
            );
          } else if (unsupported > 0 || waitingUnaccepted > 0) {
            NS.publishStatus(
              claimIssue ? "error" : "done",
              `Finished.${unsupported > 0 ? ` ${unsupported} quest${unsupported === 1 ? " needs" : "s need"} manual completion.` : ""}${waitingSuffix}${suffix}${claimNote}`,
            );
          } else {
            NS.publishStatus(claimIssue ? "error" : "done", `All quests are complete.${claimNote}${suffix}`);
          }
        } catch (error) {
          if (error && error.name === "AbortError") {
            NS.publishStatus("idle", "Stopped by user.");
            return;
          }
          console.error("[TanCrypt Auto Quest] Unexpected error:", error);
          NS.publishStatus(
            "error",
            NS.describeError(error, "Quest automation stopped unexpectedly."),
          );
        } finally {
          if (!NS.superseded()) {
            window.__TANCRYPT_QUEST_ACTIVE = false;
            window.__TANCRYPT_QUEST_REPUBLISH = null;
          }
        }
      }
    
      function waitForWebpack(callback, onFail) {
        const checkInterval = 100;
        const maxAttempts = 300;
        let attempts = 0;
    
        const check = () => {
          if (attempts >= maxAttempts) {
            onFail();
            return;
          }
    
          if (typeof window.webpackChunkdiscord_app === "undefined") {
            attempts += 1;
            setTimeout(check, checkInterval);
            return;
          }
    
          try {
            const originalJQuery = window.$;
            delete window.$;
    
            const webpackRequire = window.webpackChunkdiscord_app.push([
              [Symbol()],
              {},
              (require) => require,
            ]);
            window.webpackChunkdiscord_app.pop();
    
            if (originalJQuery) window.$ = originalJQuery;
    
            if (!webpackRequire || !webpackRequire.c || Object.keys(webpackRequire.c).length < 10) {
              attempts += 1;
              setTimeout(check, checkInterval);
              return;
            }
    
            callback(webpackRequire);
          } catch (error) {
            attempts += 1;
            setTimeout(check, checkInterval);
          }
        };
    
        check();
      }
    
      waitForWebpack(runQuestCode, () => {
        if (NS.superseded()) return;
        window.__TANCRYPT_QUEST_ACTIVE = false;
        window.__TANCRYPT_QUEST_REPUBLISH = null;
        NS.publishStatus("error", "Discord is still loading. Reload the page and try again.");
      });
    
      /* exports for other split files */
      NS.completeAchievementViaActivity = completeAchievementViaActivity;
      NS.runAchievementQuest = runAchievementQuest;
      NS.readStreamProgress = readStreamProgress;
      NS.runStreamQuest = runStreamQuest;
      NS.processState = processState;
      NS.runPool = runPool;
      NS.runQuestCode = runQuestCode;
      NS.waitForWebpack = waitForWebpack;
    
      window.__TCQEngineCurrent = null;
    })();
  }
})();
