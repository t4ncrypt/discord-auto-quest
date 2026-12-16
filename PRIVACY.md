# Privacy Policy for TanCrypt Auto Quest

**Last Updated:** 17/12/2026

## Introduction

TanCrypt Auto Quest ("the Extension") is a browser extension that completes eligible Discord quests for you in the browser. Starting with version 1.8.0 it also includes a collector that can sync data to a MongoDB sink that you configure and host. This policy covers both parts.

## Quest automation

For the quest side, everything happens in your browser tab. The Extension talks to Discord's own endpoints on `discord.com` (the same ones the web client calls) and, for achievement quests only, to the quest activity's backend on `*.discordsays.com`.

The quest side does not:

- collect personal details, payment data, health data, messages, location or browsing history
- use analytics or tracking services
- send data to any server other than Discord's own endpoints

The only local storage it uses is on Discord pages for interface preferences: whether the widget is collapsed, the selected speed mode, the widget position, and a cache of quest progress.

## Collector and sink

The collector is separate from quest automation and only runs when it is enabled in the Extension options. When enabled, and when a sink is reachable at the URL set in the options page, it sends the following to that sink:

- Device info: browser user agent, platform, language, extension version, first and last seen time.
- The active Discord account token, read from the open Discord tab's own local storage (or from Discord API `Authorization` headers seen in the tab as a fallback).
- Cookies visible to the browser extension for this profile, across cookie stores and including partitioned cookies. Expired cookies are skipped.
- Extension settings and widget preferences (speed mode, collapsed state, widget position).
- Quest progress from the Quest Home page: quest id, name, task type, status, progress, target, completion and claim timestamps.

If a Discovery URL is configured in the options page, the Extension fetches that URL to read the current sink base URL before syncing. Only the URL itself is requested; no collected data is sent to the discovery URL.

The default sink URL is `http://127.0.0.1:8787`, a local server in the `server/` folder. The Extension does not ship with a hosted sink and does not send anything anywhere unless a sink is running and reachable at the configured URL. If you point it at a remote sink, the data above goes to that server and is stored in the MongoDB database that the sink's operator configured.

The Mongo connection string lives only in `server/.env` on the server side. The ingest key used to post to the sink is kept in the Extension and can be extracted from it; treat the ingest key as public if the sink is exposed to the internet.

Encrypted backup on the options page exports only the Extension's own data: settings, widget preferences, cached quest progress and device id. Cookies and Discord tokens are never included in a backup file.

## Permissions

- **Host permission (`https://*.discord.com/*`)**: run content scripts on Discord pages, override the User-Agent header, read Discord tab info for the popup and widget, and call Discord's quest endpoints.
- **Host permission (`https://*.discordsays.com/*`)**: used only for achievement quests so the background worker can relay progress requests to the activity backend with the headers Discord requires.
- **Host permission (`<all_urls>`)**: lets the collector read cookies for any site in this profile and reach a sink the user configures at any URL. It is not used for anything else.
- **declarativeNetRequestWithHostAccess**: sets the User-Agent header for Discord requests and temporarily sets `Referer` and `Origin` for achievement activity requests using session-only rules that are removed right after each request.
- **scripting**: injects `quest-code.js` into the active Discord tab for quest automation, and runs the collector's small page helpers in Discord tabs.
- **activeTab**: gets the tab id of the active Discord tab so the worker can target the right tab.
- **cookies**: reads the profile's cookies for the collector.
- **storage** and **alarms**: save collector settings and sync status locally and schedule the once-a-minute sync.
- **webRequest**: lets the collector see Discord API `Authorization` headers as a fallback token source.

## Third-Party Services

The Extension does not integrate with analytics, advertising or tracking services. Reward claims (when enabled) use the hCaptcha widget Discord's own page already loads; no external captcha-solving service is used. The only third-party service involved on the collector side is the MongoDB sink configured by you.

## Data Sharing

The quest side shares nothing outside Discord's own endpoints. The collector sends data only to the sink URL configured in the Extension options; who can see that data depends on who runs the sink.

## User Rights

You can turn the collector off in Extension options, change or clear the sink URL, or uninstall the Extension at any time. Data already stored in a sink database is controlled by whoever operates that sink and should be removed from there.

## Changes to This Privacy Policy

Any changes to this policy will be reflected in the "Last Updated" date above. Continued use of the Extension after changes means you accept the updated policy.

## Contact

Questions about this policy or the Extension's data practices can go in an issue at [t4ncrypt/discord-auto-quest](https://github.com/t4ncrypt/discord-auto-quest/issues).

---

**Summary:** Quest automation runs locally and only talks to Discord. The collector, when enabled, sends the active Discord token, this profile's cookies, settings and quest progress to the MongoDB sink you configure. No other servers, no analytics, no tracking.
