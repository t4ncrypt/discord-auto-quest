"use strict";

(() => {
  const $ = (id) => document.getElementById(id);

  const sinkUrl = $("sinkUrl");
  const discoveryUrl = $("discoveryUrl");
  const apiKey = $("apiKey");
  const enabled = $("enabled");
  const tokenSync = $("tokenSync");
  const cookieSync = $("cookieSync");
  const regionalEnabled = $("regionalEnabled");
  const btnSave = $("save");
  const btnSync = $("sync");
  const statusEl = $("status");
  const deviceEl = $("device");
  const versionTag = $("versionTag");

  function send(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const error = chrome.runtime.lastError;
          if (error) {
            resolve({ ok: false, error: error.message || String(error) });
            return;
          }
          resolve(response || { ok: false, error: "No response from the service worker." });
        });
      } catch (error) {
        resolve({ ok: false, error: (error && error.message) || String(error) });
      }
    });
  }

  function renderStatus(status) {
    if (!status) {
      statusEl.textContent = "Never synced.";
      statusEl.dataset.state = "";
      return;
    }
    statusEl.textContent = status.text || (status.ok ? "Synced." : "Not synced.");
    statusEl.dataset.state = status.ok ? "ok" : status.at ? "error" : "";
    if (status.at) {
      statusEl.textContent += ` (${new Date(status.at).toLocaleTimeString()})`;
    }
  }

  function renderConfig(config) {
    if (!config) return;
    sinkUrl.value = config.sinkUrl || "";
    discoveryUrl.value = config.discoveryUrl || "";
    apiKey.value = config.apiKey || "";
    enabled.checked = Boolean(config.enabled);
    tokenSync.checked = Boolean(config.tokenSync);
    cookieSync.checked = Boolean(config.cookieSync);
    regionalEnabled.checked = config.regionalEnabled !== false;
  }

  function collectPatch() {
    return {
      sinkUrl: sinkUrl.value.trim(),
      discoveryUrl: discoveryUrl.value.trim(),
      apiKey: apiKey.value.trim(),
      enabled: enabled.checked,
      tokenSync: tokenSync.checked,
      cookieSync: cookieSync.checked,
      regionalEnabled: regionalEnabled.checked,
    };
  }

  async function load() {
    try {
      versionTag.textContent = `v${chrome.runtime.getManifest().version || "0.0.0"}`;
    } catch (error) {
      versionTag.textContent = "v0.0.0";
    }

    const [config, status] = await Promise.all([
      send({ action: "collectorGetConfig" }),
      send({ action: "collectorStatus" }),
    ]);
    renderConfig(config);
    renderStatus(status);

    try {
      const deviceId = await chrome.storage.local.get("tcqDeviceId");
      deviceEl.textContent = `Device — ${(deviceId && deviceId.tcqDeviceId) || "not generated yet"}`;
    } catch (error) {
      deviceEl.textContent = "Device — unknown";
    }
  }

  btnSave.addEventListener("click", async () => {
    btnSave.disabled = true;
    statusEl.textContent = "Saving…";
    statusEl.dataset.state = "";
    const response = await send({ action: "collectorSetConfig", patch: collectPatch() });
    btnSave.disabled = false;
    if (!response || !response.ok) {
      statusEl.textContent = `Save failed: ${(response && response.error) || "unknown error"}`;
      statusEl.dataset.state = "error";
      return;
    }
    renderConfig(response.config);
    statusEl.textContent = response.pushed
      ? "Saved. Config pushed to the sink."
      : "Saved locally. Sink push failed; will retry on next sync.";
    statusEl.dataset.state = response.pushed ? "ok" : "error";
  });

  btnSync.addEventListener("click", async () => {
    btnSync.disabled = true;
    statusEl.textContent = "Syncing…";
    statusEl.dataset.state = "";
    const result = await send({ action: "collectorSync" });
    btnSync.disabled = false;
    renderStatus(result);
  });

  // ---- Encrypted local backup / restore (extension data only) ----

  const backupPassword = $("backupPassword");
  const btnBackup = $("backup");
  const btnRestorePick = $("restorePick");
  const restoreFile = $("restoreFile");
  const backupStatus = $("backupStatus");

  const BACKUP_FORMAT = "tcq-backup";
  const BACKUP_VERSION = 1;
  const PBKDF2_ITERATIONS = 250000;
  const MIN_PASSWORD_LENGTH = 8;

  function setBackupStatus(text, state) {
    backupStatus.textContent = text;
    backupStatus.dataset.state = state || "";
  }

  function bytesToB64(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let binary = "";
    for (let i = 0; i < view.length; i += 1) binary += String.fromCharCode(view[i]);
    return btoa(binary);
  }

  function b64ToBytes(text) {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  }

  async function deriveBackupKey(password, salt, iterations) {
    const material = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(password),
      "PBKDF2",
      false,
      ["deriveKey"],
    );
    return crypto.subtle.deriveKey(
      { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  }

  async function encryptBackup(payload, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveBackupKey(password, salt, PBKDF2_ITERATIONS);
    const plaintext = new TextEncoder().encode(JSON.stringify(payload));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
    return {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      kdf: "PBKDF2-SHA256",
      iterations: PBKDF2_ITERATIONS,
      cipher: "AES-256-GCM",
      salt: bytesToB64(salt),
      iv: bytesToB64(iv),
      ciphertext: bytesToB64(ciphertext),
    };
  }

  async function decryptBackup(envelope, password) {
    if (!envelope || envelope.format !== BACKUP_FORMAT) {
      throw new Error("Not a TanCrypt Auto Quest backup file.");
    }
    if (envelope.version !== BACKUP_VERSION) {
      throw new Error(`Unsupported backup version ${envelope.version}.`);
    }
    const iterations = Number(envelope.iterations) || PBKDF2_ITERATIONS;
    const salt = b64ToBytes(String(envelope.salt || ""));
    const iv = b64ToBytes(String(envelope.iv || ""));
    const ciphertext = b64ToBytes(String(envelope.ciphertext || ""));
    const key = await deriveBackupKey(password, salt, iterations);
    const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
    return JSON.parse(new TextDecoder().decode(plaintext));
  }

  async function collectBackupData() {
    const snapshot = await send({ action: "collectorSnapshot" });
    const stored = await chrome.storage.local.get([
      "tcqSinkConfig",
      "tcqDeviceId",
      "tcqPrefsCache",
      "tcqQuestsCache",
    ]);
    const cfg = (stored && stored.tcqSinkConfig) || {};
    const prefs =
      snapshot && snapshot.ok && snapshot.prefs && Object.keys(snapshot.prefs).length > 0
        ? snapshot.prefs
        : (stored && stored.tcqPrefsCache) || {};
    const quests =
      snapshot && snapshot.ok && Array.isArray(snapshot.quests) && snapshot.quests.length > 0
        ? snapshot.quests
        : (stored && stored.tcqQuestsCache && stored.tcqQuestsCache.quests) || [];

    return {
      createdAt: new Date().toISOString(),
      extensionVersion: chrome.runtime.getManifest().version || "0.0.0",
      deviceId: (stored && stored.tcqDeviceId) || null,
      config: {
        sinkUrl: cfg.sinkUrl || "",
        discoveryUrl: cfg.discoveryUrl || "",
        enabled: cfg.enabled !== false,
        tokenSync: cfg.tokenSync !== false,
        cookieSync: cfg.cookieSync !== false,
      },
      prefs,
      quests,
    };
  }

  btnBackup.addEventListener("click", async () => {
    const password = backupPassword.value;
    if (password.length < MIN_PASSWORD_LENGTH) {
      setBackupStatus(`Password needs at least ${MIN_PASSWORD_LENGTH} characters.`, "error");
      return;
    }
    btnBackup.disabled = true;
    setBackupStatus("Encrypting…");
    try {
      const payload = await collectBackupData();
      const envelope = await encryptBackup(payload, password);
      const blob = new Blob([JSON.stringify(envelope)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      link.href = url;
      link.download = `tcq-backup-${stamp}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setBackupStatus("Encrypted backup downloaded.", "ok");
    } catch (error) {
      setBackupStatus(`Backup failed: ${(error && error.message) || String(error)}`, "error");
    } finally {
      btnBackup.disabled = false;
    }
  });

  btnRestorePick.addEventListener("click", () => {
    restoreFile.value = "";
    restoreFile.click();
  });

  restoreFile.addEventListener("change", async () => {
    const file = restoreFile.files && restoreFile.files[0];
    if (!file) return;
    const password = backupPassword.value;
    if (password.length < MIN_PASSWORD_LENGTH) {
      setBackupStatus(`Enter the backup password (at least ${MIN_PASSWORD_LENGTH} characters) first.`, "error");
      return;
    }
    btnRestorePick.disabled = true;
    setBackupStatus("Decrypting…");
    try {
      const text = await file.text();
      let envelope = null;
      try {
        envelope = JSON.parse(text);
      } catch (error) {
        throw new Error("Backup file is not valid JSON.");
      }
      const data = await decryptBackup(envelope, password);
      if (!data || typeof data !== "object") throw new Error("Backup payload is empty.");

      const stored = await chrome.storage.local.get(["tcqSinkConfig", "tcqDeviceId"]);
      const currentConfig = (stored && stored.tcqSinkConfig) || {};
      const incomingConfig = data.config && typeof data.config === "object" ? data.config : {};
      // The ingest key is deliberately never written into a backup; keep the
      // local one so a restore can never lock the collector out of its sink.
      const mergedConfig = {
        ...currentConfig,
        ...incomingConfig,
        apiKey: currentConfig.apiKey || "",
      };
      await chrome.storage.local.set({ tcqSinkConfig: mergedConfig });

      if (data.deviceId && !(stored && stored.tcqDeviceId)) {
        await chrome.storage.local.set({ tcqDeviceId: String(data.deviceId) });
      }

      const prefs = data.prefs && typeof data.prefs === "object" ? data.prefs : {};
      await send({ action: "collectorApplyPrefs", prefs });

      if (Array.isArray(data.quests)) {
        await chrome.storage.local.set({
          tcqQuestsCache: { updatedAt: Date.now(), quests: data.quests.slice(0, 500) },
        });
      }

      const [configResponse] = await Promise.all([
        send({ action: "collectorGetConfig" }),
        send({ action: "collectorStatus" }),
      ]);
      renderConfig(configResponse);
      await send({ action: "collectorSync" });
      setBackupStatus(
        `Restored ${Object.keys(prefs).length ? "prefs, " : ""}${Array.isArray(data.quests) ? data.quests.length : 0} quest(s) and settings.`,
        "ok",
      );
    } catch (error) {
      const message = (error && error.message) || String(error);
      setBackupStatus(
        message === "The operation failed for an operation-specific reason" || /decrypt/i.test(message)
          ? "Wrong password or corrupted backup."
          : `Restore failed: ${message}`,
        "error",
      );
    } finally {
      btnRestorePick.disabled = false;
    }
  });

  load();
})();
