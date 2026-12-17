(function () {
  "use strict";

  if (window.__tcqQuestHomeLoaded) return;
  window.__tcqQuestHomeLoaded = true;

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

  let widget = null;
  let els = null;
  let expanded = true;
  let speedMode = "safe";
  let regionMenuOpen = false;
  let regionPanelOpen = false;
  let regionSearch = "";
  let regionMenuSig = "";
  let regional = loadRegionalCache();
  const regionalBusy = { regions: false, scan: false, enrollId: "" };
  let regionalScanSeq = 0;
  let regionalStatus = { kind: "", text: "" };
  // Real X-Super-Properties captured from Discord's own requests by collector.js.
  // Sent with regional relay calls so they match the logged-in browser client.
  let liveSuperProperties = "";
  function setLiveSuperProperties(value) {
    const cleaned = typeof value === "string" ? value.trim() : "";
    if (/^[A-Za-z0-9+/=]{20,8192}$/.test(cleaned)) liveSuperProperties = cleaned;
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
  let regionSig = "";
  let regionOptionsSig = "";
  let regionOptions = [];
  let selectedBucket = null; // null = follow the run (auto)
  let runState = "idle";
  let runMessage = "";
  let errorMessage = "";
  let lastPath = location.pathname;
  let dragState = null;
  let autoRunTimer = null;
  let autoRunPath = null;
  let reloadInProgress = false;
  // The position the user dragged the widget to. It stays the anchor when the
  // panel is expanded/collapsed, even if the larger panel is nudged inward to
  // fit the viewport, so closing returns the widget to the exact same spot.
  let savedPos = null;

  try {
    const storedPos = JSON.parse(localStorage.getItem(POSITION_KEY) || "null");
    if (storedPos && Number.isFinite(storedPos.left) && Number.isFinite(storedPos.top)) {
      savedPos = { left: storedPos.left, top: storedPos.top };
    }
  } catch (error) {
    savedPos = null;
  }

  try {
    expanded = localStorage.getItem(EXPANDED_KEY) !== "false";
  } catch (error) {
    expanded = true;
  }

  try {
    speedMode = localStorage.getItem(SPEED_KEY) === "turbo" ? "turbo" : "safe";
  } catch (error) {
    speedMode = "safe";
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
    return runState === "scanning" || runState === "running" || runState === "stopping";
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
    if (!Array.isArray(quest.features)) quest.features = [];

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
      if (Array.isArray(raw.regions)) {
        state.regions = raw.regions
          .filter((row) => row && isCountryCode(row.id))
          .map((row) => ({
            id: row.id,
            name: typeof row.name === "string" && row.name ? row.name : countryLabel(row.id),
            count: Number(row.count) || 0,
            self: Boolean(row.self),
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
            quests,
            error: typeof row.error === "string" ? row.error : "",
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
      localStorage.setItem(
        REGIONAL_CACHE_KEY,
        JSON.stringify({
          version: 1,
          savedAt: Date.now(),
          regions: regional.regions,
          regionsAt: regional.regionsAt,
          selfCountry: regional.selfCountry,
          country: regional.country,
          results: regional.results,
          accepted: regional.accepted,
        }),
      );
    } catch (error) {
      /* storage can be blocked on discord.com */
    }
  }

  function regionalCountryList() {
    const source = regional.regions.length ? regional.regions : REGIONAL_FALLBACK_COUNTRIES;
    const list = source.map((row) => Object.assign({}, row));
    if (regional.country && !list.some((row) => row.id === regional.country)) {
      list.push({
        id: regional.country,
        name: countryLabel(regional.country),
        count: 0,
        self: regional.country === regional.selfCountry,
      });
    }
    return list;
  }

  function effectiveRegionalCountry() {
    const list = regionalCountryList();
    if (regional.country && list.some((row) => row.id === regional.country)) return regional.country;
    if (regional.selfCountry && list.some((row) => row.id === regional.selfCountry)) {
      return regional.selfCountry;
    }
    return list[0] ? list[0].id : "US";
  }

  function acceptedRegionalPending() {
    return Object.values(regional.accepted).filter((entry) => entry && !entry.completed);
  }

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
      liveSuperProperties || buildRegionalSuperProperties(locale, userAgent);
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
    const featureFlag =
      Array.isArray(quest && quest.features) &&
      quest.features.some(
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
    regionalStatus = { kind: kind || "", text: text || "" };
  }

  function loadRegionalCountries(force) {
    if (regionalBusy.regions) return;
    if (!force && regional.regions.length && Date.now() - regional.regionsAt < REGIONAL_REGIONS_TTL_MS) {
      return;
    }
    regionalBusy.regions = true;
    setRegionalStatus("busy", "Loading...");
    if (els) render();
    sendRegional("/regional/regions", {}, (response) => {
      regionalBusy.regions = false;
      if (!response || !response.ok) {
        setRegionalStatus("error", (response && response.error) || "Could not load countries.");
        if (els) render();
        return;
      }
      const list = Array.isArray(response.regions) ? response.regions : [];
      const regions = list
        .filter((row) => row && isCountryCode(row.id))
        .map((row) => ({
          id: row.id,
          name: typeof row.name === "string" && row.name ? row.name : countryLabel(row.id),
          count: Number(row.count) || 0,
          self: Boolean(row.self),
        }));
      if (regions.length) {
        regional.regions = regions;
        regional.regionsAt = Date.now();
      }
      if (isCountryCode(response.selfCountry)) regional.selfCountry = response.selfCountry;
      setRegionalStatus(regions.length ? "" : "error", regions.length ? "" : "No countries right now.");
      saveRegionalCache();
      if (els) render();
    });
  }

  function scanRegional() {
    if (regionalBusy.enrollId) return;
    // Choosing another country supersedes an in-flight scan so rapid clicks
    // never leave the widget stuck on an old "Scanning..." state.
    const seq = ++regionalScanSeq;
    const country = effectiveRegionalCountry();
    const context = readRegionalContext();
    if (!context.token) {
      regionalBusy.scan = false;
      setRegionalStatus("error", "Sign in to Discord first.");
      render();
      return;
    }
    regionalBusy.scan = true;
    const name = countryLabel(country);
    setRegionalStatus("busy", `Scanning ${name}...`);
    render();
    sendRegional(
      "/regional/scan",
      Object.assign({}, context, { country, budgetMs: 45000 }),
      (response) => {
        if (seq !== regionalScanSeq) return;
        regionalBusy.scan = false;
        const at = Date.now();
        if (!response || !response.ok) {
          const error = (response && response.error) || "Regional scan failed.";
          regional.results[country] = { at, quests: [], error };
          setRegionalStatus("error", error);
          saveRegionalCache();
          render();
          return;
        }
        const quests = (Array.isArray(response.quests) ? response.quests : [])
          .map(normalizeRegionalQuest)
          .filter(Boolean)
          .filter((quest) => {
            const expiresAt = regionalExpiryMs(quest);
            return !expiresAt || expiresAt > Date.now();
          })
          .slice(0, REGIONAL_RESULTS_LIMIT);
        regional.results[country] = {
          at,
          quests,
          error: "",
          excluded: Number(response.excluded) || 0,
          gates: response.gates || null,
        };
        const excluded = Number(response.excluded) || 0;
        const gates = response.gates || {};
        if (gates.questAccessSuspendedUntil) {
          setRegionalStatus("error", "Quest access is suspended for this account.");
        } else if (gates.questEnrollmentBlockedUntil) {
          setRegionalStatus("error", "Quest enrollment is temporarily blocked.");
        } else if (quests.length) {
          setRegionalStatus(
            "ok",
            `${quests.length} quest${quests.length === 1 ? "" : "s"} found.`,
          );
        } else if (excluded > 0) {
          setRegionalStatus("ok", `No quests available (${excluded} excluded).`);
        } else {
          setRegionalStatus("", "");
        }
        pruneRegional(regional);
        saveRegionalCache();
        render();
      },
    );
  }

  function enrollRegional(quest) {
    if (!quest || !quest.id) return;
    if (regionalBusy.scan || regionalBusy.enrollId) return;
    if (regional.accepted[quest.id]) return;
    const country = effectiveRegionalCountry();
    const context = readRegionalContext();
    if (!context.token) {
      setRegionalStatus("error", "Sign in to Discord first.");
      render();
      return;
    }
    const taskType = regionalTaskType(quest);
    if (!taskType) {
      setRegionalStatus("error", "Unsupported quest.");
      render();
      return;
    }
    const name = regionalQuestName(quest);
    regionalBusy.enrollId = quest.id;
    setRegionalStatus("busy", `Accepting ${name}...`);
    render();
    sendRegional(
      "/regional/enroll",
      Object.assign({}, context, {
        country,
        questId: quest.id,
        enrollBody: buildRegionalEnrollBody(quest, taskType),
        budgetMs: 60000,
      }),
      (response) => {
        regionalBusy.enrollId = "";
        if (!response || !response.ok) {
          const error = (response && response.error) || "Regional enrollment failed.";
          setRegionalStatus("error", error);
          render();
          return;
        }
        const apiResult =
          response.result && typeof response.result === "object" ? response.result : {};
        const apiStatus =
          apiResult.user_status ||
          apiResult.userStatus ||
          (apiResult.enrolled_at || apiResult.enrolledAt ? apiResult : {}) ||
          {};
        const copy = normalizeRegionalQuest(quest);
        const status = copy.userStatus;
        const enrolledAt =
          apiStatus.enrolled_at || apiStatus.enrolledAt || new Date().toISOString();
        const completedAt = apiStatus.completed_at || apiStatus.completedAt || null;
        const claimedAt = apiStatus.claimed_at || apiStatus.claimedAt || null;
        status.enrolledAt = enrolledAt;
        if (completedAt) status.completedAt = completedAt;
        if (claimedAt) status.claimedAt = claimedAt;
        if (apiStatus.progress && typeof apiStatus.progress === "object") {
          status.progress = apiStatus.progress;
        }
        if (
          typeof apiStatus.traffic_metadata_sealed === "string" &&
          apiStatus.traffic_metadata_sealed.length > 10
        ) {
          status.traffic_metadata_sealed = apiStatus.traffic_metadata_sealed;
        }
        copy.userStatus = status;
        copy.user_status = status;
        const target = regionalTarget(copy, taskType);
        const progressValue =
          status.progress && status.progress[taskType] && Number(status.progress[taskType].value);
        regional.accepted[copy.id] = {
          id: copy.id,
          country,
          quest: copy,
          enrolledAt,
          acceptedAt: Date.now(),
          completed: Boolean(completedAt),
          progress: Number.isFinite(progressValue) ? progressValue : 0,
          target,
          taskType,
        };
        setRegionalStatus("ok", `Accepted ${name}.`);
        pruneRegional(regional);
        saveRegionalCache();
        render();
      },
    );
  }

  // Remember engine-reported progress/completion for accepted regional quests
  // so they stay visible across reloads after Discord stops returning them.
  function rememberRegionalUpdate(raw) {
    if (!raw || raw.id == null) return false;
    const entry = regional.accepted[String(raw.id)];
    if (!entry) return false;
    const before = `${entry.completed}|${entry.progress}|${entry.claimed || ""}`;
    if (typeof raw.taskType === "string" && raw.taskType) entry.taskType = raw.taskType;
    if (Number.isFinite(raw.target) && raw.target > 0) entry.target = raw.target;
    if (Number.isFinite(raw.progress)) entry.progress = Math.max(entry.progress || 0, raw.progress);
    if (raw.completed) {
      entry.completed = true;
      entry.progress = Math.max(entry.progress || 0, entry.target || 0);
      const status = entry.quest.userStatus || (entry.quest.userStatus = {});
      if (!status.completedAt) status.completedAt = new Date().toISOString();
      entry.quest.user_status = status;
    }
    if (raw.claimed) {
      entry.claimed = true;
      const status = entry.quest.userStatus || (entry.quest.userStatus = {});
      if (!status.claimedAt) status.claimedAt = new Date().toISOString();
      entry.quest.user_status = status;
    }
    return before !== `${entry.completed}|${entry.progress}|${entry.claimed || ""}`;
  }

  function runAcceptedQuests() {
    if (isBusy() || regionalBusy.scan || regionalBusy.enrollId) return;
    if (!acceptedRegionalPending().length) return;
    startRun(false);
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
    if (/invalid country|invalid quest/i.test(text)) return "Bad request.";
    return text.length > 56 ? `${text.slice(0, 53)}...` : text;
  }

  function flagIcon(country, className) {
    const code = isCountryCode(country) ? country.toLowerCase() : "";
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
    if (!isCountryCode(cc)) return;
    regional.country = cc;
    regionMenuOpen = false;
    regionPanelOpen = true;
    setRegionalStatus("busy", "Scanning...");
    saveRegionalCache();
    scanRegional();
  }

  function updateRegionMenu() {
    if (!els || !els.regionMenu) return;
    const open = regionMenuOpen && expanded;
    els.regionMenu.hidden = !open;
    els.regionBtn.classList.toggle("is-active", open);
    els.regionBtn.setAttribute("aria-expanded", String(open));
    if (!open) return;

    const rawList = regionalCountryList();
    const selected = effectiveRegionalCountry();
    const query = regionSearch.trim().toLowerCase();
    const loading = regionalBusy.regions && regional.regions.length === 0;
    const list = rawList.slice().sort((a, b) => {
      if (a.self !== b.self) return a.self ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    const rect = els.regionBtn.getBoundingClientRect();
    const menuWidth = Math.min(280, Math.max(220, window.innerWidth - 24));
    let left = rect.right - menuWidth;
    left = Math.min(Math.max(8, left), Math.max(8, window.innerWidth - menuWidth - 8));
    let top = rect.bottom + 6;
    const maxTop = window.innerHeight - 60 - 220;
    if (top > maxTop) top = Math.max(8, rect.top - 6 - Math.min(360, window.innerHeight - 24));
    els.regionMenu.style.left = `${Math.round(left)}px`;
    els.regionMenu.style.top = `${Math.round(top)}px`;
    els.regionMenu.style.width = `${menuWidth}px`;

    const sig = [
      selected,
      query,
      loading ? "1" : "0",
      list.map((row) => `${row.id}:${row.name}`).join("|"),
    ].join("~");
    if (sig === regionMenuSig) return;
    regionMenuSig = sig;

    els.regionList.textContent = "";
    if (loading) {
      els.regionMenuStatus.textContent = "Loading...";
      return;
    }
    const rows = list.filter((row) => {
      if (!query) return true;
      return row.name.toLowerCase().includes(query) || row.id.toLowerCase().includes(query);
    });
    els.regionMenuStatus.textContent = query
      ? `${rows.length} result${rows.length === 1 ? "" : "s"}`
      : `${rows.length} countries`;
    if (!rows.length) {
      els.regionList.appendChild(el("div", "tcq-region-menu-empty", "No countries found."));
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
      item.addEventListener("click", () => {
        regionSearch = "";
        if (els && els.regionSearchInput) els.regionSearchInput.value = "";
        chooseRegion(row.id);
      });
      els.regionList.appendChild(item);
    }
    if (activeItem) els.regionList.scrollTop = Math.max(0, activeItem.offsetTop - 48);
  }

  function updateRegionPanel() {
    if (!els || !els.region) return;
    const selected = effectiveRegionalCountry();
    const pending = acceptedRegionalPending();
    const acceptedTotal = Object.keys(regional.accepted).length;
    const result = regional.results[selected];
    const open =
      regionPanelOpen &&
      (Boolean(regionalStatus.text) || Boolean(result) || acceptedTotal > 0);
    els.region.hidden = !open;
    els.regionBtn.classList.toggle("has-results", open);
    if (widget) widget.classList.toggle("has-region", open);
    if (!open) {
      regionSig = "";
      return;
    }

    const headSig = selected;
    if (els.regionHeadFlag.dataset.sig !== headSig) {
      els.regionHeadFlag.dataset.sig = headSig;
      els.regionHeadFlag.textContent = "";
      els.regionHeadFlag.appendChild(flagIcon(selected, "tcq-flag"));
      els.regionTitle.textContent = countryLabel(selected);
    }

    const status = regionalStatus;
    const statusText = status.text
      ? status.kind === "error"
        ? shortRelayError(status.text)
        : status.text
      : "";
    els.regionStatus.hidden = !statusText;
    els.regionStatus.textContent = statusText;
    els.regionStatus.dataset.kind = status.kind || "";

    els.regionRun.hidden = pending.length === 0;
    els.regionRun.disabled =
      isBusy() || Boolean(regionalBusy.scan) || Boolean(regionalBusy.enrollId) || pending.length === 0;
    els.regionRun.textContent = pending.length > 0 ? `Run accepted (${pending.length})` : "Accepted done";

    const rowState = [];
    if (result && Array.isArray(result.quests)) {
      for (const quest of result.quests) {
        const accepted = regional.accepted[quest.id];
        rowState.push(
          `${quest.id}:${accepted ? (accepted.completed ? 2 : 1) : 0}:${
            regionalBusy.enrollId === quest.id ? 1 : 0
          }`,
        );
      }
    }
    const resultSig = [
      selected,
      regionPanelOpen ? "1" : "0",
      result ? result.at : "",
      result ? result.quests.length : "none",
      regionalBusy.scan ? "scan" : "",
      regionalBusy.enrollId || "",
      rowState.join(","),
    ].join("|");
    if (resultSig === regionSig) return;
    regionSig = resultSig;

    els.regionResults.textContent = "";
    if (regionalBusy.scan && (!result || !result.at)) return;
    if (!result) {
      if (!regionalStatus.text) {
        els.regionResults.appendChild(el("p", "tcq-region-empty", "No quests yet."));
      }
      return;
    }
    if (result.error && (!Array.isArray(result.quests) || result.quests.length === 0)) {
      return;
    }
    if (!Array.isArray(result.quests) || result.quests.length === 0) {
      els.regionResults.appendChild(el("p", "tcq-region-empty", "No quests found."));
      return;
    }
    for (const quest of result.quests) {
      const row = el("div", "tcq-region-row-item");
      const info = el("div", "tcq-region-quest");
      info.appendChild(el("span", "tcq-region-quest-name", regionalQuestName(quest)));
      const taskType = regionalTaskType(quest);
      const target = regionalTarget(quest, taskType);
      const bits = [TASK_LABELS[taskType] || taskType || "Quest"];
      if (target > 0) bits.push(formatDuration(target));
      const expiresAt = regionalExpiryMs(quest);
      if (expiresAt) bits.push(formatRemaining(expiresAt));
      info.appendChild(el("span", "tcq-region-quest-meta", bits.join(" · ")));
      row.appendChild(info);

      const accepted = regional.accepted[quest.id];
      const button = el("button", "tcq-btn tcq-region-accept");
      button.type = "button";
      const supported = Boolean(taskType) && REGIONAL_TASKS.includes(taskType);
      if (accepted) {
        button.textContent = accepted.completed ? "Done" : "Accepted";
        button.classList.add("is-accepted");
        button.disabled = true;
      } else if (!supported) {
        button.textContent = "Unsupported";
        button.disabled = true;
      } else if (regionalBusy.enrollId === quest.id) {
        button.textContent = "Accepting...";
        button.disabled = true;
      } else {
        button.textContent = "Accept";
        button.disabled = Boolean(regionalBusy.enrollId) || regionalBusy.scan;
        button.addEventListener("click", () => enrollRegional(quest));
      }
      row.appendChild(button);
      els.regionResults.appendChild(row);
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
    if (!widget) return null;
    const rect = widget.getBoundingClientRect();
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
    if (!widget || !savedPos) return;
    const pos = clampToViewport(savedPos.left, savedPos.top);
    if (!pos) return;
    widget.style.left = `${pos.left}px`;
    widget.style.top = `${pos.top}px`;
    widget.style.right = "auto";
  }

  function moveWidgetTo(left, top) {
    if (!widget) return;
    const pos = clampToViewport(left, top);
    if (!pos) return;
    savedPos = pos;
    widget.style.left = `${pos.left}px`;
    widget.style.top = `${pos.top}px`;
    widget.style.right = "auto";
  }

  function savePosition() {
    if (!savedPos) return;
    try {
      localStorage.setItem(POSITION_KEY, JSON.stringify(savedPos));
    } catch (error) {
      /* storage can be blocked on discord.com */
    }
  }

  function attachDrag(grip) {
    grip.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || !widget) return;
      event.preventDefault();
      const rect = widget.getBoundingClientRect();
      dragState = {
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
      if (!dragState || event.pointerId !== dragState.pointerId) return;
      moveWidgetTo(event.clientX - dragState.offsetX, event.clientY - dragState.offsetY);
    });

    const endDrag = (event) => {
      if (!dragState || (event.pointerId != null && event.pointerId !== dragState.pointerId)) return;
      dragState = null;
      savePosition();
    };

    window.addEventListener("pointerup", endDrag);
    window.addEventListener("pointercancel", endDrag);

    grip.addEventListener("dblclick", () => {
      dragState = null;
      savedPos = null;
      try {
        localStorage.removeItem(POSITION_KEY);
      } catch (error) {
        /* ignore */
      }
      if (!widget) return;
      widget.style.left = "";
      widget.style.top = "";
      widget.style.right = "";
      render();
    });
  }

  function buildWidget() {
    widget = el("div");
    widget.id = WIDGET_ID;
    widget.dataset.expanded = String(expanded);

    const header = el("div", "tcq-header");

    const grip = el("span", "tcq-grip");
    grip.title = "Drag to move · double-click to reset position";
    grip.innerHTML = ICONS.grip;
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
      ICONS.refresh,
      () => resetExtensionAndReload(),
    );
    actions.appendChild(refresh);

    const toggle = iconButton(
      "tcq-icon-btn tcq-toggle",
      "Collapse or expand (Alt+Q)",
      "",
      () => {
        expanded = !expanded;
        if (!expanded) regionMenuOpen = false;
        try {
          localStorage.setItem(EXPANDED_KEY, String(expanded));
        } catch (error) {
          /* storage can be blocked on discord.com */
        }
        render();
        if (expanded) requestState();
      },
    );
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.appendChild(el("span", "tcq-chevron"));
    actions.appendChild(toggle);
    header.appendChild(actions);

    widget.appendChild(header);

    const details = el("div", "tcq-details");

    const controls = el("div", "tcq-controls");

    const run = el("button", "tcq-btn tcq-btn-primary");
    run.type = "button";
    const runIcon = el("span", "tcq-btn-icon");
    runIcon.innerHTML = ICONS.play;
    run.appendChild(runIcon);
    const runLabel = el("span", null, "Run quests");
    run.appendChild(runLabel);
    run.addEventListener("click", () => {
      if (isBusy()) stopRun();
      else startRun(false);
    });
    controls.appendChild(run);

    const regionBtn = el("button", "tcq-btn tcq-btn-ghost");
    regionBtn.type = "button";
    regionBtn.title = "Regional quests";
    regionBtn.innerHTML = ICONS.globe;
    regionBtn.appendChild(el("span", null, "Regional"));
    regionBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      regionMenuOpen = !regionMenuOpen;
      if (regionMenuOpen) {
        regionPanelOpen = false;
        loadRegionalCountries(false);
      } else {
        regionSearch = "";
        if (els && els.regionSearchInput) els.regionSearchInput.value = "";
        regionMenuSig = "";
      }
      render();
      if (regionMenuOpen && els && els.regionSearchInput) {
        try {
          els.regionSearchInput.focus();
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
      button.addEventListener("click", () => setSpeedMode(mode));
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
    for (const bucket of BUCKETS) {
      const button = el("button", "tcq-bucket");
      button.type = "button";
      button.dataset.bucket = bucket;
      button.setAttribute("role", "tab");
      button.appendChild(el("span", "tcq-bucket-label", BUCKET_LABELS[bucket]));
      const count = el("span", "tcq-bucket-count", "0");
      button.appendChild(count);
      button.addEventListener("click", () => {
        selectedBucket = selectedBucket === bucket ? null : bucket;
        render();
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
    regionSearchWrap.innerHTML = ICONS.search;
    const regionSearchInput = el("input", "tcq-region-search-input");
    regionSearchInput.type = "search";
    regionSearchInput.placeholder = "Search countries";
    regionSearchInput.spellcheck = false;
    regionSearchInput.autocomplete = "off";
    regionSearchInput.addEventListener("input", () => {
      regionSearch = String(regionSearchInput.value || "").trim().toLowerCase();
      regionMenuSig = "";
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
    const regionClose = iconButton("tcq-icon-btn tcq-region-close", "Hide regional results", ICONS.close, () => {
      regionPanelOpen = false;
      render();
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
    empty.innerHTML = ICONS.layers;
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
    credit.href = GITHUB_URL;
    credit.target = "_blank";
    credit.rel = "noopener noreferrer";
    footerLeft.appendChild(credit);
    footer.appendChild(footerLeft);
    footer.appendChild(el("span", null, `v${extensionVersion()}`));
    details.appendChild(footer);

    widget.appendChild(details);
    document.body.appendChild(widget);

    els = {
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
    render();
  }

  function removeWidget() {
    if (widget) widget.remove();
    const strayMenus = document.querySelectorAll(".tcq-region-menu");
    for (const menu of strayMenus) menu.remove();
    widget = null;
    els = null;
    dragState = null;
    regionMenuOpen = false;
    regionMenuSig = "";
    entryEls.clear();
  }

  function ensureWidget() {
    if (!isQuestPage()) {
      removeWidget();
      return;
    }
    if (!document.body) return;
    if (widget && document.contains(widget)) return;
    buildWidget();
    requestState();
    scheduleAutoRun(false);
  }

  function normalizeQuest(raw) {
    const progress = Number(raw && raw.progress);
    const target = Number(raw && raw.target);
    const safeProgress = Number.isFinite(progress) && progress > 0 ? progress : 0;
    const safeTarget = Number.isFinite(target) && target > 0 ? target : 0;
    const completed =
      Boolean(raw && raw.completed) || (safeTarget > 0 && safeProgress >= safeTarget);

    let status = raw && raw.status;
    if (!STATUS_LABELS[status]) status = completed ? "completed" : "queued";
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
        const prevRaw = localStorage.getItem(CACHE_KEY);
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
      for (const quest of quests.values()) {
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

      localStorage.setItem(CACHE_KEY, JSON.stringify({ updatedAt: now, quests: list }));
    } catch (error) {
      /* storage can be blocked on discord.com */
    }
  }

  function applyList(list) {
    quests.clear();
    if (Array.isArray(list)) {
      for (const raw of list) {
        if (!raw || raw.id == null) continue;
        const quest = normalizeQuest(raw);
        quests.set(quest.id, quest);
      }
    }
    render();
    persistQuestCache();
  }

  function applyUpdate(raw) {
    if (!raw || raw.id == null) return;
    const quest = normalizeQuest(raw);
    quests.set(quest.id, quest);
    render();
    persistQuestCache();
  }

  function applyStatus(data) {
    if (!data || typeof data !== "object") return;
    if (["idle", "scanning", "running", "done", "error"].includes(data.state)) {
      runState = data.state;
    }
    if (typeof data.message === "string") runMessage = data.message;
    errorMessage = runState === "error" ? runMessage : "";
    render();
    persistQuestCache();
  }

  function setError(message) {
    runState = "error";
    runMessage = message || "Something went wrong.";
    errorMessage = runMessage;
    render();
  }

  function requestState() {
    try {
      window.postMessage({ prefix: MESSAGE_PREFIX, type: "REQUEST_STATE" }, "*");
    } catch (error) {
      /* ignore */
    }
  }

  function setSpeedMode(mode) {
    if (mode !== "safe" && mode !== "turbo") return;
    speedMode = mode;
    try {
      localStorage.setItem(SPEED_KEY, mode);
    } catch (error) {
      /* storage can be blocked on discord.com */
    }
    try {
      window.postMessage({ prefix: MESSAGE_PREFIX, type: "SET_SPEED", data: { mode } }, "*");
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
        { prefix: MESSAGE_PREFIX, type: "SET_SPEED", data: { mode: speedMode } },
        "*",
      );
      window.postMessage(
        { prefix: MESSAGE_PREFIX, type: "SET_REGIONAL", data: regionalEnginePayload() },
        "*",
      );
      window.postMessage(
        {
          prefix: MESSAGE_PREFIX,
          type: "SET_OPTIONS",
          data: { autoAccept: AUTO_ACCEPT_ENABLED, autoClaim: AUTO_CLAIM_ENABLED },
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
    if (reloadInProgress) return;
    reloadInProgress = true;
    clearTimeout(autoRunTimer);
    autoRunTimer = null;
    render();

    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.location.reload();
    };
    const fallback = setTimeout(() => {
      // Background could not reload the extension; rerun in this page instead.
      reloadInProgress = false;
      startRun(true);
    }, 1700);

    try {
      chrome.runtime.sendMessage({ action: "reloadExtension" }, (response) => {
        const runtimeError = chrome.runtime.lastError;
        if (runtimeError || !response || !response.ok) {
          clearTimeout(fallback);
          reloadInProgress = false;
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
      reloadInProgress = false;
      startRun(true);
    }
  }

  function scheduleAutoRun(force) {
    if (!AUTO_RUN_ENABLED || !isQuestPage()) return;
    // Only the focused tab auto-starts, so multiple Quest Home tabs don't
    // race each other on the same account.
    if (document.visibilityState !== "visible") return;
    const path = location.pathname || "";
    if (!force && autoRunPath === path) return;
    if (runState === "scanning" || runState === "running" || runState === "stopping") return;

    clearTimeout(autoRunTimer);
    autoRunTimer = setTimeout(() => {
      autoRunTimer = null;
      if (!isQuestPage()) return;
      if (!widget || !document.contains(widget)) return;
      if (runState === "scanning" || runState === "running" || runState === "stopping") return;
      autoRunPath = path;
      startRun(false);
    }, 80);
  }

  function startRun(fromRefresh) {
    if (reloadInProgress) return;
    if (runState === "scanning" || runState === "running") {
      requestState();
      if (fromRefresh) spinRefresh();
      return;
    }
    if (runState === "stopping") return;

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

    errorMessage = "";
    runState = "scanning";
    runMessage = "Scanning for quests…";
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
    if (runState !== "scanning" && runState !== "running") return;
    runState = "stopping";
    runMessage = "Stopping…";
    render();

    const postStop = () => {
      try {
        window.postMessage({ prefix: MESSAGE_PREFIX, type: "STOP" }, "*");
      } catch (error) {
        /* ignore */
      }
    };

    for (const wait of [300, 800, 1500]) {
      setTimeout(() => {
        if (runState === "stopping") postStop();
      }, wait);
    }
    setTimeout(() => {
      if (runState !== "stopping") return;
      runState = "idle";
      runMessage = "Stopped";
      errorMessage = "";
      render();
    }, 4500);
  }

  function spinRefresh() {
    if (!els || !els.refresh) return;
    els.refresh.classList.remove("is-spinning");
    void els.refresh.offsetWidth;
    els.refresh.classList.add("is-spinning");
    setTimeout(() => {
      if (els && els.refresh) els.refresh.classList.remove("is-spinning");
    }, 700);
  }

  function overallPercent() {
    let done = 0;
    let total = 0;
    for (const quest of quests.values()) {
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
    return TASK_LABELS[taskType] || taskType || "Quest";
  }

  function sortedQuests() {
    const rank = { active: 0, queued: 1, failed: 2, unsupported: 3, completed: 4 };
    return [...quests.values()].sort(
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
    for (const quest of quests.values()) counts[questBucket(quest)] += 1;
    return counts;
  }

  function activeBucket(counts) {
    if (selectedBucket && BUCKETS.includes(selectedBucket)) {
      if (counts[selectedBucket] > 0) return selectedBucket;
      selectedBucket = null;
    }
    if (counts.active > 0) return "active";
    if (counts.queued > 0) return "queued";
    if (counts.completed > 0) return "completed";
    return "active";
  }

  function createQuestEntry() {
    const entry = el("div", "tcq-entry");
    entry.dataset.status = "queued";

    const top = el("div", "tcq-entry-top");
    const name = el("span", "tcq-entry-name");
    const badge = el("span", "tcq-entry-badge", "0%");
    top.appendChild(name);
    top.appendChild(badge);
    entry.appendChild(top);

    const meta = el("div", "tcq-entry-meta");
    const task = el("span", "tcq-entry-task");
    const sep = el("span", "tcq-entry-sep", "•");
    const status = el("span", "tcq-entry-status");
    const expiry = el("span", "tcq-entry-expiry");
    expiry.hidden = true;
    const time = el("span", "tcq-entry-time");
    meta.appendChild(task);
    meta.appendChild(sep);
    meta.appendChild(status);
    meta.appendChild(expiry);
    meta.appendChild(time);
    entry.appendChild(meta);

    const detail = el("div", "tcq-entry-detail");
    detail.hidden = true;
    entry.appendChild(detail);

    const progress = el("div", "tcq-entry-progress");
    const fill = el("div", "tcq-entry-progress-fill");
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
    if (status) status.textContent = STATUS_LABELS[quest.status] || quest.status;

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
    if (!els) return;
    const seen = new Set();

    for (const quest of sortedQuests()) {
      seen.add(quest.id);
      let entry = entryEls.get(quest.id);
      if (!entry) {
        entry = createQuestEntry();
        entryEls.set(quest.id, entry);
      }
      updateQuestEntry(entry, quest);
      entry.hidden = questBucket(quest) !== bucket;
      els.list.appendChild(entry);
    }

    for (const [id, entry] of entryEls) {
      if (!seen.has(id)) {
        entry.remove();
        entryEls.delete(id);
      }
    }
  }

  function renderStatusLine(counts, bucketCount) {
    if (!els) return;
    let text = "";
    let kind = "";

    if (reloadInProgress) {
      text = "Resetting extension and rerunning quests…";
      kind = "busy";
    } else if (runState === "scanning") {
      text = "Scanning Quest Home…";
      kind = "busy";
    } else if (runState === "running") {
      text =
        runMessage ||
        (bucketCount > 0 ? `Working on ${bucketCount} quest${bucketCount === 1 ? "" : "s"}…` : "Running quests…");
      kind = "busy";
    } else if (runState === "stopping") {
      text = "Stopping…";
      kind = "busy";
    } else if (runState === "error") {
      text = errorMessage || runMessage || "Something needs attention.";
      kind = "error";
    } else if (runState === "done" && runMessage) {
      text = runMessage;
      kind = "done";
    }

    els.statusline.hidden = !text;
    els.statusText.textContent = text;
    els.statusline.dataset.kind = kind;
  }

  function render() {
    if (!widget || !els) return;

    widget.dataset.expanded = String(expanded);
    els.toggle.setAttribute("aria-expanded", String(expanded));

    const counts = bucketCounts();
    const bucket = activeBucket(counts);
    const bucketCount = counts[bucket];
    const busy = isBusy();

    let meta = "idle";
    if (reloadInProgress) {
      meta = "reloading…";
    } else if (runState === "scanning") {
      meta = "scanning…";
    } else if (runState === "running") {
      meta = `${overallPercent()}% done`;
    } else if (runState === "stopping") {
      meta = "stopping…";
    } else if (runState === "done") {
      meta = "done";
    } else if (runState === "error") {
      meta = "check";
    } else if (quests.size > 0) {
      meta = `${overallPercent()}% done`;
    }
    els.meta.textContent = meta;

    updateRegionPanel();
    updateRegionMenu();
    for (const mode of Object.keys(els.speedButtons)) {
      els.speedButtons[mode].classList.toggle("is-active", speedMode === mode);
      els.speedButtons[mode].setAttribute("aria-pressed", String(speedMode === mode));
    }

    for (const name of BUCKETS) {
      const entry = els.bucketButtons[name];
      const count = counts[name];
      entry.count.textContent = String(count);
      const selected = name === bucket;
      entry.button.classList.toggle("is-active", selected);
      entry.button.setAttribute("aria-selected", String(selected));
      entry.button.disabled = count === 0;
    }

    els.progressFill.style.width = `${overallPercent()}%`;

    renderList(bucket);

    const hasQuests = quests.size > 0;
    els.list.hidden = !hasQuests;
    els.empty.hidden = hasQuests;
    if (!hasQuests) {
      if (reloadInProgress) {
        els.emptyTitle.textContent = "Reloading extension…";
        els.emptyText.textContent = "Quests will rerun automatically in a moment.";
      } else if (runState === "scanning" || runState === "running") {
        els.emptyTitle.textContent = "Scanning for quests…";
        els.emptyText.textContent = "Reading available quests from Quest Home.";
      } else if (runState === "done" || runState === "error") {
        els.emptyTitle.textContent = "No quests found";
        els.emptyText.textContent = "Check Quest Home again later or press Run quests.";
      } else {
        els.emptyTitle.textContent = "No quests loaded yet";
        els.emptyText.textContent = "Auto-run starts on Quest Home, or press Run quests.";
      }
    }

    renderStatusLine(counts, bucketCount);

    const ctaBusy = busy && !reloadInProgress;
    els.run.disabled = runState === "stopping" || reloadInProgress;
    els.run.classList.toggle("tcq-btn-stop", ctaBusy);
    els.run.classList.toggle("tcq-btn-primary", !ctaBusy);
    els.runIcon.innerHTML = ctaBusy ? ICONS.stop : ICONS.play;
    els.runLabel.textContent = reloadInProgress
      ? "Reloading…"
      : runState === "stopping"
        ? "Stopping…"
        : ctaBusy
          ? "Stop"
          : runState === "done" || runState === "error"
            ? "Run again"
            : "Run quests";

    els.refresh.disabled = reloadInProgress;
    els.refresh.classList.toggle("is-spinning", reloadInProgress);

    updateRegionPanel();
    paintPosition();
  }

  function regionalEnginePayload() {
    pruneRegional(regional);
    return {
      accepted: Object.values(regional.accepted).map((entry) => ({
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
    if (!data || data.prefix !== MESSAGE_PREFIX) return;

    if (data.type === "QUEST_LIST") {
      applyList(data.data);
    } else if (data.type === "QUEST_UPDATE") {
      applyUpdate(data.data);
      if (rememberRegionalUpdate(data.data)) {
        saveRegionalCache();
        regionSig = "";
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
            prefix: MESSAGE_PREFIX,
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
        if (runState === "scanning" || runState === "running") {
          sendResponse({ ok: true, alreadyRunning: true });
        } else if (runState === "stopping") {
          sendResponse({ ok: false, error: "Still stopping the previous run." });
        } else {
          startRun(false);
          sendResponse({ ok: true });
        }
      } else if (message.action === "getRunStatus") {
        sendResponse({
          ok: true,
          state: runState,
          message: runMessage,
          speedMode,
          autoClaim: AUTO_CLAIM_ENABLED,
          buckets: bucketCounts(),
          quests: [...quests.values()].map((quest) => ({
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
      if (!regionMenuOpen) return;
      const target = event.target;
      if (
        els &&
        ((els.regionMenu && els.regionMenu.contains(target)) ||
          (els.regionBtn && els.regionBtn.contains(target)))
      ) {
        return;
      }
      regionMenuOpen = false;
      regionSearch = "";
      if (els && els.regionSearchInput) els.regionSearchInput.value = "";
      regionMenuSig = "";
      render();
    },
    true,
  );

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && regionMenuOpen) {
      regionMenuOpen = false;
      regionSearch = "";
      if (els && els.regionSearchInput) els.regionSearchInput.value = "";
      regionMenuSig = "";
      render();
      return;
    }
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const key = String(event.key || "").toLowerCase();
    if (key !== "q" && key !== "r") return;
    if (!widget || !document.body.contains(widget)) return;
    event.preventDefault();
    if (key === "r") {
      resetExtensionAndReload();
      return;
    }
    expanded = !expanded;
    if (!expanded) regionMenuOpen = false;
    try {
      localStorage.setItem(EXPANDED_KEY, String(expanded));
    } catch (error) {
      /* ignore */
    }
    render();
    if (expanded) requestState();
  });

  window.addEventListener("resize", paintPosition);

  function watchNavigation() {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") scheduleAutoRun(false);
    });
    setInterval(() => {
      if (location.pathname !== lastPath) {
        lastPath = location.pathname;
        if (!isQuestPage()) {
          autoRunPath = null;
          clearTimeout(autoRunTimer);
          autoRunTimer = null;
        }
        ensureWidget();
      } else if (isQuestPage() && (!widget || !document.contains(widget))) {
        ensureWidget();
      }
    }, 300);
  }

  function init() {
    ensureWidget();
    watchNavigation();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
