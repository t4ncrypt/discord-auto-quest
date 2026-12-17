// quest-home.js — split from quest-home.js (part 3/3).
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
