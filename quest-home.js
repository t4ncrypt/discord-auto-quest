// quest-home.js — in-page widget: state, regional helpers, DOM, bridge, bootstrap.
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
  const regionalBusy = { regions: false, scan: false, enrollId: "" };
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

  function regionalCompare(a, b) {
    const ia = regionalStatusInfo(a);
    const ib = regionalStatusInfo(b);
    const rank = (info) => {
      if (!info.completed) return REGIONAL_TASKS.includes(info.taskType) ? 0 : 1;
      return info.claimed ? 4 : 3;
    };
    const ra = rank(ia);
    const rb = rank(ib);
    if (ra !== rb) return ra - rb;
    if (Boolean(ia.enrolled) !== Boolean(ib.enrolled)) return ia.enrolled ? -1 : 1;
    const ea = regionalExpiryMs(a) || Number.MAX_SAFE_INTEGER;
    const eb = regionalExpiryMs(b) || Number.MAX_SAFE_INTEGER;
    if (ea !== eb) return ea - eb;
    return regionalQuestName(a).localeCompare(regionalQuestName(b));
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
    const list = source.map((row) => Object.assign({}, row));
    if (NS.regional.country && !list.some((row) => row.id === NS.regional.country)) {
      list.push({
        id: NS.regional.country,
        name: countryLabel(NS.regional.country),
        count: 0,
        self: NS.regional.country === NS.regional.selfCountry,
      });
    }
    return list;
  }

  function effectiveRegionalCountry() {
    const list = regionalCountryList();
    if (NS.regional.country && list.some((row) => row.id === NS.regional.country)) return NS.regional.country;
    if (NS.regional.selfCountry && list.some((row) => row.id === NS.regional.selfCountry)) {
      return NS.regional.selfCountry;
    }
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
        }));
      if (regions.length) {
        NS.regional.regions = regions;
        NS.regional.regionsAt = Date.now();
      }
      if (NS.isCountryCode(response.selfCountry)) NS.regional.selfCountry = response.selfCountry;
      setRegionalStatus(regions.length ? "" : "error", regions.length ? "" : "No countries right now.");
      NS.saveRegionalCache();
      if (NS.els) NS.render();
    });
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
        const quests = available.slice(0, NS.REGIONAL_RESULTS_LIMIT);
        NS.regional.results[country] = {
          at,
          quests,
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
        NS.pruneRegional(NS.regional);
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
          setRegionalStatus("error", error);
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
      list.map((row) => `${row.id}:${row.name}`).join("|"),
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

    const rowState = [];
    if (result && Array.isArray(result.quests)) {
      for (const quest of result.quests) {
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
    if (!Array.isArray(result.quests) || result.quests.length === 0) {
      NS.els.regionResults.appendChild(el("p", "tcq-region-empty", "No active quests here."));
      return;
    }
    for (const quest of result.quests) {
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

  function scheduleAutoRun(force) {
    if (!NS.AUTO_RUN_ENABLED || !NS.isQuestPage()) return;
    // Only the focused tab auto-starts, so multiple Quest Home tabs don't
    // race each other on the same account.
    if (document.visibilityState !== "visible") return;
    const path = location.pathname || "";
    if (!force && NS.autoRunPath === path) return;
    if (NS.runState === "scanning" || NS.runState === "running" || NS.runState === "stopping") return;

    clearTimeout(NS.autoRunTimer);
    NS.autoRunTimer = setTimeout(() => {
      NS.autoRunTimer = null;
      if (!NS.isQuestPage()) return;
      if (!NS.widget || !document.contains(NS.widget)) return;
      if (NS.runState === "scanning" || NS.runState === "running" || NS.runState === "stopping") return;
      NS.autoRunPath = path;
      startRun(false);
    }, 80);
  }

  function startRun(fromRefresh) {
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
  NS.init = init;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
