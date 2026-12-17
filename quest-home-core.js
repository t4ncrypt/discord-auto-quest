// quest-home-core.js — split from quest-home.js (part 1/3).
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
