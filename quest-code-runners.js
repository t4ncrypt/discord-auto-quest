// quest-code-runners.js — split from quest-code.js (part 2/3).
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
