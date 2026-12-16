(function () {
  "use strict";

  const MESSAGE_PREFIX = "DISCORD_QUEST_COMPLETER";
  const SPEED_KEY = "tcqSpeedMode";

  const AUTOMATABLE_TASKS = [
    "WATCH_VIDEO",
    "WATCH_VIDEO_ON_MOBILE",
    "PLAY_ON_DESKTOP",
    "STREAM_ON_DESKTOP",
    "PLAY_ACTIVITY",
  ];

  const DETECTED_TASKS = [...AUTOMATABLE_TASKS, "ACHIEVEMENT_IN_ACTIVITY"];

  function post(type, data) {
    window.postMessage({ prefix: MESSAGE_PREFIX, type, data }, "*");
  }

  function isAborted() {
    return window.__TANCRYPT_QUEST_ABORT === true;
  }

  function abortError() {
    const error = new Error("Stopped by user.");
    error.name = "AbortError";
    return error;
  }

  if (window.__TANCRYPT_QUEST_ACTIVE) {
    if (typeof window.__TANCRYPT_QUEST_REPUBLISH === "function") {
      try {
        window.__TANCRYPT_QUEST_REPUBLISH();
      } catch (error) {
        /* ignore */
      }
    } else {
      post("QUEST_STATUS", { state: "running", message: "Quest automation is already running." });
    }
    return;
  }
  window.__TANCRYPT_QUEST_ACTIVE = true;
  window.__TANCRYPT_QUEST_ABORT = false;

  let speedMode = "safe";
  try {
    speedMode = localStorage.getItem(SPEED_KEY) === "turbo" ? "turbo" : "safe";
  } catch (error) {
    speedMode = "safe";
  }

  let rateLimited = false;
  let questStates = [];
  let lastStatus = { state: "idle", message: "" };

  function publicQuest(state) {
    return {
      id: state.quest.id,
      name: state.questName,
      taskType: state.taskType,
      progress: Math.floor(state.currentProgress || 0),
      target: state.secondsNeeded || 0,
      completed: Boolean(state.completed),
      status: state.status,
      detail: state.detail || "",
    };
  }

  function publishList() {
    post("QUEST_LIST", questStates.map(publicQuest));
  }

  function publishQuest(state) {
    post("QUEST_UPDATE", publicQuest(state));
  }

  function publishStatus(state, message) {
    lastStatus = { state, message: message || "" };
    post("QUEST_STATUS", lastStatus);
  }

  window.__TANCRYPT_QUEST_REPUBLISH = () => {
    publishList();
    if (lastStatus.state !== "idle") post("QUEST_STATUS", lastStatus);
  };

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.prefix !== MESSAGE_PREFIX) return;

    if (data.type === "REQUEST_STATE") {
      window.__TANCRYPT_QUEST_REPUBLISH();
    } else if (data.type === "SET_SPEED" && data.data) {
      const mode = data.data.mode;
      if (mode === "safe" || mode === "normal") speedMode = "safe";
      else if (mode === "turbo") speedMode = "turbo";
    } else if (data.type === "STOP") {
      window.__TANCRYPT_QUEST_ABORT = true;
    }
  });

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

  function effectiveTurbo() {
    return speedMode === "turbo" && !rateLimited;
  }

  function heartbeatInterval(taskType) {
    const turbo = effectiveTurbo();
    let base;
    let spread;
    if (taskType === "PLAY_ON_DESKTOP") {
      base = turbo ? 15000 : 30000;
      spread = turbo ? 6000 : 15000;
    } else {
      base = turbo ? 12000 : 20000;
      spread = turbo ? 5000 : 10000;
    }
    if (rateLimited) base *= 1.5;
    return jitter(base, spread);
  }

  async function postWithSafety(api, options, state) {
    let attempt = 0;
    for (;;) {
      if (isAborted()) throw abortError();

      try {
        return await api.post(options);
      } catch (error) {
        if (isAborted()) throw abortError();

        const status = Number(error && (error.status || error.httpStatus)) || 0;
        const message = String(
          (error && (error.message || (error.body && error.body.message))) || error || "",
        );
        const isNetwork = !status && /network|failed to fetch|load failed|timeout/i.test(message);

        if (status === 429) {
          rateLimited = true;
          const retryAfterRaw = Number(
            (error && error.body && error.body.retry_after) ||
              (error && error.retryAfter) ||
              5,
          );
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
          if (status >= 500) rateLimited = true;
          const wait = Math.min(60000, 3000 * Math.pow(2, attempt) + Math.random() * 1500);
          if (state) {
            state.detail = `Discord hiccup${status ? ` (${status})` : ""}. Retrying in ${Math.round(wait / 1000)}s…`;
            publishQuest(state);
          }
          await sleep(wait);
          continue;
        }

        throw error;
      }
    }
  }

  function hasMethod(value, name) {
    try {
      if (!value) return false;
      if (typeof value[name] === "function") return true;
      const proto = value.__proto__;
      return Boolean(proto) && typeof proto[name] === "function";
    } catch (error) {
      return false;
    }
  }

  function isQuestsStore(value) {
    return hasMethod(value, "getQuest");
  }

  function isChannelStore(value) {
    return (
      hasMethod(value, "getAllThreadsForParent") ||
      hasMethod(value, "getChannel") ||
      hasMethod(value, "getSortedPrivateChannels")
    );
  }

  function isGuildChannelStore(value) {
    return hasMethod(value, "getSFWDefaultChannel") || hasMethod(value, "getAllGuilds");
  }

  function isSelectedChannelStore(value) {
    return hasMethod(value, "getVoiceChannelId");
  }

  function isStreamerStore(value) {
    return hasMethod(value, "getStreamerActiveStreamMetadata");
  }

  function isDispatcher(value) {
    return (
      hasMethod(value, "subscribe") &&
      hasMethod(value, "unsubscribe") &&
      (hasMethod(value, "dispatch") || hasMethod(value, "flushWaitQueue"))
    );
  }

  function isHttpClient(value) {
    return (
      hasMethod(value, "get") &&
      hasMethod(value, "post") &&
      (hasMethod(value, "put") ||
        hasMethod(value, "patch") ||
        hasMethod(value, "delete") ||
        hasMethod(value, "del"))
    );
  }

  function loadStores(webpackRequire) {
    const stores = {
      QuestsStore: null,
      ChannelStore: null,
      GuildChannelStore: null,
      SelectedChannelStore: null,
      StreamerStore: null,
      Dispatcher: null,
      api: null,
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

      const candidates = [exports];
      if (typeof exports === "object" || typeof exports === "function") {
        let keys = [];
        try {
          keys = Object.keys(exports);
        } catch (error) {
          keys = [];
        }
        for (const key of keys) {
          if (key === "__esModule") continue;
          try {
            const value = exports[key];
            if (value && (typeof value === "object" || typeof value === "function")) {
              candidates.push(value);
            }
          } catch (error) {
            /* getters can throw while the app is booting */
          }
        }
      }

      for (const candidate of candidates) {
        if (!stores.QuestsStore && isQuestsStore(candidate)) stores.QuestsStore = candidate;
        if (!stores.ChannelStore && isChannelStore(candidate)) stores.ChannelStore = candidate;
        if (!stores.GuildChannelStore && isGuildChannelStore(candidate)) stores.GuildChannelStore = candidate;
        if (!stores.SelectedChannelStore && isSelectedChannelStore(candidate)) stores.SelectedChannelStore = candidate;
        if (!stores.StreamerStore && isStreamerStore(candidate)) stores.StreamerStore = candidate;
        if (!stores.Dispatcher && isDispatcher(candidate)) stores.Dispatcher = candidate;
        if (!stores.api && isHttpClient(candidate)) stores.api = candidate;
      }

      if (allFound()) break;
    }

    return stores;
  }

  function getConfig(quest) {
    return (quest && quest.config) || {};
  }

  function getTaskConfig(quest) {
    const config = getConfig(quest);
    return (
      config.taskConfig ||
      config.taskConfigV2 ||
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
    return messages.questName || messages.quest_name || (quest && quest.id) || "Quest";
  }

  function getQuestProgress(quest, taskType) {
    const status = getUserStatus(quest);
    const value = status.progress && status.progress[taskType] ? status.progress[taskType].value : null;
    if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, value);

    if (taskType === "STREAM_ON_DESKTOP") {
      if (typeof status.streamProgressSeconds === "number") return Math.max(0, status.streamProgressSeconds);
      if (typeof status.stream_progress_seconds === "number") return Math.max(0, status.stream_progress_seconds);
    }
    return 0;
  }

  function getActiveQuests(QuestsStore) {
    if (!QuestsStore || !QuestsStore.quests || typeof QuestsStore.quests.values !== "function") {
      return [];
    }

    const now = Date.now();
    const active = [];

    for (const quest of QuestsStore.quests.values()) {
      try {
        const config = getConfig(quest);
        const status = getUserStatus(quest);
        const expiresAt = new Date(config.expiresAt || config.expires_at || 0).getTime();

        if (Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= now) continue;
        if (status.completedAt || status.completed_at) continue;
        if (!status.enrolledAt && !status.enrolled_at) continue;

        const taskConfig = getTaskConfig(quest);
        const tasks = (taskConfig && taskConfig.tasks) || {};
        const taskType = DETECTED_TASKS.find((type) => tasks[type] != null);
        if (!taskType) continue;

        active.push({ quest, taskType });
      } catch (error) {
        console.warn("[TanCrypt Auto Quest] Could not read quest:", error);
      }
    }

    return active;
  }

  function initializeQuestState(entry) {
    const { quest, taskType } = entry;
    const taskData = getTaskData(quest, taskType) || {};
    const config = getConfig(quest);
    const target = Number(taskData.target);
    const secondsNeeded = Number.isFinite(target) && target > 0 ? target : 0;
    const currentProgress = getQuestProgress(quest, taskType);
    const completed = secondsNeeded > 0 && currentProgress >= secondsNeeded;

    return {
      quest,
      taskType,
      taskData,
      applicationId:
        (taskData.applications && taskData.applications[0] && taskData.applications[0].id) ||
        (config.application && config.application.id) ||
        quest.applicationId ||
        null,
      secondsNeeded,
      currentProgress,
      completed,
      status: completed ? "completed" : "queued",
      supported: AUTOMATABLE_TASKS.includes(taskType),
      detail: "",
      configVersion: config.configVersion || config.config_version || 1,
      questName: getQuestName(quest),
    };
  }

  function unsupportedReason(taskType) {
    if (taskType === "ACHIEVEMENT_IN_ACTIVITY") {
      return "Requires earning a real achievement in the game activity. Discord verifies it in-game, so it cannot be automated from the browser.";
    }
    return `Quest type ${taskType} is not supported yet.`;
  }

  function isVideoUnsupported(error) {
    const text = [
      error && error.message,
      error && error.body && error.body.message,
      error && error.body && error.body.code,
      error && error.discordCode,
      error && error.status,
      error && error.httpStatus,
    ]
      .filter(Boolean)
      .join(" ");
    return text.includes("260005") || /does not support video progress/i.test(text);
  }

  async function sendVideoProgress(state, api, timestamp) {
    try {
      const response = await postWithSafety(
        api,
        {
          url: `/quests/${state.quest.id}/video-progress`,
          body: { timestamp },
        },
        state,
      );

      const body = (response && response.body) || {};
      if (body.completed_at != null || body.completedAt != null) {
        state.currentProgress = state.secondsNeeded;
        state.completed = true;
        publishQuest(state);
        return true;
      }

      const serverTimestamp = Number(body.timestamp);
      if (Number.isFinite(serverTimestamp)) {
        state.currentProgress = Math.max(
          state.currentProgress,
          Math.min(state.secondsNeeded, serverTimestamp),
        );
      } else {
        state.currentProgress = Math.max(
          state.currentProgress,
          Math.min(state.secondsNeeded, timestamp),
        );
      }

      if (state.currentProgress >= state.secondsNeeded) state.completed = true;
      publishQuest(state);
      return true;
    } catch (error) {
      if (error && error.name === "AbortError") throw error;
      if (isVideoUnsupported(error)) {
        state.currentProgress = state.secondsNeeded;
        state.completed = true;
        state.detail = "Completed (this video quest does not track progress).";
        publishQuest(state);
        return true;
      }
      console.warn("[TanCrypt Auto Quest] video-progress failed:", error);
      return false;
    }
  }

  async function runVideoQuest(state, api) {
    if (state.secondsNeeded <= 0) {
      state.completed = true;
      return;
    }

    if (effectiveTurbo()) {
      state.detail = "Turbo: jumping to the end of the video…";
      publishQuest(state);
      await sendVideoProgress(state, api, state.secondsNeeded);
      if (state.completed) return;
      state.detail = "Turbo was rejected by Discord; switching to safe pacing.";
      publishQuest(state);
    }

    const realStart = Date.now() - Math.floor(state.currentProgress) * 1000;
    let lastAdvanceAt = Date.now();

    while (!state.completed) {
      if (isAborted()) throw abortError();

      const elapsed = Math.floor((Date.now() - realStart) / 1000) + 8;
      const next = Math.min(state.secondsNeeded, Math.floor(state.currentProgress) + 8);

      if (elapsed >= next && next > state.currentProgress) {
        const before = state.currentProgress;
        await sendVideoProgress(state, api, next);
        if (state.completed) break;
        if (state.currentProgress > before) lastAdvanceAt = Date.now();
      }

      if (Date.now() - lastAdvanceAt > 90000) {
        throw new Error("Video progress stopped advancing. Reload the page and try again.");
      }

      await sleep(jitter(effectiveTurbo() ? 500 : 1200, 600));
    }

    if (!state.completed) {
      await sendVideoProgress(state, api, state.secondsNeeded);
    }
  }

  async function runDesktopQuest(state, api) {
    if (!state.applicationId) {
      throw new Error("Desktop quest is missing its application id.");
    }

    let stall = 0;
    let last = state.currentProgress;

    while (!state.completed) {
      if (isAborted()) throw abortError();

      const response = await postWithSafety(
        api,
        {
          url: `/quests/${state.quest.id}/heartbeat`,
          body: { application_id: state.applicationId, terminal: false },
        },
        state,
      );

      const body = (response && response.body) || {};
      const status = body.user_status || body;
      const progress =
        status.progress && status.progress.PLAY_ON_DESKTOP
          ? status.progress.PLAY_ON_DESKTOP.value
          : null;

      if (typeof progress === "number" && Number.isFinite(progress)) {
        state.currentProgress = Math.max(state.currentProgress, Math.floor(progress));
      }

      publishQuest(state);

      if (
        status.completed_at != null ||
        status.completedAt != null ||
        state.currentProgress >= state.secondsNeeded
      ) {
        state.completed = true;
        await postWithSafety(
          api,
          {
            url: `/quests/${state.quest.id}/heartbeat`,
            body: { application_id: state.applicationId, terminal: true },
          },
          state,
        ).catch(() => {});
        break;
      }

      if (state.currentProgress > last) {
        last = state.currentProgress;
        stall = 0;
      } else {
        stall += 1;
      }

      if (stall >= 4) {
        throw new Error("Desktop progress stopped advancing. Keep Discord open and try again.");
      }

      await sleep(heartbeatInterval("PLAY_ON_DESKTOP"));
    }
  }

  function getVoiceChannelId(stores) {
    const read = (store, method) => {
      try {
        return store && typeof store[method] === "function" ? store[method]() : null;
      } catch (error) {
        return null;
      }
    };

    const channelId =
      read(stores.SelectedChannelStore, "getVoiceChannelId") ||
      read(stores.ChannelStore, "getVoiceChannelId");

    if (channelId) return channelId;

    const privateChannels = read(stores.ChannelStore, "getSortedPrivateChannels");
    if (Array.isArray(privateChannels) && privateChannels[0] && privateChannels[0].id) {
      return privateChannels[0].id;
    }

    const guilds = read(stores.GuildChannelStore, "getAllGuilds");
    if (guilds && typeof guilds === "object") {
      for (const guild of Object.values(guilds)) {
        const voice = guild && guild.VOCAL && guild.VOCAL[0];
        const id = voice && ((voice.channel && voice.channel.id) || voice.channelId || voice.id);
        if (id) return id;
      }
    }

    return null;
  }

  async function runActivityQuest(state, stores) {
    const channelId = getVoiceChannelId(stores);
    if (!channelId) {
      throw new Error("Join a voice channel first, then run this quest again.");
    }

    const streamKey = `call:${channelId}:1`;
    let stall = 0;
    let last = state.currentProgress;

    while (!state.completed) {
      if (isAborted()) throw abortError();

      const response = await postWithSafety(
        stores.api,
        {
          url: `/quests/${state.quest.id}/heartbeat`,
          body: { stream_key: streamKey, terminal: false },
        },
        state,
      );

      const body = (response && response.body) || {};
      const status = body.user_status || body;
      const progress =
        status.progress && status.progress.PLAY_ACTIVITY
          ? status.progress.PLAY_ACTIVITY.value
          : null;

      if (typeof progress === "number" && Number.isFinite(progress)) {
        state.currentProgress = Math.max(state.currentProgress, Math.floor(progress));
      }

      publishQuest(state);

      if (
        status.completed_at != null ||
        status.completedAt != null ||
        state.currentProgress >= state.secondsNeeded
      ) {
        state.completed = true;
        await postWithSafety(
          stores.api,
          {
            url: `/quests/${state.quest.id}/heartbeat`,
            body: { stream_key: streamKey, terminal: true },
          },
          state,
        ).catch(() => {});
        break;
      }

      if (state.currentProgress > last) {
        last = state.currentProgress;
        stall = 0;
      } else {
        stall += 1;
      }

      if (stall >= 5) {
        throw new Error(
          "Activity progress stopped advancing. Join a voice channel, start the activity, then try again.",
        );
      }

      await sleep(heartbeatInterval("PLAY_ACTIVITY"));
    }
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
    publishQuest(state);

    streamerStore.getStreamerActiveStreamMetadata = () => ({
      id: state.applicationId,
      pid: Math.floor(Math.random() * 30000) + 1000,
      sourceName: null,
    });

    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        let poll = null;

        const cleanup = () => {
          clearTimeout(timeout);
          if (poll) clearInterval(poll);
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

        const applyProgress = (progress) => {
          if (isAborted()) {
            finish(abortError());
            return;
          }
          if (typeof progress !== "number" || !Number.isFinite(progress)) return;
          state.currentProgress = Math.max(state.currentProgress, Math.floor(progress));
          publishQuest(state);
          if (state.currentProgress >= state.secondsNeeded) {
            state.completed = true;
            finish();
          }
        };

        const onHeartbeat = (event) => {
          try {
            const status = (event && (event.userStatus || event.user_status)) || event || {};
            const progress =
              state.configVersion === 1
                ? status.streamProgressSeconds
                : status.progress && status.progress.STREAM_ON_DESKTOP
                  ? status.progress.STREAM_ON_DESKTOP.value
                  : null;
            applyProgress(progress);
          } catch (error) {
            finish(error);
          }
        };

        const timeout = setTimeout(() => {
          finish(
            new Error(
              "Stream not detected. Join a voice channel, start streaming your screen, then run again.",
            ),
          );
        }, 90000);

        dispatcher.subscribe("QUESTS_SEND_HEARTBEAT_SUCCESS", onHeartbeat);

        poll = setInterval(() => {
          if (settled) return;
          if (isAborted()) {
            finish(abortError());
            return;
          }
          applyProgress(getQuestProgress(state.quest, state.taskType));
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

  async function runQuestCode(webpackRequire) {
    try {
      window.__TANCRYPT_QUEST_ABORT = false;
      rateLimited = false;

      const version = window.__QUEST_VERSION || "unknown";
      if ("__QUEST_VERSION" in window) {
        try {
          delete window.__QUEST_VERSION;
        } catch (error) {
          /* ignore */
        }
      }
      console.info(`[TanCrypt Auto Quest] Initializing… (v${version}, ${speedMode} speed)`);

      publishStatus("scanning", "Scanning for active quests…");

      const stores = loadStores(webpackRequire);
      if (!stores.QuestsStore || !stores.api) {
        publishStatus(
          "error",
          "Could not read Discord quest data. Reload the page and try again.",
        );
        return;
      }

      const activeQuests = getActiveQuests(stores.QuestsStore);
      if (activeQuests.length === 0) {
        questStates = [];
        publishList();
        publishStatus("done", "No active quests found. Accept a quest first.");
        return;
      }

      questStates = activeQuests.map(initializeQuestState);
      publishList();

      const runnable = questStates.filter((state) => state.supported && !state.completed);
      if (runnable.length === 0) {
        publishStatus("done", "No runnable quests found.");
        return;
      }

      publishStatus(
        "running",
        `Running ${runnable.length} quest${runnable.length === 1 ? "" : "s"}…`,
      );

      for (const state of questStates) {
        if (isAborted()) break;

        if (state.completed) {
          state.status = "completed";
          state.detail = "Already completed.";
          publishQuest(state);
          continue;
        }

        if (!state.supported) {
          state.status = "unsupported";
          state.detail = unsupportedReason(state.taskType);
          publishQuest(state);
          continue;
        }

        state.status = "active";
        state.detail = `Running ${state.taskType}…`;
        publishQuest(state);

        try {
          if (state.taskType === "WATCH_VIDEO" || state.taskType === "WATCH_VIDEO_ON_MOBILE") {
            await runVideoQuest(state, stores.api);
          } else if (state.taskType === "PLAY_ON_DESKTOP") {
            await runDesktopQuest(state, stores.api);
          } else if (state.taskType === "PLAY_ACTIVITY") {
            await runActivityQuest(state, stores);
          } else if (state.taskType === "STREAM_ON_DESKTOP") {
            await runStreamQuest(state, stores);
          } else {
            state.status = "unsupported";
            state.detail = unsupportedReason(state.taskType);
            publishQuest(state);
            continue;
          }

          if (state.completed) {
            state.status = "completed";
            state.detail = "Completed.";
          } else if (state.status !== "failed" && state.status !== "unsupported") {
            state.status = "failed";
            state.detail = "Quest did not complete.";
          }
        } catch (error) {
          if (error && error.name === "AbortError") {
            state.status = "queued";
            state.detail = "Stopped.";
            publishQuest(state);
            break;
          }
          state.status = "failed";
          state.detail = (error && error.message) || String(error);
          console.warn(`[TanCrypt Auto Quest] ${state.questName} failed:`, error);
        }

        publishQuest(state);

        if (isAborted()) break;

        const pause = effectiveTurbo() ? jitter(500, 500) : jitter(1500, 1800);
        await sleep(pause);
      }

      if (isAborted()) {
        for (const state of questStates) {
          if (state.status === "active") {
            state.status = "queued";
            state.detail = "Stopped.";
            publishQuest(state);
          }
        }
        publishStatus("idle", "Stopped by user.");
        return;
      }

      const failed = questStates.filter((state) => state.status === "failed").length;
      const unsupported = questStates.filter((state) => state.status === "unsupported").length;
      const suffix = rateLimited ? " Safe pacing stayed on after a rate-limit warning." : "";

      if (failed > 0) {
        publishStatus(
          "error",
          `${failed} quest${failed === 1 ? "" : "s"} failed. Check the panel for details.${suffix}`,
        );
      } else if (unsupported > 0) {
        publishStatus(
          "done",
          `Finished. ${unsupported} quest${unsupported === 1 ? " needs" : "s need"} manual completion.${suffix}`,
        );
      } else {
        publishStatus("done", `All quests are complete.${suffix}`);
      }
    } catch (error) {
      if (error && error.name === "AbortError") {
        publishStatus("idle", "Stopped by user.");
        return;
      }
      console.error("[TanCrypt Auto Quest] Unexpected error:", error);
      publishStatus(
        "error",
        (error && error.message) || "Quest automation stopped unexpectedly.",
      );
    } finally {
      window.__TANCRYPT_QUEST_ACTIVE = false;
      window.__TANCRYPT_QUEST_REPUBLISH = null;
    }
  }

  function waitForWebpack(callback, onFail) {
    const checkInterval = 100;
    const maxAttempts = 100;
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
    window.__TANCRYPT_QUEST_ACTIVE = false;
    window.__TANCRYPT_QUEST_REPUBLISH = null;
    publishStatus("error", "Discord is still loading. Reload the page and try again.");
  });
})();
