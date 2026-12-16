(function () {
  "use strict";

  if (window.__tcqQuestHomeLoaded) return;
  window.__tcqQuestHomeLoaded = true;

  const WIDGET_ID = "tcq-widget";
  const MESSAGE_PREFIX = "DISCORD_QUEST_COMPLETER";
  const EXPANDED_KEY = "tcqWidgetExpanded";
  const SPEED_KEY = "tcqSpeedMode";
  const POSITION_KEY = "tcqWidgetPos";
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
    copy:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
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
  let runState = "idle";
  let runMessage = "";
  let errorMessage = "";
  let lastPath = location.pathname;
  let copyTimer = null;
  let dragState = null;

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

  function positionWidget(left, top) {
    if (!widget) return null;
    const rect = widget.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
    const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
    const nextLeft = Math.min(Math.max(8, left), maxLeft);
    const nextTop = Math.min(Math.max(8, top), maxTop);
    widget.style.left = `${nextLeft}px`;
    widget.style.top = `${nextTop}px`;
    widget.style.right = "auto";
    return { left: nextLeft, top: nextTop };
  }

  function applySavedPosition() {
    try {
      const saved = JSON.parse(localStorage.getItem(POSITION_KEY) || "null");
      if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
        positionWidget(saved.left, saved.top);
      }
    } catch (error) {
      /* ignore corrupt storage */
    }
  }

  function clampPosition() {
    if (!widget || !widget.style.left) return;
    const left = parseFloat(widget.style.left);
    const top = parseFloat(widget.style.top);
    if (Number.isFinite(left) && Number.isFinite(top)) positionWidget(left, top);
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
      positionWidget(event.clientX - dragState.offsetX, event.clientY - dragState.offsetY);
    });

    const endDrag = (event) => {
      if (!dragState || (event.pointerId != null && event.pointerId !== dragState.pointerId)) return;
      dragState = null;
      if (!widget) return;
      const left = parseFloat(widget.style.left);
      const top = parseFloat(widget.style.top);
      if (Number.isFinite(left) && Number.isFinite(top)) {
        try {
          localStorage.setItem(POSITION_KEY, JSON.stringify({ left, top }));
        } catch (error) {
          /* storage can be blocked on discord.com */
        }
      }
    };

    grip.addEventListener("pointerup", endDrag);
    grip.addEventListener("pointercancel", endDrag);

    grip.addEventListener("dblclick", () => {
      dragState = null;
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
    grip.title = "Drag to move · double-click to reset";
    grip.innerHTML = ICONS.grip;
    attachDrag(grip);
    header.appendChild(grip);

    const toggle = el("button", "tcq-toggle");
    toggle.type = "button";
    toggle.title = "Toggle panel (Alt+Q)";
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.addEventListener("click", () => {
      expanded = !expanded;
      try {
        localStorage.setItem(EXPANDED_KEY, String(expanded));
      } catch (error) {
        /* storage can be blocked on discord.com */
      }
      render();
      if (expanded) requestState();
    });

    const logo = el("img", "tcq-logo");
    logo.alt = "";
    logo.width = 18;
    logo.height = 18;
    try {
      logo.src = chrome.runtime.getURL("assets/logo/logo32.png");
    } catch (error) {
      /* extension context can be invalidated after a reload */
    }
    toggle.appendChild(logo);

    const title = el("span", "tcq-title", "TanCrypt Auto Quest");
    toggle.appendChild(title);

    const meta = el("span", "tcq-meta", "idle");
    toggle.appendChild(meta);

    toggle.appendChild(el("span", "tcq-chevron"));
    header.appendChild(toggle);

    const regionBtn = iconButton(
      "tcq-icon-btn tcq-region-btn",
      "Regional quests",
      ICONS.globe,
      () => {
        regionOpen = !regionOpen;
        render();
      },
    );
    header.appendChild(regionBtn);

    const refresh = iconButton(
      "tcq-icon-btn",
      "Refresh quest status",
      ICONS.refresh,
      () => startRun(true),
    );
    header.appendChild(refresh);

    widget.appendChild(header);

    const details = el("div", "tcq-details");

    const progress = el("div", "tcq-progress");
    const progressFill = el("div", "tcq-progress-fill");
    progress.appendChild(progressFill);
    details.appendChild(progress);

    const summary = el("div", "tcq-summary");
    summary.hidden = true;
    details.appendChild(summary);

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

    const speed = el("div", "tcq-speed");
    speed.title =
      "Safe (recommended): human-paced requests with automatic backoff. Turbo: instant video completion and faster heartbeat checks.";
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
    details.appendChild(speed);

    const list = el("div", "tcq-list");
    details.appendChild(list);

    const empty = el("div", "tcq-empty");
    empty.innerHTML = ICONS.layers;
    empty.appendChild(el("strong", null, "No quests loaded yet"));
    empty.appendChild(el("span", null, "Accept a quest, then press Run quests."));
    details.appendChild(empty);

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

    const copy = el("button", "tcq-btn");
    copy.type = "button";
    copy.innerHTML = ICONS.copy;
    const copyLabel = el("span", null, "Copy JSON");
    copy.appendChild(copyLabel);
    copy.addEventListener("click", () => copyJson());
    controls.appendChild(copy);

    details.appendChild(controls);

    const error = el("div", "tcq-error");
    error.hidden = true;
    const errorText = el("span", null, "");
    error.appendChild(errorText);
    details.appendChild(error);

    const footer = el("div", "tcq-footer");
    footer.appendChild(el("span", null, "Free forever · Built by"));
    const credit = el("a", null, "TanCrypt");
    credit.href = GITHUB_URL;
    credit.target = "_blank";
    credit.rel = "noopener noreferrer";
    footer.appendChild(credit);
    footer.appendChild(el("span", null, "•"));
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
      progressFill,
      summary,
      list,
      empty,
      run,
      runIcon,
      runLabel,
      copy,
      copyLabel,
      error,
      errorText,
    };

    applySavedPosition();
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
      status,
      detail: raw && typeof raw.detail === "string" ? raw.detail : "",
    };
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
  }

  function applyUpdate(raw) {
    if (!raw || raw.id == null) return;
    const quest = normalizeQuest(raw);
    quests.set(quest.id, quest);
    render();
  }

  function applyStatus(data) {
    if (!data || typeof data !== "object") return;
    if (["idle", "scanning", "running", "done", "error"].includes(data.state)) {
      runState = data.state;
    }
    if (typeof data.message === "string") runMessage = data.message;
    errorMessage = runState === "error" ? runMessage : "";
    render();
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

  function startRun(fromRefresh) {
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
      if (quest.target > 0) {
        done += Math.min(Math.max(quest.progress, 0), quest.target);
        total += quest.target;
      }
    }
    return total > 0 ? Math.round((done / total) * 100) : 0;
  }

  function questPercent(quest) {
    if (quest.target > 0) {
      return Math.min(100, Math.round((quest.progress / quest.target) * 100));
    }
    return quest.completed ? 100 : 0;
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
        (rank[b.status] != null ? rank[b.status] : 5),
    );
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
    const time = el("span", "tcq-entry-time");
    meta.appendChild(task);
    meta.appendChild(sep);
    meta.appendChild(status);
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
      badge.textContent = quest.completed
        ? "DONE"
        : quest.status === "unsupported"
          ? "N/A"
          : `${questPercent(quest)}%`;
    }

    const task = entry.querySelector(".tcq-entry-task");
    if (task) task.textContent = taskLabel(quest.taskType);

    const status = entry.querySelector(".tcq-entry-status");
    if (status) status.textContent = STATUS_LABELS[quest.status] || quest.status;

    const time = entry.querySelector(".tcq-entry-time");
    if (time) {
      if (quest.completed) {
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

  function renderList() {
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
      els.list.appendChild(entry);
    }

    for (const [id, entry] of entryEls) {
      if (!seen.has(id)) {
        entry.remove();
        entryEls.delete(id);
      }
    }
  }

  function renderSummary() {
    if (!els) return;
    const counts = { active: 0, queued: 0, completed: 0, failed: 0, unsupported: 0 };
    for (const quest of quests.values()) {
      if (counts[quest.status] != null) counts[quest.status] += 1;
    }

    const chips = [];
    for (const kind of ["active", "queued", "failed", "unsupported", "completed"]) {
      const count = counts[kind];
      if (!count) continue;
      const label = kind === "completed" ? "done" : kind === "unsupported" ? "manual" : kind;
      const chip = el("span", "tcq-chip", `${count} ${label}`);
      chip.dataset.kind = kind;
      chips.push(chip);
    }

    els.summary.replaceChildren(...chips);
    els.summary.hidden = chips.length === 0;
  }

  function render() {
    if (!widget || !els) return;

    widget.dataset.expanded = String(expanded);
    els.toggle.setAttribute("aria-expanded", String(expanded));

    let meta = "idle";
    if (runState === "scanning") {
      meta = "scanning…";
    } else if (runState === "running") {
      meta = `${overallPercent()}% done`;
    } else if (runState === "stopping") {
      meta = "stopping…";
    } else if (runState === "done") {
      meta = "done";
    } else if (runState === "error") {
      meta = "error";
    } else if (quests.size > 0) {
      meta = `${overallPercent()}%`;
    }
    els.meta.textContent = meta;

    els.region.hidden = !regionOpen;
    els.regionBtn.classList.toggle("is-active", regionOpen);
    for (const mode of Object.keys(els.speedButtons)) {
      els.speedButtons[mode].classList.toggle("is-active", speedMode === mode);
      els.speedButtons[mode].setAttribute("aria-pressed", String(speedMode === mode));
    }

    els.progressFill.style.width = `${overallPercent()}%`;

    renderList();
    renderSummary();

    els.empty.hidden = quests.size > 0;

    const busy = isBusy();
    els.run.disabled = runState === "stopping";
    els.run.classList.toggle("tcq-btn-stop", busy);
    els.run.classList.toggle("tcq-btn-primary", !busy);
    els.runIcon.innerHTML = busy ? ICONS.stop : ICONS.play;
    els.runLabel.textContent =
      runState === "stopping"
        ? "Stopping…"
        : busy
          ? "Stop"
          : runState === "done"
            ? "Run again"
            : "Run quests";

    els.error.hidden = !errorMessage;
    els.errorText.textContent = errorMessage;

    clampPosition();
  }

  function copyJson() {
    if (!els) return;

    if (quests.size === 0) {
      flashCopyLabel("No quest data");
      return;
    }

    const json = JSON.stringify([...quests.values()], null, 2);
    const finish = (ok) => flashCopyLabel(ok ? "Copied!" : "Copy failed");

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard
        .writeText(json)
        .then(() => finish(true))
        .catch(() => finish(fallbackCopy(json)));
      return;
    }
    finish(fallbackCopy(json));
  }

  function fallbackCopy(text) {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      area.style.pointerEvents = "none";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    } catch (error) {
      return false;
    }
  }

  function flashCopyLabel(text) {
    if (!els) return;
    clearTimeout(copyTimer);
    els.copyLabel.textContent = text;
    copyTimer = setTimeout(() => {
      if (els) els.copyLabel.textContent = "Copy JSON";
    }, 1500);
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
    }
  });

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
          quests: [...quests.values()].map((quest) => ({
            id: quest.id,
            name: quest.name,
            taskType: quest.taskType,
            progress: quest.progress,
            target: quest.target,
            completed: quest.completed,
            status: quest.status,
          })),
        });
      }
      return false;
    });
  } catch (error) {
    /* extension context can be invalidated after a reload */
  }

  document.addEventListener("keydown", (event) => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (String(event.key || "").toLowerCase() !== "q") return;
    if (!widget || !document.body.contains(widget)) return;
    event.preventDefault();
    expanded = !expanded;
    try {
      localStorage.setItem(EXPANDED_KEY, String(expanded));
    } catch (error) {
      /* ignore */
    }
    render();
    if (expanded) requestState();
  });

  window.addEventListener("resize", clampPosition);

  function watchNavigation() {
    setInterval(() => {
      if (location.pathname !== lastPath) {
        lastPath = location.pathname;
        ensureWidget();
      } else if (isQuestPage() && (!widget || !document.contains(widget))) {
        ensureWidget();
      }
    }, 700);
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
