<p align="center">
  <img src="assets/banner.svg" alt="TanCrypt Auto Quest" width="100%">
</p>

# TanCrypt Auto Quest

A free, open-source Manifest V3 extension for Chromium browsers that finishes eligible Discord quests directly from the quest board. No server, no account login, no license keys, no tokens — it reuses the Discord web session already open in your browser.

[![Release](https://img.shields.io/badge/release-1.3.0-5865F2?style=flat-square)](https://github.com/t4ncrypt/discord-auto-quest/releases/latest)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue?style=flat-square)](LICENSE)
[![Manifest](https://img.shields.io/badge/manifest-v3-2eb66f?style=flat-square)](manifest.json)
[![Browsers](https://img.shields.io/badge/Chrome%20%7C%20Edge%20%7C%20Brave-supported-ffb000?style=flat-square)](#install)

**Download:** [latest release](https://github.com/t4ncrypt/discord-auto-quest/releases/latest)

## Features

- **Sleek quest widget** on `discord.com/quest-home` — collapsible pill, animated progress bar, per-quest status, overall progress, and a live summary.
- **Extension popup** — detects your Discord tab, shows live run status and per-quest progress, and lets you start a run without switching tabs.
- **Handles video, desktop, activity, and stream quests** with Discord's current API format (including the `application_id` desktop heartbeat).
- **Speed modes**
  - **Safe (default)** — human-paced requests with jitter, retry with exponential backoff, and automatic slowdown on HTTP 429 or 5xx. If Discord rate-limits you, Turbo turns itself off for the rest of the run.
  - **Turbo** — completes video quests instantly and checks heartbeat quests faster. Desktop/activity quests are still bounded by Discord's server-side timers, so they cannot be truly instant.
- **Stop anytime** — the Run button becomes a Stop button while a run is active.
- **Drag, collapse, and remember** — move the widget anywhere, collapse it to a pill, toggle with `Alt+Q`; state is remembered locally.
- **Clear about limits** — achievement quests are detected and marked "manual" instead of being silently skipped.
- **Copy JSON** — copy current quest progress as JSON for debugging.
- **Zero backend** — no license server, no activation, no data collection, no tracking.

## Install

1. Grab `tancrypt-auto-quest-1.3.0.zip` from [Releases](https://github.com/t4ncrypt/discord-auto-quest/releases/latest) and extract it to a folder you'll keep.
2. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the extracted folder (the one with `manifest.json` in it).
5. Open [discord.com/quest-home](https://discord.com/quest-home) and accept the quests you want.
6. Click the extension icon to open the popup, or press **Run quests** in the widget at the top-right of Quest Home.

To update, replace the extracted files with a newer release and hit **Reload** on the extensions page.

## Supported quests

| Task | Works | Notes |
| --- | --- | --- |
| `WATCH_VIDEO` / `WATCH_VIDEO_ON_MOBILE` | Yes | Sends `video-progress`. Safe mode paces like a real viewer; Turbo jumps to the end. |
| `PLAY_ON_DESKTOP` | Yes | Sends `heartbeat` with the quest's `application_id` and `terminal` flag. |
| `PLAY_ACTIVITY` | Yes | Needs you in a voice channel or call; sends `heartbeat` with `stream_key`. |
| `STREAM_ON_DESKTOP` | Yes | Join a voice channel and start streaming your screen, then run. The extension spoofs the stream metadata so Discord counts it. |
| `ACHIEVEMENT_IN_ACTIVITY` | No | Shown as **manual** — Discord checks the achievement in-game; a browser extension cannot complete it. |

Quests must be accepted first. The extension only touches quests that are enrolled, not expired, and not already completed.

## Speed modes & safety

- **Safe mode is the default.** Requests use randomized timing, exponential backoff on 5xx/network errors, and a long cooldown on HTTP 429. A rate-limit warning disables Turbo for the remainder of the run.
- **Turbo mode is opt-in** and only speeds up what Discord allows client-side: video progress and heartbeat frequency. There is no fake "instant complete" call that works for heartbeat quests because Discord's server tracks elapsed time.
- You can stop a run at any time.
- No account credentials or tokens are read, stored, or sent anywhere. The extension only calls the same Discord endpoints the web client already uses.
- The desktop User-Agent spoof is kept so Discord accepts desktop-only quest heartbeats.

## Regional quests

Discord decides which regional quests you see from your IP address. This extension cannot change your IP and does not ship a VPN. Use a real VPN in the target country, reload Quest Home, then run the quests. The globe button in the widget shows a reminder and a quick reload button.

## How it works

- `rules.json` — `declarativeNetRequest` rule that replaces the `User-Agent` header on `*.discord.com` with a Discord Electron client string.
- `user-agent-override.js` — runs in the page's MAIN world at `document_start` and patches `navigator.userAgent` / `navigator.platform`.
- `quest-home.js` / `quest-home.css` — renders the in-page widget, handles drag/collapse, speed toggle, stopping, and talks to the background worker and `quest-code.js`.
- `background.js` — injects `quest-code.js` into the active Discord tab when a run starts.
- `quest-code.js` — reaches Discord's webpack modules (`QuestsStore`, channel stores, HTTP client, streamer store), reads active quests, and calls Discord's own `/quests/{id}/video-progress` and `/quests/{id}/heartbeat` endpoints with safe pacing.
- `popup/` — toolbar popup showing detected tab, live run status, per-quest progress, and Run / Go to Quest Home buttons.

Everything happens inside the tab. The only network requests are the same Discord API calls the web client makes.

## Files

```
manifest.json           MV3 manifest
background.js           service worker, injects quest-code.js
quest-code.js           quest lookup and completion loop
quest-home.js           in-page widget logic
quest-home.css          in-page widget styles
popup/popup.html        toolbar popup
popup/popup.css         popup styles
popup/popup.js          popup logic
user-agent-override.js  navigator spoofing
rules.json              desktop User-Agent header rule
assets/banner.svg       README banner
assets/logo/            extension icons
scripts/package.ps1     builds the release zip locally
PRIVACY.md              privacy policy
LICENSE                 GPL-3.0
```

## Android (Lemur Browser)

1. Install [Lemur Browser](https://play.google.com/store/apps/details?id=com.lemurbrowser.exts) from the Play Store.
2. Download the release ZIP and unpack it.
3. Open Lemur's menu → **Extensions** → enable **Developer mode** → **+** → import the ZIP or folder.
4. Open [discord.com/quest-home](https://discord.com/quest-home), accept a quest, choose **Playing on Desktop**, then refresh.
5. Tap **Run quests**. If the widget doesn't show up, refresh the page once more.

## Notes & limits

- Keep the Discord tab open and visible while quests are running.
- `PLAY_ACTIVITY` needs you in a voice channel or call.
- `STREAM_ON_DESKTOP` needs you in a voice channel and actively streaming your screen — Discord only counts real stream heartbeats.
- `ACHIEVEMENT_IN_ACTIVITY` must be earned manually in the game activity.
- VPN/regional quests require your own VPN in the target country.
- Discord changes its web client often. If a quest stops progressing, open DevTools and check the console before opening an issue.
- This is a browser automation tool. Using it may violate Discord's Terms of Service and could put your account at risk. Safe mode reduces obvious rate-limit triggers but cannot guarantee your account will not be actioned. Use at your own risk.

## Credits

- Original script and idea: [**aamiaa**](https://gist.github.com/aamiaa/204cd9d42013ded9faf646fae7f89fbb)
- Extension packaging and maintenance: [**TanCrypt**](https://github.com/t4ncrypt)

If you reuse this code, keep the credit to the original author. Licensed under [GPL-3.0](LICENSE).
