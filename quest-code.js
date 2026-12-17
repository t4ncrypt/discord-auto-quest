// quest-code.js — quest engine: core/stores/enrollment, runners, achievement, stream, main loop.
// Injected into the page MAIN world by background.js before each run.
window.__QUEST_VERSION = "1.9.0";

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
