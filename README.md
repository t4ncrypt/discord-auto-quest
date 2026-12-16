<p align="center">
  <img src="assets/banner.svg" alt="TanCrypt Auto Quest" width="100%">
</p>

# TanCrypt Auto Quest

A Manifest V3 extension for Chromium browsers that finishes eligible Discord quests directly from the quest board. No server, no account login, no tokens — it reuses the Discord web session already open in your browser.

[![Release](https://img.shields.io/badge/release-1.2.6-5865F2?style=flat-square)](https://github.com/t4ncrypt/discord-auto-quest/releases/latest)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue?style=flat-square)](LICENSE)
[![Manifest](https://img.shields.io/badge/manifest-v3-2eb66f?style=flat-square)](manifest.json)
[![Browsers](https://img.shields.io/badge/Chrome%20%7C%20Edge%20%7C%20Brave-supported-ffb000?style=flat-square)](#install)

**Download:** [latest release](https://github.com/t4ncrypt/discord-auto-quest/releases/latest)

## What it does

- Picks up every accepted, uncompleted Discord quest and runs them one by one
- Handles video, desktop playtime, activity and stream quests
- Spoofs the Electron desktop user-agent so Discord accepts desktop-only heartbeats
- Adds a small floating panel on `discord.com/quest-home` with live progress per quest
- Includes a **Copy JSON** button to grab quest progress as JSON

## Install

1. Grab `tancrypt-auto-quest-1.2.6.zip` from [Releases](https://github.com/t4ncrypt/discord-auto-quest/releases/latest) and extract it to a folder you'll keep.
2. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the extracted folder (the one with `manifest.json` in it).
5. Open [discord.com/quest-home](https://discord.com/quest-home) and accept the quests you want.
6. Refresh the page, then click **Running Quests** in the bottom-right corner. Progress shows in the panel and in the console (`F12`).

To update, replace the extracted files with a newer release and hit **Reload** on the extensions page.

## Supported quests

| Task | Works | Notes |
| --- | --- | --- |
| `WATCH_VIDEO` / `WATCH_VIDEO_ON_MOBILE` | Yes | Sends `video-progress` until the target is reached |
| `PLAY_ON_DESKTOP` | Yes | Sends heartbeats with a desktop session |
| `PLAY_ACTIVITY` | Yes | Needs you in a voice channel or call |
| `STREAM_ON_DESKTOP` | Partly | Needs at least one other person in the voice channel |
| Achievement quests | No | Not handled |

Quests must be accepted first. The extension only touches quests that are enrolled, not expired, and not already completed.

## How it works

- `rules.json` — `declarativeNetRequest` rule that replaces the `User-Agent` header on `*.discord.com` with a Discord Electron client string.
- `user-agent-override.js` — runs in the page's MAIN world at `document_start` and patches `navigator.userAgent` / `navigator.platform`.
- `quest-home.js` — renders the floating button and progress panel, and talks to the background worker over `chrome.runtime.sendMessage`.
- `background.js` — injects `quest-code.js` into the current tab when you click the button.
- `quest-code.js` — reaches Discord's webpack modules (`QuestsStore`, channel stores, HTTP client), reads active quests, and calls Discord's own `/quests/{id}/video-progress` and `/quests/{id}/heartbeat` endpoints.

Everything happens inside the tab. The only network requests are the same Discord API calls the web client makes.

## Files

```
manifest.json           MV3 manifest
background.js           service worker, injects quest-code.js
quest-code.js           quest lookup and completion loop
quest-home.js           floating button + progress panel UI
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
5. Tap **Running Quests**. If the button doesn't show up, refresh the page once more.

## Notes & limits

- Keep the Discord tab open and visible while quests are running.
- `STREAM_ON_DESKTOP` and `PLAY_ACTIVITY` still need a voice channel with another person in it — the extension can't fake that part.
- Discord changes its web client often. If a quest stops progressing, open DevTools and check the console before opening an issue.
- This is a browser automation tool. Using it may violate Discord's Terms of Service and could put your account at risk. Use it at your own risk.

## Credits

- Original script and idea: [**aamiaa**](https://gist.github.com/aamiaa/204cd9d42013ded9faf646fae7f89fbb)
- Extension packaging and maintenance: [**TanCrypt**](https://github.com/t4ncrypt)

If you reuse this code, keep the credit to the original author. Licensed under [GPL-3.0](LICENSE).
