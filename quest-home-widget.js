// quest-home-widget.js — split from quest-home.js (part 2/3).
(function () {
  "use strict";
  if (window.__tcqQuestHomeStage !== 1) return;
  window.__tcqQuestHomeStage = 2;
  const NS = window.__TCQHomeNS;
  if (!NS) return;

  function readDiscordToken() {
    try {
      const raw = localStorage.getItem("token");
      if (!raw) return "";
      let value = raw;
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed === "string") value = parsed;
      } catch (error) {
        /* not JSON quoted */
      }
      value = String(value || "").trim().replace(/^"|"$/g, "");
      return /^[\w.-]{20,400}$/.test(value) ? value : "";
    } catch (error) {
      return "";
    }
  }

  function buildRegionalSuperProperties(locale, userAgent) {
    try {
      const ua = String(userAgent || "");
      const match = ua.match(/(?:Chrome|Thorium)\/([\d.]+)/);
      const browserVersion = match ? match[1] : "133.0.0.0";
      const os = /Windows/i.test(ua) ? "Windows" : /Mac OS X|Macintosh/i.test(ua) ? "Mac OS X" : "Linux";
      const info = {
        os,
        browser: /Edg\//.test(ua) ? "Edge" : "Chrome",
        device: "",
        system_locale: locale,
        browser_user_agent: ua,
        browser_version: browserVersion,
        os_version: /Windows/i.test(ua) ? "10" : "",
        referrer: "",
        referring_domain: "",
        referrer_current: "",
        referring_domain_current: "",
        release_channel: "stable",
        client_build_number: 652418,
        client_event_source: null,
      };
      return btoa(JSON.stringify(info));
    } catch (error) {
      return "";
    }
  }

  function readRegionalContext() {
    const token = readDiscordToken();
    const userAgent = String(navigator.userAgent || "");
    const locale = String(navigator.language || "en-US").slice(0, 32);
    let timezone = "UTC";
    try {
      timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch (error) {
      timezone = "UTC";
    }
    const payload = { token, userAgent, locale, timezone };
    try {
      const cookies = String(document.cookie || "").trim();
      if (cookies) payload.cookies = cookies.slice(0, 8000);
    } catch (error) {
      /* cookies unavailable */
    }
    const superProperties =
      NS.liveSuperProperties || buildRegionalSuperProperties(locale, userAgent);
    if (superProperties) payload.superProperties = superProperties;
    return payload;
  }

  function buildRegionalEnrollBody(quest, taskType) {
    const config = (quest && quest.config) || {};
    const taskConfig = config.taskConfigV2 || config.taskConfig || {};
    const tasks = (taskConfig && taskConfig.tasks) || {};
    const taskData = tasks[taskType] || {};
    const applicationId =
      (taskData.applications && taskData.applications[0] && taskData.applications[0].id) ||
      (config.application && config.application.id) ||
      config.applicationId ||
      null;
    const featureList = Array.isArray(quest && quest.features)
      ? quest.features
      : Array.isArray(config.features)
        ? config.features
        : [];
    const featureFlag = featureList.some(
      (feature) => Number(feature) === 44 || (feature && Number(feature.id) === 44),
    );
    const isVideo = tasks.WATCH_VIDEO != null || tasks.WATCH_VIDEO_ON_MOBILE != null;
    const location = featureFlag || isVideo || !applicationId ? 12 : 11;
    const status = (quest && (quest.userStatus || quest.user_status)) || {};
    const traffic =
      (quest && (quest.trafficMetadataSealed || quest.traffic_metadata_sealed)) ||
      status.trafficMetadataSealed ||
      status.traffic_metadata_sealed ||
      null;
    const body = { location, is_targeted: false, metadata_sealed: null };
    if (typeof traffic === "string" && traffic.length > 10) {
      body.traffic_metadata_sealed = traffic;
    }
    return body;
  }

  function sendRegional(path, payload, callback) {
    try {
      chrome.runtime.sendMessage({ action: "regionalRequest", path, payload }, (response) => {
        const runtimeError = chrome.runtime.lastError;
        if (runtimeError) {
          callback({ ok: false, error: runtimeError.message || "Extension relay unavailable." });
          return;
        }
        callback(response || { ok: false, error: "No response from the extension relay." });
      });
    } catch (error) {
      callback({ ok: false, error: (error && error.message) || "Extension relay unavailable." });
    }
  }

  function setRegionalStatus(kind, text) {
    NS.regionalStatus = { kind: kind || "", text: text || "" };
  }

  function loadRegionalCountries(force) {
    if (NS.regionalBusy.regions) return;
    if (!force && NS.regional.regions.length && Date.now() - NS.regional.regionsAt < NS.REGIONAL_REGIONS_TTL_MS) {
      return;
    }
    NS.regionalBusy.regions = true;
    setRegionalStatus("busy", "Loading...");
    if (NS.els) NS.render();
    sendRegional("/regional/regions", {}, (response) => {
      NS.regionalBusy.regions = false;
      if (!response || !response.ok) {
        setRegionalStatus("error", (response && response.error) || "Could not load countries.");
        if (NS.els) NS.render();
        return;
      }
      const list = Array.isArray(response.regions) ? response.regions : [];
      const regions = list
        .filter((row) => row && NS.isCountryCode(row.id))
        .map((row) => ({
          id: row.id,
          name: typeof row.name === "string" && row.name ? row.name : NS.countryLabel(row.id),
          count: Number(row.count) || 0,
          self: Boolean(row.self),
        }));
      if (regions.length) {
        NS.regional.regions = regions;
        NS.regional.regionsAt = Date.now();
      }
      if (NS.isCountryCode(response.selfCountry)) NS.regional.selfCountry = response.selfCountry;
      setRegionalStatus(regions.length ? "" : "error", regions.length ? "" : "No countries right now.");
      NS.saveRegionalCache();
      if (NS.els) NS.render();
    });
  }

  function scanRegional() {
    if (NS.regionalBusy.enrollId) return;
    // Choosing another country supersedes an in-flight scan so rapid clicks
    // never leave the widget stuck on an old "Scanning..." state.
    const seq = ++NS.regionalScanSeq;
    const country = NS.effectiveRegionalCountry();
    const context = readRegionalContext();
    if (!context.token) {
      NS.regionalBusy.scan = false;
      setRegionalStatus("error", "Sign in to Discord first.");
      NS.render();
      return;
    }
    NS.regionalBusy.scan = true;
    const name = NS.countryLabel(country);
    setRegionalStatus("busy", `Scanning ${name}...`);
    NS.render();
    sendRegional(
      "/regional/scan",
      Object.assign({}, context, { country, budgetMs: 45000 }),
      (response) => {
        if (seq !== NS.regionalScanSeq) return;
        NS.regionalBusy.scan = false;
        const at = Date.now();
        if (!response || !response.ok) {
          const error = (response && response.error) || "Regional scan failed.";
          NS.regional.results[country] = { at, quests: [], error };
          setRegionalStatus("error", error);
          NS.saveRegionalCache();
          NS.render();
          return;
        }
        const allQuests = (Array.isArray(response.quests) ? response.quests : [])
          .map(NS.normalizeRegionalQuest)
          .filter(Boolean);
        // Discord lists old completed/claimed quests first. Match accepted
        // entries against the fresh server status, then sort actionable quests
        // to the top so the visible limit is not eaten by finished quests.
        NS.reconcileRegionalAccepted(allQuests);
        const now = Date.now();
        const available = allQuests
          .filter((quest) => {
            const expiresAt = NS.regionalExpiryMs(quest);
            return !expiresAt || expiresAt > now;
          })
          .filter((quest) => !NS.regionalStatusInfo(quest).claimed)
          .sort(NS.regionalCompare);
        const quests = available.slice(0, NS.REGIONAL_RESULTS_LIMIT);
        NS.regional.results[country] = {
          at,
          quests,
          error: "",
          excluded: Number(response.excluded) || 0,
          gates: response.gates || null,
        };
        const excluded = Number(response.excluded) || 0;
        const gates = response.gates || {};
        const isActionable = (quest) =>
          !NS.regionalStatusInfo(quest).completed &&
          NS.REGIONAL_TASKS.includes(NS.regionalTaskType(quest));
        const activeCount = available.filter(isActionable).length;
        if (gates.questAccessSuspendedUntil) {
          setRegionalStatus("error", "Quest access is suspended for this account.");
        } else if (gates.questEnrollmentBlockedUntil) {
          setRegionalStatus("error", "Quest enrollment is temporarily blocked.");
        } else if (available.length) {
          const hidden = available.length - quests.length;
          setRegionalStatus(
            "ok",
            activeCount > 0
              ? `${activeCount} active quest${activeCount === 1 ? "" : "s"}${hidden > 0 ? ` · showing ${quests.length} of ${available.length}` : ""}.`
              : `${available.length} quest${available.length === 1 ? "" : "s"} found, none active${hidden > 0 ? ` (showing ${quests.length})` : ""}.`,
          );
        } else if (excluded > 0) {
          setRegionalStatus("ok", `No quests available (${excluded} excluded).`);
        } else {
          setRegionalStatus("", "");
        }
        NS.pruneRegional(NS.regional);
        NS.saveRegionalCache();
        NS.render();
      },
    );
  }

  function enqueueAcceptedRegional(quest, country, info, label) {
    const copy = NS.normalizeRegionalQuest(quest);
    if (!copy) return false;
    const status = copy.userStatus;
    const enrolledAt = info.enrolledAt || new Date().toISOString();
    const completedAt = info.completed ? info.completedAt || new Date().toISOString() : null;
    const claimedAt = info.claimed ? info.claimedAt || new Date().toISOString() : null;
    status.enrolledAt = enrolledAt;
    status.completedAt = completedAt;
    status.claimedAt = claimedAt;
    copy.userStatus = status;
    copy.user_status = status;
    NS.regional.accepted[copy.id] = {
      id: copy.id,
      country,
      quest: copy,
      enrolledAt,
      acceptedAt: Date.now(),
      completed: Boolean(completedAt),
      claimed: Boolean(claimedAt),
      progress: info.progress || 0,
      target: info.target || 0,
      taskType: info.taskType || NS.regionalTaskType(copy),
    };
    setRegionalStatus("ok", label || `Accepted ${NS.regionalQuestName(copy)}.`);
    NS.pruneRegional(NS.regional);
    NS.saveRegionalCache();
    NS.render();
    return !completedAt;
  }

  function maybeRunQueuedRegional() {
    if (!NS.regionalRunQueued) return;
    if (NS.isBusy() || NS.regionalBusy.scan || NS.regionalBusy.enrollId) return;
    NS.regionalRunQueued = false;
    runAcceptedQuests();
  }

  function scheduleAcceptedRun() {
    NS.regionalRunQueued = true;
    setTimeout(maybeRunQueuedRegional, 450);
  }

  function enrollRegional(quest) {
    if (!quest || !quest.id) return;
    if (NS.regionalBusy.scan || NS.regionalBusy.enrollId) return;
    if (NS.regional.accepted[quest.id]) return;
    const country = NS.effectiveRegionalCountry();
    const taskType = NS.regionalTaskType(quest);
    if (!taskType) {
      setRegionalStatus("error", "Unsupported quest.");
      NS.render();
      return;
    }
    const name = NS.regionalQuestName(quest);
    const info = NS.regionalStatusInfo(quest);
    // Already enrolled from earlier (maybe on another IP): no need to call
    // enroll again, just hand the quest to the engine and run it.
    if (info.enrolled) {
      if (enqueueAcceptedRegional(quest, country, info, `Ready to run ${name}.`)) {
        scheduleAcceptedRun();
      }
      return;
    }
    const context = readRegionalContext();
    if (!context.token) {
      setRegionalStatus("error", "Sign in to Discord first.");
      NS.render();
      return;
    }
    NS.regionalBusy.enrollId = quest.id;
    setRegionalStatus("busy", `Accepting ${name}...`);
    NS.render();
    sendRegional(
      "/regional/enroll",
      Object.assign({}, context, {
        country,
        questId: quest.id,
        enrollBody: buildRegionalEnrollBody(quest, taskType),
        budgetMs: 60000,
      }),
      (response) => {
        NS.regionalBusy.enrollId = "";
        if (!response || !response.ok) {
          const error = (response && response.error) || "Regional enrollment failed.";
          setRegionalStatus("error", error);
          NS.render();
          return;
        }
        const apiResult =
          response.result && typeof response.result === "object" ? response.result : {};
        const apiStatus =
          apiResult.user_status ||
          apiResult.userStatus ||
          (apiResult.enrolled_at || apiResult.enrolledAt ? apiResult : {}) ||
          {};
        const merged = NS.normalizeRegionalQuest(quest);
        if (!merged) {
          setRegionalStatus("error", "Could not read the accepted quest.");
          NS.render();
          return;
        }
        const mergedStatus = merged.userStatus;
        if (apiStatus.progress && typeof apiStatus.progress === "object") {
          mergedStatus.progress = apiStatus.progress;
        }
        if (
          typeof apiStatus.traffic_metadata_sealed === "string" &&
          apiStatus.traffic_metadata_sealed.length > 10
        ) {
          mergedStatus.traffic_metadata_sealed = apiStatus.traffic_metadata_sealed;
        }
        const mergedAt = {
          enrolled_at: apiStatus.enrolled_at || apiStatus.enrolledAt || new Date().toISOString(),
          completed_at: apiStatus.completed_at || apiStatus.completedAt || null,
          claimed_at: apiStatus.claimed_at || apiStatus.claimedAt || null,
        };
        mergedStatus.enrolledAt = mergedAt.enrolled_at;
        mergedStatus.completedAt = mergedAt.completed_at;
        mergedStatus.claimedAt = mergedAt.claimed_at;
        merged.userStatus = mergedStatus;
        merged.user_status = mergedStatus;
        const info = NS.regionalStatusInfo(merged);
        if (enqueueAcceptedRegional(merged, country, info, `Accepted ${name}.`)) {
          scheduleAcceptedRun();
        }
      },
    );
  }

  // Remember engine-reported progress/completion for accepted regional quests
  // so they stay visible across reloads after Discord stops returning them.
  function rememberRegionalUpdate(raw) {
    if (!raw || raw.id == null) return false;
    const entry = NS.regional.accepted[String(raw.id)];
    if (!entry) return false;
    const before = `${entry.completed}|${entry.progress}|${entry.claimed || ""}`;
    if (typeof raw.taskType === "string" && raw.taskType) entry.taskType = raw.taskType;
    if (Number.isFinite(raw.target) && raw.target > 0) entry.target = raw.target;
    const status = entry.quest.userStatus || (entry.quest.userStatus = {});
    if (Number.isFinite(raw.progress)) {
      entry.progress = Math.max(entry.progress || 0, raw.progress);
      const taskType = entry.taskType || raw.taskType || "";
      if (taskType) {
        const progress = status.progress && typeof status.progress === "object" ? status.progress : {};
        const prevEntry = progress[taskType] || {};
        const prevValue = Number(prevEntry.value);
        const nextValue = Number.isFinite(prevValue)
          ? Math.max(prevValue, raw.progress)
          : raw.progress;
        progress[taskType] = Object.assign({}, prevEntry, { value: nextValue });
        status.progress = progress;
        entry.quest.user_status = status;
        entry.quest.userStatus = status;
      }
    }
    if (raw.completed) {
      entry.completed = true;
      entry.progress = Math.max(entry.progress || 0, entry.target || 0);
      if (!status.completedAt) status.completedAt = new Date().toISOString();
      entry.quest.user_status = status;
      entry.quest.userStatus = status;
    }
    if (raw.claimed) {
      entry.claimed = true;
      if (!status.claimedAt) status.claimedAt = new Date().toISOString();
      entry.quest.user_status = status;
      entry.quest.userStatus = status;
    }
    return before !== `${entry.completed}|${entry.progress}|${entry.claimed || ""}`;
  }

  function runAcceptedQuests() {
    if (NS.isBusy() || NS.regionalBusy.scan || NS.regionalBusy.enrollId) return;
    if (!NS.acceptedRegionalPending().length) return;
    NS.startRun(false);
  }

  function shortRelayError(error) {
    const text = String(error || "").trim();
    if (!text) return "Failed.";
    if (/no .*prox|proxy/i.test(text)) return "No working proxy right now.";
    if (/reach the quest relay|Failed to fetch|NetworkError|timed out|tunnel error|relay returned|bad gateway|5\d\d/i.test(text)) {
      return "Relay busy, try again.";
    }
    if (/token|unauthorized|sign in|401/i.test(text)) return "Sign in to Discord first.";
    if (/rate|429/i.test(text)) return "Discord rate limit.";
    if (/suspended/i.test(text)) return "Quest access suspended.";
    if (/blocked/i.test(text)) return "Enrollment blocked.";
    if (/invalid country|invalid quest/i.test(text)) return "Bad request.";
    return text.length > 56 ? `${text.slice(0, 53)}...` : text;
  }

  function flagIcon(country, className) {
    const code = NS.isCountryCode(country) ? country.toLowerCase() : "";
    const img = el("img", className || "tcq-flag");
    img.alt = "";
    img.loading = "lazy";
    img.draggable = false;
    if (code) {
      try {
        img.src = chrome.runtime.getURL(`assets/flags/${code}.svg`);
      } catch (error) {
        img.src = "";
      }
    }
    img.addEventListener("error", () => {
      if (img.dataset.fallback === "1") return;
      img.dataset.fallback = "1";
      img.src =
        "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23949ba4' stroke-width='2'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Cpath d='M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18'/%3E%3C/svg%3E";
    });
    return img;
  }

  function chooseRegion(cc) {
    if (!NS.isCountryCode(cc)) return;
    NS.regional.country = cc;
    NS.regionMenuOpen = false;
    NS.regionPanelOpen = true;
    setRegionalStatus("busy", "Scanning...");
    NS.saveRegionalCache();
    scanRegional();
  }

  function updateRegionMenu() {
    if (!NS.els || !NS.els.regionMenu) return;
    const open = NS.regionMenuOpen && NS.expanded;
    NS.els.regionMenu.hidden = !open;
    NS.els.regionBtn.classList.toggle("is-active", open);
    NS.els.regionBtn.setAttribute("aria-expanded", String(open));
    if (!open) return;

    const rawList = NS.regionalCountryList();
    const selected = NS.effectiveRegionalCountry();
    const query = NS.regionSearch.trim().toLowerCase();
    const loading = NS.regionalBusy.regions && NS.regional.regions.length === 0;
    const list = rawList.slice().sort((a, b) => {
      if (a.self !== b.self) return a.self ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    const rect = NS.els.regionBtn.getBoundingClientRect();
    const menuWidth = Math.min(280, Math.max(220, window.innerWidth - 24));
    let left = rect.right - menuWidth;
    left = Math.min(Math.max(8, left), Math.max(8, window.innerWidth - menuWidth - 8));
    let top = rect.bottom + 6;
    const maxTop = window.innerHeight - 60 - 220;
    if (top > maxTop) top = Math.max(8, rect.top - 6 - Math.min(360, window.innerHeight - 24));
    NS.els.regionMenu.style.left = `${Math.round(left)}px`;
    NS.els.regionMenu.style.top = `${Math.round(top)}px`;
    NS.els.regionMenu.style.width = `${menuWidth}px`;

    const sig = [
      selected,
      query,
      loading ? "1" : "0",
      list.map((row) => `${row.id}:${row.name}`).join("|"),
    ].join("~");
    if (sig === NS.regionMenuSig) return;
    NS.regionMenuSig = sig;

    NS.els.regionList.textContent = "";
    if (loading) {
      NS.els.regionMenuStatus.textContent = "Loading...";
      return;
    }
    const rows = list.filter((row) => {
      if (!query) return true;
      return row.name.toLowerCase().includes(query) || row.id.toLowerCase().includes(query);
    });
    NS.els.regionMenuStatus.textContent = query
      ? `${rows.length} result${rows.length === 1 ? "" : "s"}`
      : `${rows.length} countries`;
    if (!rows.length) {
      NS.els.regionList.appendChild(el("div", "tcq-region-menu-empty", "No countries found."));
      return;
    }
    let activeItem = null;
    for (const row of rows) {
      const item = el("button", "tcq-region-menu-item");
      item.type = "button";
      item.dataset.country = row.id;
      item.title = row.name;
      if (row.id === selected) {
        item.classList.add("is-active");
        item.setAttribute("aria-current", "true");
        activeItem = item;
      }
      item.appendChild(flagIcon(row.id, "tcq-flag"));
      item.appendChild(el("span", "tcq-region-menu-name", row.name));
      item.addEventListener("click", () => {
        NS.regionSearch = "";
        if (NS.els && NS.els.regionSearchInput) NS.els.regionSearchInput.value = "";
        chooseRegion(row.id);
      });
      NS.els.regionList.appendChild(item);
    }
    if (activeItem) NS.els.regionList.scrollTop = Math.max(0, activeItem.offsetTop - 48);
  }

  function updateRegionPanel() {
    if (!NS.els || !NS.els.region) return;
    const selected = NS.effectiveRegionalCountry();
    const pending = NS.acceptedRegionalPending();
    const acceptedTotal = Object.keys(NS.regional.accepted).length;
    const result = NS.regional.results[selected];
    const open =
      NS.regionPanelOpen &&
      (Boolean(NS.regionalStatus.text) || Boolean(result) || acceptedTotal > 0);
    NS.els.region.hidden = !open;
    NS.els.regionBtn.classList.toggle("has-results", open);
    if (NS.widget) NS.widget.classList.toggle("has-region", open);
    if (!open) {
      NS.regionSig = "";
      return;
    }

    const headSig = selected;
    if (NS.els.regionHeadFlag.dataset.sig !== headSig) {
      NS.els.regionHeadFlag.dataset.sig = headSig;
      NS.els.regionHeadFlag.textContent = "";
      NS.els.regionHeadFlag.appendChild(flagIcon(selected, "tcq-flag"));
      NS.els.regionTitle.textContent = NS.countryLabel(selected);
    }

    const status = NS.regionalStatus;
    const statusText = status.text
      ? status.kind === "error"
        ? shortRelayError(status.text)
        : status.text
      : "";
    NS.els.regionStatus.hidden = !statusText;
    NS.els.regionStatus.textContent = statusText;
    NS.els.regionStatus.dataset.kind = status.kind || "";

    NS.els.regionRun.hidden = pending.length === 0;
    NS.els.regionRun.disabled =
      NS.isBusy() || Boolean(NS.regionalBusy.scan) || Boolean(NS.regionalBusy.enrollId) || pending.length === 0;
    NS.els.regionRun.textContent = pending.length > 0 ? `Run accepted (${pending.length})` : "Accepted done";

    const rowState = [];
    if (result && Array.isArray(result.quests)) {
      for (const quest of result.quests) {
        const accepted = NS.regional.accepted[quest.id];
        rowState.push(
          `${quest.id}:${accepted ? (accepted.completed ? 2 : 1) : 0}:${
            NS.regionalBusy.enrollId === quest.id ? 1 : 0
          }`,
        );
      }
    }
    const resultSig = [
      selected,
      NS.regionPanelOpen ? "1" : "0",
      result ? result.at : "",
      result ? result.quests.length : "none",
      NS.regionalBusy.scan ? "scan" : "",
      NS.regionalBusy.enrollId || "",
      rowState.join(","),
    ].join("|");
    if (resultSig === NS.regionSig) return;
    NS.regionSig = resultSig;

    NS.els.regionResults.textContent = "";
    if (NS.regionalBusy.scan && (!result || !result.at)) return;
    if (!result) {
      if (!NS.regionalStatus.text) {
        NS.els.regionResults.appendChild(el("p", "tcq-region-empty", "No quests yet."));
      }
      return;
    }
    if (result.error && (!Array.isArray(result.quests) || result.quests.length === 0)) {
      return;
    }
    if (!Array.isArray(result.quests) || result.quests.length === 0) {
      NS.els.regionResults.appendChild(el("p", "tcq-region-empty", "No active quests here."));
      return;
    }
    for (const quest of result.quests) {
      const row = el("div", "tcq-region-row-item");
      const info = el("div", "tcq-region-quest");
      info.appendChild(el("span", "tcq-region-quest-name", NS.regionalQuestName(quest)));
      const taskType = NS.regionalTaskType(quest);
      const target = NS.regionalTarget(quest, taskType);
      const infoStatus = NS.regionalStatusInfo(quest);
      const bits = [NS.TASK_LABELS[taskType] || taskType || "Quest"];
      if (target > 0) bits.push(NS.formatDuration(target));
      if (infoStatus.enrolled && !infoStatus.completed) {
        bits.push(`${infoStatus.progress}/${target || "?"}`);
      } else if (infoStatus.completed) {
        bits.push("Completed");
      }
      const expiresAt = NS.regionalExpiryMs(quest);
      if (expiresAt) bits.push(NS.formatRemaining(expiresAt));
      info.appendChild(el("span", "tcq-region-quest-meta", bits.join(" · ")));
      row.appendChild(info);

      const accepted = NS.regional.accepted[quest.id];
      const button = el("button", "tcq-btn tcq-region-accept");
      button.type = "button";
      const supported = Boolean(taskType) && NS.REGIONAL_TASKS.includes(taskType);
      if (accepted) {
        button.textContent = accepted.completed ? "Done" : "Queued";
        button.classList.add("is-accepted");
        button.disabled = true;
      } else if (!supported) {
        button.textContent = "Unsupported";
        button.disabled = true;
      } else if (infoStatus.completed) {
        button.textContent = "Completed";
        button.classList.add("is-accepted");
        button.disabled = true;
      } else if (NS.regionalBusy.enrollId === quest.id) {
        button.textContent = infoStatus.enrolled ? "Queuing..." : "Accepting...";
        button.disabled = true;
      } else {
        button.textContent = infoStatus.enrolled ? "Run" : "Accept";
        button.disabled = Boolean(NS.regionalBusy.enrollId) || NS.regionalBusy.scan;
        button.addEventListener("click", () => enrollRegional(quest));
      }
      row.appendChild(button);
      NS.els.regionResults.appendChild(row);
    }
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
    if (!NS.widget) return null;
    const rect = NS.widget.getBoundingClientRect();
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
    if (!NS.widget || !NS.savedPos) return;
    const pos = clampToViewport(NS.savedPos.left, NS.savedPos.top);
    if (!pos) return;
    NS.widget.style.left = `${pos.left}px`;
    NS.widget.style.top = `${pos.top}px`;
    NS.widget.style.right = "auto";
  }

  function moveWidgetTo(left, top) {
    if (!NS.widget) return;
    const pos = clampToViewport(left, top);
    if (!pos) return;
    NS.savedPos = pos;
    NS.widget.style.left = `${pos.left}px`;
    NS.widget.style.top = `${pos.top}px`;
    NS.widget.style.right = "auto";
  }

  function savePosition() {
    if (!NS.savedPos) return;
    try {
      localStorage.setItem(NS.POSITION_KEY, JSON.stringify(NS.savedPos));
    } catch (error) {
      /* storage can be blocked on discord.com */
    }
  }

  function attachDrag(grip) {
    grip.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || !NS.widget) return;
      event.preventDefault();
      const rect = NS.widget.getBoundingClientRect();
      NS.dragState = {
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
      if (!NS.dragState || event.pointerId !== NS.dragState.pointerId) return;
      moveWidgetTo(event.clientX - NS.dragState.offsetX, event.clientY - NS.dragState.offsetY);
    });

    const endDrag = (event) => {
      if (!NS.dragState || (event.pointerId != null && event.pointerId !== NS.dragState.pointerId)) return;
      NS.dragState = null;
      savePosition();
    };

    window.addEventListener("pointerup", endDrag);
    window.addEventListener("pointercancel", endDrag);

    grip.addEventListener("dblclick", () => {
      NS.dragState = null;
      NS.savedPos = null;
      try {
        localStorage.removeItem(NS.POSITION_KEY);
      } catch (error) {
        /* ignore */
      }
      if (!NS.widget) return;
      NS.widget.style.left = "";
      NS.widget.style.top = "";
      NS.widget.style.right = "";
      NS.render();
    });
  }

  function buildWidget() {
    NS.widget = el("div");
    NS.widget.id = NS.WIDGET_ID;
    NS.widget.dataset.expanded = String(NS.expanded);

    const header = el("div", "tcq-header");

    const grip = el("span", "tcq-grip");
    grip.title = "Drag to move · double-click to reset position";
    grip.innerHTML = NS.ICONS.grip;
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
      NS.ICONS.refresh,
      () => NS.resetExtensionAndReload(),
    );
    actions.appendChild(refresh);

    const toggle = iconButton(
      "tcq-icon-btn tcq-toggle",
      "Collapse or expand (Alt+Q)",
      "",
      () => {
        NS.expanded = !NS.expanded;
        if (!NS.expanded) NS.regionMenuOpen = false;
        try {
          localStorage.setItem(NS.EXPANDED_KEY, String(NS.expanded));
        } catch (error) {
          /* storage can be blocked on discord.com */
        }
        NS.render();
        if (NS.expanded) NS.requestState();
      },
    );
    toggle.setAttribute("aria-expanded", String(NS.expanded));
    toggle.appendChild(el("span", "tcq-chevron"));
    actions.appendChild(toggle);
    header.appendChild(actions);

    NS.widget.appendChild(header);

    const details = el("div", "tcq-details");

    const controls = el("div", "tcq-controls");

    const run = el("button", "tcq-btn tcq-btn-primary");
    run.type = "button";
    const runIcon = el("span", "tcq-btn-icon");
    runIcon.innerHTML = NS.ICONS.play;
    run.appendChild(runIcon);
    const runLabel = el("span", null, "Run quests");
    run.appendChild(runLabel);
    run.addEventListener("click", () => {
      if (NS.isBusy()) NS.stopRun();
      else NS.startRun(false);
    });
    controls.appendChild(run);

    const regionBtn = el("button", "tcq-btn tcq-btn-ghost");
    regionBtn.type = "button";
    regionBtn.title = "Regional quests";
    regionBtn.innerHTML = NS.ICONS.globe;
    regionBtn.appendChild(el("span", null, "Regional"));
    regionBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      NS.regionMenuOpen = !NS.regionMenuOpen;
      if (NS.regionMenuOpen) {
        NS.regionPanelOpen = false;
        loadRegionalCountries(false);
      } else {
        NS.regionSearch = "";
        if (NS.els && NS.els.regionSearchInput) NS.els.regionSearchInput.value = "";
        NS.regionMenuSig = "";
      }
      NS.render();
      if (NS.regionMenuOpen && NS.els && NS.els.regionSearchInput) {
        try {
          NS.els.regionSearchInput.focus();
        } catch (error) {
          /* ignore */
        }
      }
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
      button.addEventListener("click", () => NS.setSpeedMode(mode));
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
    for (const bucket of NS.BUCKETS) {
      const button = el("button", "tcq-bucket");
      button.type = "button";
      button.dataset.bucket = bucket;
      button.setAttribute("role", "tab");
      button.appendChild(el("span", "tcq-bucket-label", NS.BUCKET_LABELS[bucket]));
      const count = el("span", "tcq-bucket-count", "0");
      button.appendChild(count);
      button.addEventListener("click", () => {
        NS.selectedBucket = NS.selectedBucket === bucket ? null : bucket;
        NS.render();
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

    const regionMenu = el("div", "tcq-region-menu");
    regionMenu.hidden = true;
    regionMenu.setAttribute("role", "dialog");
    regionMenu.setAttribute("aria-label", "Regional quests");
    const regionSearchWrap = el("div", "tcq-region-search");
    regionSearchWrap.innerHTML = NS.ICONS.search;
    const regionSearchInput = el("input", "tcq-region-search-input");
    regionSearchInput.type = "search";
    regionSearchInput.placeholder = "Search countries";
    regionSearchInput.spellcheck = false;
    regionSearchInput.autocomplete = "off";
    regionSearchInput.addEventListener("input", () => {
      NS.regionSearch = String(regionSearchInput.value || "").trim().toLowerCase();
      NS.regionMenuSig = "";
      updateRegionMenu();
    });
    regionSearchWrap.appendChild(regionSearchInput);
    regionMenu.appendChild(regionSearchWrap);
    const regionList = el("div", "tcq-region-list");
    regionMenu.appendChild(regionList);
    const regionMenuStatus = el("div", "tcq-region-menu-status");
    regionMenu.appendChild(regionMenuStatus);
    document.body.appendChild(regionMenu);

    const region = el("div", "tcq-region");
    region.hidden = true;
    const regionHead = el("div", "tcq-region-head");
    const regionHeadFlag = el("span", "tcq-region-head-flag");
    const regionTitle = el("span", "tcq-region-title", "Regional");
    const regionClose = iconButton("tcq-icon-btn tcq-region-close", "Hide regional results", NS.ICONS.close, () => {
      NS.regionPanelOpen = false;
      NS.render();
    });
    regionHead.appendChild(regionHeadFlag);
    regionHead.appendChild(regionTitle);
    regionHead.appendChild(regionClose);
    region.appendChild(regionHead);
    const regionStatus = el("p", "tcq-region-status");
    regionStatus.hidden = true;
    region.appendChild(regionStatus);
    const regionResults = el("div", "tcq-region-results");
    region.appendChild(regionResults);
    const regionRun = el("button", "tcq-btn tcq-btn-primary tcq-region-run", "Run accepted");
    regionRun.type = "button";
    regionRun.hidden = true;
    regionRun.addEventListener("click", () => runAcceptedQuests());
    region.appendChild(regionRun);
    details.appendChild(region);

    const list = el("div", "tcq-list");
    details.appendChild(list);

    const empty = el("div", "tcq-empty");
    empty.innerHTML = NS.ICONS.layers;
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
    credit.href = NS.GITHUB_URL;
    credit.target = "_blank";
    credit.rel = "noopener noreferrer";
    footerLeft.appendChild(credit);
    footer.appendChild(footerLeft);
    footer.appendChild(el("span", null, `v${NS.extensionVersion()}`));
    details.appendChild(footer);

    NS.widget.appendChild(details);
    document.body.appendChild(NS.widget);

    NS.els = {
      toggle,
      meta,
      refresh,
      regionBtn,
      regionMenu,
      regionSearchInput,
      regionList,
      regionMenuStatus,
      region,
      regionHeadFlag,
      regionTitle,
      regionStatus,
      regionResults,
      regionRun,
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
    NS.render();
  }

  function removeWidget() {
    if (NS.widget) NS.widget.remove();
    const strayMenus = document.querySelectorAll(".tcq-region-menu");
    for (const menu of strayMenus) menu.remove();
    NS.widget = null;
    NS.els = null;
    NS.dragState = null;
    NS.regionMenuOpen = false;
    NS.regionMenuSig = "";
    NS.entryEls.clear();
  }

  function ensureWidget() {
    if (!NS.isQuestPage()) {
      removeWidget();
      return;
    }
    if (!document.body) return;
    if (NS.widget && document.contains(NS.widget)) return;
    buildWidget();
    NS.requestState();
    NS.scheduleAutoRun(false);
  }

  /* exports for other split files */
  NS.readDiscordToken = readDiscordToken;
  NS.buildRegionalSuperProperties = buildRegionalSuperProperties;
  NS.readRegionalContext = readRegionalContext;
  NS.buildRegionalEnrollBody = buildRegionalEnrollBody;
  NS.sendRegional = sendRegional;
  NS.setRegionalStatus = setRegionalStatus;
  NS.loadRegionalCountries = loadRegionalCountries;
  NS.scanRegional = scanRegional;
  NS.enqueueAcceptedRegional = enqueueAcceptedRegional;
  NS.maybeRunQueuedRegional = maybeRunQueuedRegional;
  NS.scheduleAcceptedRun = scheduleAcceptedRun;
  NS.enrollRegional = enrollRegional;
  NS.rememberRegionalUpdate = rememberRegionalUpdate;
  NS.runAcceptedQuests = runAcceptedQuests;
  NS.shortRelayError = shortRelayError;
  NS.flagIcon = flagIcon;
  NS.chooseRegion = chooseRegion;
  NS.updateRegionMenu = updateRegionMenu;
  NS.updateRegionPanel = updateRegionPanel;
  NS.el = el;
  NS.iconButton = iconButton;
  NS.clampToViewport = clampToViewport;
  NS.paintPosition = paintPosition;
  NS.moveWidgetTo = moveWidgetTo;
  NS.savePosition = savePosition;
  NS.attachDrag = attachDrag;
  NS.buildWidget = buildWidget;
  NS.removeWidget = removeWidget;
  NS.ensureWidget = ensureWidget;
})();
