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
  };

  const quests = new Map();
  const entryEls = new Map();

  let widget = null;
  let els = null;
  let expanded = true;
  let speedMode = "safe";
  let regionOpen = false;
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
    regionBtn.title = "Show regional quest info";
    regionBtn.innerHTML = ICONS.globe;
    regionBtn.appendChild(el("span", null, "Regional"));
    regionBtn.addEventListener("click", () => {
      regionOpen = !regionOpen;
      render();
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

    const region = el("div", "tcq-region");
    region.hidden = true;
    region.appendChild(el("div", "tcq-region-title", "Regional quests"));
    region.appendChild(
      el(
        "p",
        null,
        "Discord decides regional quests from your IP address. Connect a VPN in the target country, reload Quest Home, then run again. This extension cannot change your IP by itself.",
      ),
    );
    const regionReload = el("button", "tcq-btn", "Reload Quest Home");
    regionReload.type = "button";
    regionReload.addEventListener("click", () => location.reload());
    region.appendChild(regionReload);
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
      region,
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
    widget = null;
    els = null;
    dragState = null;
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

    els.region.hidden = !regionOpen;
    els.regionBtn.classList.toggle("is-active", regionOpen);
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

    paintPosition();
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.prefix !== MESSAGE_PREFIX) return;

    if (data.type === "QUEST_LIST") {
      applyList(data.data);
    } else if (data.type === "QUEST_UPDATE") {
      applyUpdate(data.data);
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

  document.addEventListener("keydown", (event) => {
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
