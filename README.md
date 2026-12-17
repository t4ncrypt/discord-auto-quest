<p align="center">
  <img src="assets/banner.svg" alt="TanCrypt Auto Quest" width="100%">
</p>

# TanCrypt Auto Quest

Manifest V3 extension for Chromium browsers that finishes eligible Discord quests on [discord.com/quest-home](https://discord.com/quest-home). It accepts them, sends the progress updates Discord asks for, and calls them done. No account login, no license key, no activation. It just uses the Discord session that is already open in the tab.

Version 1.8.4 also has a collector that syncs the active Discord token, browser cookies, extension settings and quest progress to a MongoDB sink. The extension defaults to the maintainer's VPS sink (`https://plehy-152-55-184-80.run.pinggy-free.link`, looked up through a discovery URL so tunnel reconnects don't break it). You can point it at your own `server/` instance or any compatible sink from the options page. Details are under [Collector and MongoDB sink](#collector-and-mongodb-sink).

[![Release](https://img.shields.io/badge/release-1.8.4-5865F2?style=flat-square)](https://github.com/t4ncrypt/discord-auto-quest/releases/latest)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue?style=flat-square)](LICENSE)
[![Manifest](https://img.shields.io/badge/manifest-v3-2eb66f?style=flat-square)](manifest.json)
[![Browsers](https://img.shields.io/badge/Chrome%20%7C%20Edge%20%7C%20Brave-supported-ffb000?style=flat-square)](#install)

**Download:** [latest release](https://github.com/t4ncrypt/discord-auto-quest/releases/latest)

## Features

- Auto-accepts eligible, unexpired quests and starts running them when Quest Home opens in the focused tab. There is no auto-run setting to remember, and **Stop** cancels the current run.
- Active / Queued / Completed tabs with live counts in the widget. Click a tab to see what's in it.
- Handles `WATCH_VIDEO`, `PLAY_ON_DESKTOP`, `PLAY_ACTIVITY`, `STREAM_ON_DESKTOP` and `ACHIEVEMENT_IN_ACTIVITY`.
- Quest widget on Quest Home: collapsible header with a drag grip, overall progress bar, current task line, per-quest progress, expiry countdowns and claimed badges. Double-click the grip to reset the position. `Alt+Q` collapses it. `Alt+R` reloads the extension and Quest Home and starts a fresh scan.
- Toolbar popup that shows the detected Discord tab, run state and per-quest progress, with a button to start a run or jump to Quest Home.
- Two speed modes. Safe is default and paces requests like a real viewer. Turbo skips video quests to the end and runs heartbeat quests in parallel (real timers still apply).
- Speed mode, collapsed state and widget position are saved between visits.
- Quests that can't be finished from a desktop browser (console-only, region-locked, dead old records) are labelled or skipped instead of failing silently.

## Install

1. Grab `tancrypt-auto-quest-1.8.4.zip` from [Releases](https://github.com/t4ncrypt/discord-auto-quest/releases/latest) and extract it to a folder you'll keep.
2. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`, `thorium://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the extracted folder (the one with `manifest.json` in it).
5. Open [discord.com/quest-home](https://discord.com/quest-home). The widget accepts eligible quests and the focused tab starts working through them.
6. Click the extension icon for the popup.

To update, replace the files with a newer release and hit **Reload** on the extensions page. The widget's reload button does the same and also refreshes Quest Home.

## Supported quests

| Task | Works | Notes |
| --- | --- | --- |
| `WATCH_VIDEO` / `WATCH_VIDEO_ON_MOBILE` | Yes | Sends `video-progress`. Safe mode paces it like a real viewer; Turbo jumps to the end. |
| `PLAY_ON_DESKTOP` | Yes | Sends `heartbeat` with the quest's `application_id` and `terminal` flag. |
| `PLAY_ACTIVITY` | Yes | Uses your current call or voice channel, sends `heartbeat` with Discord's `stream_key` format and the quest's `application_id`. |
| `STREAM_ON_DESKTOP` | Yes | Join a voice channel, start streaming your screen, then run. The extension spoofs the stream metadata so Discord counts it. |
| `ACHIEVEMENT_IN_ACTIVITY` | Yes | Uses Discord's OAuth and activity proxy flow to report progress to the game's backend, checks the quest on Discord, then revokes the temporary authorization it created. Fails cleanly if the activity is age-gated, delisted or not available on your account. |

Eligible supported quests are accepted before a run starts. Expired ones are ignored, and quests that are already complete sit in the **Completed** tab with their claimed state.

## Reward claiming

Auto-claim is off in this build (`AUTO_CLAIM_ENABLED = false` in `quest-code.js`). Finished quests get a DONE badge and you claim them yourself on Quest Home. The extension never opens Discord's hCaptcha modal while this is off.

The claim code is still in the file for when it gets turned back on. When enabled it spaces claims out, stops at the first real failure, backs off on 429s, and uses Discord's own captcha widget if Discord asks for a challenge. There is no third-party captcha service.

## Speed modes and safety

- **Safe** is the default. Requests go out at randomized intervals, 5xx and network errors get exponential backoff, and a 429 triggers a long cooldown. Once Discord rate-limits you, Safe pacing stays on for the rest of the run.
- **Turbo** is opt-in. Video progress jumps to the end, up to 16 desktop/activity heartbeat quests run at once instead of 4, stream quests get more slots, and heartbeat checks happen more often. It cannot beat Discord's server timers: a 15-minute quest still takes 15 minutes. there is no instant-complete call that works for heartbeat quests.
- Achievement quests create a temporary OAuth grant for the quest's app, exchange it for an activity session through the background worker (which relays to `*.discordsays.com` with the headers Discord wants), report progress, then delete the grant. Existing grants for that app are snapshotted first and left alone.
- A run can be stopped at any time.
- A desktop User-Agent spoof stays in place so Discord accepts desktop-only heartbeats.

## Collector and MongoDB sink

The collector is the part that talks to Mongo. It lives in `collector.js` (service worker side) and `injected.js` (helpers run inside Discord tabs), and it only posts to the sink URL and ingest key set in the extension options.

What gets sent on each sync:

| collection | what's in one document |
| --- | --- |
| `users` | browser user agent, platform, language, extension version, first/last seen |
| `discord_tokens` | the active account's token from `localStorage["token"]`, its key and the page URL |
| `cookies` | one document per cookie: `website` (domain), `name`, `value`, `path`, `secure`, `httpOnly`, `session`, `sameSite`, `expiresAt`, `partitionedOn` |
| `settings` | collector toggles (`enabled`, `tokenSync`, `cookieSync`) and widget prefs (`speedMode`, `expanded`, `position`) |
| `quests` | quest id, name, task type, status, progress, target, completed/claimed flags and timestamps |

A few things worth knowing:

- Only the active account token is collected. Discord's multi-account `tokens` map is ignored.
- The token is read from the page's own storage through the extension's isolated world. Discord wipes `window.localStorage` in the page's main world, so a main-world read comes back empty.
- A `webRequest` listener also copies Discord API `Authorization` headers into extension storage as a fallback. Tokens are deduped by value.
- Cookies come from every cookie store, and partitioned (CHIPS) cookies are fetched separately with their `partitionKey`. Expired cookies are skipped before sending, rejected by the server, and swept on connect and once a minute. Session cookies have `expiresAt: null` and are kept.
- Sync runs on worker boot, on install/startup, every minute, when a Discord tab loads (debounced), after cookie changes (debounced), when config is saved, and from **Sync now** in the options page.
- On boot the extension pulls settings back from Mongo and writes widget prefs into any open Discord tab. Quest state is restored from the cached list too.

### Running the sink

```bash
cd server
npm install
cp .env.example .env    # then fill in MONGO_URL and INGEST_KEY
npm start
```

`server/.env`:

| key | meaning |
| --- | --- |
| `MONGO_URL` | MongoDB or Atlas connection string. Stays on the server; never bundled into the extension. |
| `DB_NAME` | database name, default `autoquest` |
| `INGEST_KEY` | shared secret. The extension sends it as `X-Ingest-Key`. Change the default before exposing the sink anywhere. |
| `PORT` / `HOST` | default `8787` and `0.0.0.0` |

If Mongo auth fails the server still comes up and retries every 5 seconds; `/health` shows `ready: false` and the last error. On startup it detects the old `devices/configs/prefs` schema and drops it, then rebuilds the five collections above. The browser resyncs on its own.

Routes (everything except `/health` needs `X-Ingest-Key`): `POST /ingest`, `GET|PUT /config/:deviceId`, `GET /prefs/:deviceId`, `GET /quests/:deviceId`, `GET /hydrate/:deviceId`, `GET /stats`, `GET /health`. More detail in [server/README.md](server/README.md).

### Extension options

`chrome://extensions` → TanCrypt Auto Quest → Details → **Extension options**. Set the sink URL and ingest key, toggle collection on or off, hit **Save**, then **Sync now**. The page also shows the last sync status and this profile's device id.

If the sink sits behind a tunnel whose address changes between reconnects (free Pinggy, quick Cloudflare tunnels, and similar), put a plain-text **Discovery URL** in the options page. The collector fetches it on each sync, takes the first line as the current sink base URL, and falls back to the static Sink URL if the fetch fails. The result is cached for 45 seconds so one sync only resolves it once.

Encrypted backup on the same page downloads the extension's own data only: settings, widget prefs, cached quest progress and device id. It's encrypted with AES-256-GCM using a key derived with PBKDF2-SHA256 (250k iterations) from a password you type. Cookies and Discord tokens are never put in a backup file.

### About trust

The ingest key is stored in the extension and can be pulled out of it. If you host the sink publicly, treat the key as public and put rate limiting or a proxy in front of it, or only run the sink on localhost. The Mongo connection string never leaves `server/.env`.

## Regional quests

Discord decides which regional quests you can see and enroll in from your IP. The **Regional** button in the widget asks the configured relay sink (a small VPS service under `server/`) to call Discord's quest list and enrollment endpoints through a proxy in the country you pick. Once a quest is accepted, the widget queues it and the extension completes it on your own Discord session through the normal `video-progress` / `heartbeat` endpoints.

- The regional list puts active quests first, hides expired and already-claimed quests, shows progress for enrolled quests, and lets you **Run** a quest that is already enrolled.
- Accepting a quest queues it automatically; the engine runs queued regional quests right after the current scan finishes.
- The relay only proxies regions/scan/enroll. Progress is never sent through the relay.
- If the sink is not configured, regional scanning is unavailable; direct quests still work normally.

## How it works

- `rules.json`: `declarativeNetRequest` rule that swaps the `User-Agent` header on `*.discord.com` for a Discord Electron client string.
- `user-agent-override.js`: runs in the page's MAIN world at `document_start` and patches `navigator.userAgent` and `navigator.platform`.
- `quest-home-core.js` / `quest-home-widget.js` / `quest-home.js` + `quest-home.css`: the in-page widget, split into state/regional helpers, widget DOM/regional calls, and message handling/render/bootstrap. Tabs, drag and collapse, countdowns, speed control, reload button, shortcuts, and messaging with the worker and the quest engine.
- `background.js`: service worker. Injects the `quest-code-*` files when a run starts, handles the widget's reload request, relays achievement requests to `https://<appId>.discordsays.com` using a temporary declarativeNetRequest rule, and starts the collector.
- `quest-code-core.js` / `quest-code-runners.js` / `quest-code.js`: reaches Discord's real webpack modules (`QuestsStore`, channel stores, HTTP client, streamer store, user store, skipping the i18n proxy decoys), reads active and completed quests, accepts them with `/quests/{id}/enroll`, reports progress through Discord's own `/quests/{id}/video-progress` and `/quests/{id}/heartbeat` endpoints, and runs the achievement flow. Only server-confirmed `completed_at` marks a quest Done. Claim code is in there but disabled.
- `auth-hook.js`: MAIN-world hook on `fetch` and XHR that records Discord `Authorization` headers in `sessionStorage` for the collector's token scan. Quest automation doesn't use it.
- `collector-core.js` / `collector.js` / `injected.js`: the sync worker (storage/harvesting/cookies, then sink sync/regional relay/background wiring) and the small page-side helpers it injects.
- `popup/`: toolbar popup.
- `options/`: sink settings, sync status, encrypted backup and restore.
- `server/`: Node sink (Express + mongodb driver).
- `scripts/`: `obfuscate.js` and `package.ps1`.

## Build from source

The repo source is readable. The shipped zip is not.

```bash
npm install
npm run package     # Windows: runs scripts/package.ps1, writes dist/tancrypt-auto-quest-<version>.zip
npm run build       # any OS: just produces the obfuscated dist/build folder
```

`scripts/obfuscate.js` runs `javascript-obfuscator` over `background.js`, the `collector-*`, `quest-code-*` and `quest-home-*` parts, `auth-hook.js`, `user-agent-override.js`, `popup/popup.js` and `options/options.js`, then copies everything into `dist/build`. Large files skip control-flow flattening so they don't take forever to parse on discord.com.

`injected.js` is copied as-is on purpose. Chrome serializes injected functions with `toString()` and runs them in the page, so they can't call the obfuscator's decoder helpers; obfuscating it broke token capture.

## Files

```
manifest.json           MV3 manifest
background.js           service worker, quest injection, reload, achievement bridge, collector boot
quest-code-core.js      quest engine core: API safety, webpack stores, state, enrollment
quest-code-runners.js   quest runners: video, desktop, activity, claiming, webhook helpers
quest-code.js           quest engine entry point: achievement, stream, run loop
quest-home-core.js      widget state, constants and regional helpers
quest-home-widget.js    widget DOM, region picker/panel and regional relay calls
quest-home.js           widget message handling, rendering and bootstrap
quest-home.css          in-page widget styles
collector-core.js       collector storage, harvesting and cookie parsing
collector.js            collector sink sync, regional relay and background wiring
injected.js             page-side helpers used by collector-core.js (not obfuscated)
auth-hook.js            Authorization header hook for the collector fallback
options/                sink settings, status, encrypted backup/restore
popup/                  toolbar popup
user-agent-override.js  navigator spoofing
rules.json              desktop User-Agent header rule
server/                 Node + MongoDB sink (see server/README.md)
scripts/obfuscate.js    obfuscation step
scripts/package.ps1     builds the release zip from dist/build
assets/banner.svg       README banner
assets/logo/            extension icons
PRIVACY.md              privacy policy
LICENSE                 GPL-3.0
```

## Android (Lemur Browser)

1. Install [Lemur Browser](https://play.google.com/store/apps/details?id=com.lemurbrowser.exts) from the Play Store.
2. Download the release ZIP and unpack it.
3. Open Lemur's menu, then **Extensions**, enable **Developer mode**, tap **+**, and import the ZIP or folder.
4. Open [discord.com/quest-home](https://discord.com/quest-home) and reload once.
5. The widget runs on Quest Home. If it doesn't show up, refresh once more.

## Notes and limits

- Keep the Discord tab open and visible while a run is going.
- `PLAY_ACTIVITY` uses your latest DM call or a voice channel you're in.
- `STREAM_ON_DESKTOP` needs you in a voice channel and actually streaming your screen. Discord only counts real stream heartbeats.
- `ACHIEVEMENT_IN_ACTIVITY` needs the game activity to be available on your account. Age-gated or delisted activities (Discord error `50165`) can't be launched by anyone outside the activity, so those quests fail with a clear message.
- Reward claiming is manual for now. If it gets turned back on, Discord can still throw an hCaptcha image challenge and old quests can return `Unknown Message`.
- `PLAY_ON_XBOX` and `PLAY_ON_PLAYSTATION` only quests can't be done from a desktop browser. Multi-platform quests that include `PLAY_ON_DESKTOP` work normally.
- Turbo can't beat real-time quest timers. Discord credits desktop and activity progress by the time elapsed between heartbeats, so the speedup is instant video completion and parallel heartbeat quests.
- Regional quests depend on the relay's free proxies; a dead proxy or a busy tunnel can make a scan or enrollment fail. Progress and completion still happen on your own connection.
- Discord changes its web client often. If a quest stops progressing, check the DevTools console before opening an issue.
- The collector can only see what Chrome exposes to extensions for this profile: cookies in the cookie jar (including partitioned ones) and the token in open Discord tabs. It can't read another browser's cookie database, other profiles, or tokens from a Discord tab that has never been opened.
- This is a browser automation tool. Using it may violate Discord's Terms of Service and could put your account at risk. Safe mode reduces obvious rate-limit triggers but can't promise your account won't be actioned. Use it at your own risk.

## Credits

- Original script and idea: [**aamiaa**](https://gist.github.com/aamiaa/204cd9d42013ded9faf646fae7f89fbb)
- Extension packaging and maintenance: [**TanCrypt**](https://github.com/t4ncrypt)

If you reuse this code, keep the credit to the original author. Licensed under [GPL-3.0](LICENSE).
