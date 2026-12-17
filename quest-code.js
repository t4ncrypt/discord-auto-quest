// quest-code.js — split from quest-code.js (part 3/3).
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
