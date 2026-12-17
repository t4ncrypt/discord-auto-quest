(() => {
  "use strict";

  const DISCORD_TAB_PATTERNS = [
    "https://discord.com/*",
    "https://canary.discord.com/*",
    "https://ptb.discord.com/*",
  ];

  const QUEST_HOME_URL = "https://discord.com/quest-home";
  const POLL_INTERVAL_MS = 1500;

  const STATE_LABELS = {
    idle: "Idle",
    scanning: "Scanning",
    running: "Running",
    stopping: "Stopping",
    done: "Done",
    error: "Error",
  };

  const STATUS_ORDER = {
    active: 0,
    queued: 1,
    failed: 2,
    unsupported: 3,
    completed: 4,
  };

  const $ = (id) => document.getElementById(id);

  const checkingView = $("checking-view");
  const noDiscordView = $("no-discord");
  const appContent = $("app-content");
  const versionTag = $("versionTag");
  const activeHost = $("activeHost");
  const btnRefresh = $("btnRefresh");
  const refreshIcon = btnRefresh.querySelector(".refresh-icon");
  const btnOpenDiscord = $("btnOpenDiscord");
  const openDiscordBtn = $("open-discord");
  const btnFocusTab = $("btnFocusTab");
  const btnRunQuests = $("btnRunQuests");
  const runBtnLabel = $("runBtnLabel");
  const runStatusState = $("runStatusState");
  const runStatusMessage = $("runStatusMessage");
  const speedChip = $("speedChip");
  const miniList = $("miniList");
  const miniEmpty = $("miniEmpty");

  let activeTabId = null;
  let activeWindowId = null;
  let activeUrl = "";
  let refreshSeq = 0;
  let statusTimer = null;
  let latestStatus = null;

  function getVersion() {
    try {
      return chrome.runtime.getManifest().version || "0.0.0";
    } catch (error) {
      return "0.0.0";
    }
  }

  function isQuestUrl(url) {
    if (!url) return false;
    try {
      const parsed = new URL(url);
      const path = parsed.pathname || "";
      return path.includes("/quest-home") || path === "/quests" || path.startsWith("/quests/");
    } catch (error) {
      return false;
    }
  }

  function hostOf(url) {
    try {
      return new URL(url).host || "discord.com";
    } catch (error) {
      return "discord.com";
    }
  }

  function questHomeUrlFor(tab) {
    const host = hostOf(tab && tab.url);
    if (host === "canary.discord.com" || host === "ptb.discord.com") {
      return `https://${host}/quest-home`;
    }
    return QUEST_HOME_URL;
  }

  function findDiscordTab() {
    return new Promise((resolve) => {
      const finish = (tab) => resolve(tab || null);

      try {
        chrome.tabs.query(
          {
            url: DISCORD_TAB_PATTERNS,
            active: true,
            currentWindow: true,
          },
          (activeTabs) => {
            if (chrome.runtime.lastError) {
              finish(null);
              return;
            }
            const activeTab = activeTabs && activeTabs[0];
            if (activeTab) {
              finish(activeTab);
              return;
            }
            chrome.tabs.query({ url: DISCORD_TAB_PATTERNS }, (tabs) => {
              if (chrome.runtime.lastError || !tabs || tabs.length === 0) {
                finish(null);
                return;
              }
              const questTab = tabs.find((tab) => isQuestUrl(tab.url));
              finish(questTab || tabs[0]);
            });
          },
        );
      } catch (error) {
        finish(null);
      }
    });
  }

  function sendTabMessage(tabId, message) {
    return new Promise((resolve) => {
      try {
        chrome.tabs.sendMessage(tabId, message, (response) => {
          const error = chrome.runtime.lastError;
          if (error) {
            resolve({ ok: false, error: error.message || String(error) });
            return;
          }
          resolve(response || { ok: false, error: "No response from page." });
        });
      } catch (error) {
        resolve({ ok: false, error: error && error.message ? error.message : String(error) });
      }
    });
  }

  function focusTab(tabId, windowId) {
    return new Promise((resolve) => {
      try {
        if (windowId != null) {
          chrome.windows.update(windowId, { focused: true }, () => {
            void chrome.runtime.lastError;
            chrome.tabs.update(tabId, { active: true }, () => {
              void chrome.runtime.lastError;
              resolve();
            });
          });
        } else {
          chrome.tabs.update(tabId, { active: true }, () => {
            void chrome.runtime.lastError;
            resolve();
          });
        }
      } catch (error) {
        resolve();
      }
    });
  }

  async function openQuestHome() {
    const existing = await findDiscordTab();
    if (existing && isQuestUrl(existing.url)) {
      await focusTab(existing.id, existing.windowId);
      window.close();
      return;
    }
    try {
      const created = await chrome.tabs.create({ url: QUEST_HOME_URL });
      if (created && created.windowId != null) {
        chrome.windows.update(created.windowId, { focused: true }, () => void chrome.runtime.lastError);
      }
      window.close();
    } catch (error) {
      /* ignore */
    }
  }

  function spinRefreshIcon() {
    refreshIcon.classList.remove("spinning");
    void refreshIcon.offsetWidth;
    refreshIcon.classList.add("spinning");
    setTimeout(() => refreshIcon.classList.remove("spinning"), 600);
  }

  function showView(view) {
    checkingView.hidden = view !== "checking";
    noDiscordView.hidden = view !== "no-discord";
    appContent.hidden = view !== "app";
  }

  function stopPolling() {
    if (statusTimer != null) {
      clearInterval(statusTimer);
      statusTimer = null;
    }
  }

  function startPolling() {
    stopPolling();
    statusTimer = setInterval(() => {
      refreshStatusOnly();
    }, POLL_INTERVAL_MS);
  }

  function renderMiniList(quests) {
    if (!Array.isArray(quests) || quests.length === 0) {
      miniList.hidden = true;
      miniList.replaceChildren();
      miniEmpty.hidden = false;
      const state = latestStatus && latestStatus.state;
      miniEmpty.textContent =
        state === "done"
          ? "No active quests found. Accept a quest first."
          : "No quest data yet. Press Run quests.";
      return;
    }

    const sorted = [...quests].sort(
      (a, b) =>
        (STATUS_ORDER[a.status] != null ? STATUS_ORDER[a.status] : 5) -
        (STATUS_ORDER[b.status] != null ? STATUS_ORDER[b.status] : 5),
    );

    const rows = sorted.slice(0, 12).map((quest) => {
      const row = document.createElement("div");
      row.className = "mini-row";

      const name = document.createElement("span");
      name.className = "mini-name";
      name.textContent = quest.name || "Quest";
      name.title = quest.name || "Quest";

      const status = document.createElement("span");
      status.className = "mini-status";
      status.dataset.status = quest.status || "queued";

      if (quest.completed || quest.status === "completed") {
        status.textContent = quest.claimed ? "claimed" : "done";
      } else if (quest.status === "active" && Number(quest.target) > 0) {
        status.textContent = `${Math.floor(Number(quest.progress) || 0)}/${Math.floor(Number(quest.target))}`;
      } else if (quest.status === "unsupported") {
        status.textContent = "manual";
      } else {
        status.textContent = quest.status || "queued";
      }

      row.appendChild(name);
      row.appendChild(status);
      return row;
    });

    miniList.replaceChildren(...rows);
    miniList.hidden = false;
    miniEmpty.hidden = true;
  }

  function applyStatus(status) {
    latestStatus = status;

    if (!status || !status.ok) {
      runStatusState.dataset.state = "error";
      runStatusState.textContent = "Offline";
      runStatusMessage.textContent =
        "Could not reach the Quest Home page. Reload it and try again.";
      speedChip.hidden = true;
      miniList.hidden = true;
      miniEmpty.hidden = false;
      miniEmpty.textContent = "No quest data yet.";
      btnRunQuests.disabled = true;
      runBtnLabel.textContent = "Run quests";
      return;
    }

    const state = status.state || "idle";
    const questPage = isQuestUrl(activeUrl);
    const busy = state === "scanning" || state === "running" || state === "stopping";

    runStatusState.dataset.state = state;
    runStatusState.textContent = STATE_LABELS[state] || "Idle";

    let message = status.message || "";
    if (!message) {
      if (state === "idle") {
        message = questPage
          ? "Press Run quests to start."
          : "Open Quest Home to run quests.";
      } else if (state === "done") {
        message = "Finished.";
      } else if (state === "error") {
        message = "Something went wrong.";
      } else {
        message = "Working on your quests…";
      }
    }
    runStatusMessage.textContent = message;

    const turbo = status.speedMode === "turbo";
    speedChip.hidden = false;
    speedChip.dataset.mode = turbo ? "turbo" : "safe";
    speedChip.textContent = turbo ? "Turbo mode" : "Safe mode";

    renderMiniList(status.quests);

    btnRunQuests.disabled = !questPage || busy;
    runBtnLabel.textContent = busy ? "Running…" : "Run quests";
  }

  async function refreshStatusOnly() {
    if (activeTabId == null) return;
    const tabId = activeTabId;
    const status = await sendTabMessage(tabId, { action: "getRunStatus" });
    if (tabId !== activeTabId) return;
    applyStatus(status);
  }

  async function refresh(showSpinner) {
    const seq = ++refreshSeq;
    if (showSpinner) spinRefreshIcon();

    const tab = await findDiscordTab();
    if (seq !== refreshSeq) return;

    if (!tab) {
      activeTabId = null;
      activeWindowId = null;
      activeUrl = "";
      latestStatus = null;
      stopPolling();
      showView("no-discord");
      return;
    }

    activeTabId = tab.id;
    activeWindowId = tab.windowId;
    activeUrl = tab.url || "";
    activeHost.textContent = hostOf(activeUrl);

    showView("app");
    const status = await sendTabMessage(activeTabId, { action: "getRunStatus" });
    if (seq !== refreshSeq) return;
    applyStatus(status);
    startPolling();
  }

  btnRefresh.addEventListener("click", () => refresh(true));

  const handleOpen = () => {
    openQuestHome();
  };
  btnOpenDiscord.addEventListener("click", handleOpen);
  openDiscordBtn.addEventListener("click", handleOpen);

  btnFocusTab.addEventListener("click", async () => {
    if (activeTabId == null) {
      await openQuestHome();
      return;
    }
    const tab = { id: activeTabId, windowId: activeWindowId, url: activeUrl };
    if (!isQuestUrl(activeUrl)) {
      try {
        await chrome.tabs.update(activeTabId, { url: questHomeUrlFor(tab), active: true });
        activeUrl = questHomeUrlFor(tab);
      } catch (error) {
        /* ignore */
      }
    }
    await focusTab(activeTabId, activeWindowId);
    await refresh(false);
  });

  btnRunQuests.addEventListener("click", async () => {
    if (activeTabId == null || btnRunQuests.disabled) return;
    if (!isQuestUrl(activeUrl)) {
      runStatusMessage.textContent = "Open Quest Home to run quests.";
      return;
    }
    btnRunQuests.disabled = true;
    runBtnLabel.textContent = "Starting…";
    const response = await sendTabMessage(activeTabId, { action: "runQuests" });
    if (!response || !response.ok) {
      btnRunQuests.disabled = false;
      runBtnLabel.textContent = "Run quests";
      runStatusMessage.textContent =
        (response && response.error) || "Could not start quest automation.";
      return;
    }
    setTimeout(() => {
      refreshStatusOnly();
    }, 200);
  });

  window.addEventListener("focus", () => {
    refresh(false);
  });

  versionTag.textContent = `v${getVersion()}`;
  refresh(true);
})();
