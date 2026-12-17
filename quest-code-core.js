// quest-code-core.js — split from quest-code.js (part 1/3).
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
