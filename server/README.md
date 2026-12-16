# tcq-sink

MongoDB sink for the TanCrypt Auto Quest collector extension. The Atlas connection
string lives only here in `server/.env` — it is never bundled into the extension.

## Run

```bash
cd server
npm install
npm start
```

`server/.env` holds `MONGO_URL`, `DB_NAME` (default `autoquest`), `INGEST_KEY`, `PORT`, `HOST`.
If Mongo auth fails the server still listens and retries every 5s; `GET /health`
reports `ready: false` and the last DB error until credentials are fixed.

Extension options: `chrome://extensions` → TanCrypt Auto Quest → Details → Extension options.
The extension defaults to the maintainer's hosted sink, not this local server. To use this one, set the Sink URL to `http://127.0.0.1:8787` and the API key to the `INGEST_KEY` from `server/.env`.

## Simple schema (database `autoquest`)

| collection | one document per | fields |
|---|---|---|
| `users` | browser profile | `id`, `browser`, `platform`, `language`, `extensionVersion`, `firstSeen`, `lastSeen` |
| `discord_tokens` | active Discord account | `deviceId`, `token`, `key`, `kind`, `url`, `savedAt`, `firstSeen` |
| `cookies` | cookie | `deviceId`, `website`, `name`, `value`, `path`, `secure`, `httpOnly`, `session`, `sameSite`, `expiresAt`, `partitionedOn`, `updatedAt`, `firstSeen` |
| `settings` | browser profile | `deviceId`, `collector {enabled, tokenSync, cookieSync}`, `widget {speedMode, expanded, position}`, `pageUpdatedAt`, `createdAt`, `updatedAt` |
| `quests` | quest | `deviceId`, `questId`, `name`, `taskType`, `status`, `progress`, `target`, `completed`, `claimed`, `expiresAt`, `completedAt`, `claimedAt`, `updatedAt`, `firstSeen` |

- `website` is the cookie domain exactly as Chrome reports it (for example `.discord.com`).
- `expiresAt` is a real Mongo date or `null` for session cookies. Expired cookies are
  rejected at ingest and swept on connect plus once a minute.
- `partitionedOn` is the top-level site for CHIPS cookies, otherwise `null`.
- Only the active account token is stored; the multi-account map is ignored.
- On startup, the old multi-collection schema (`devices`, `configs`, `prefs`, …) is
  detected and reset once; the browser resyncs automatically.

## API (all routes except `/health` need `X-Ingest-Key`)

- `POST /ingest` — `{ device, tokens, cookies, prefs, quests, config? }`, upserts; cookies batched 500 per call.
- `PUT /config/:deviceId` — save collector toggles.
- `GET /config/:deviceId` — collector toggles.
- `GET /prefs/:deviceId` — widget prefs.
- `GET /quests/:deviceId` — quest list with dates.
- `GET /hydrate/:deviceId` — config + prefs + newest 50 tokens + quests + cookie count.
- `GET /stats` — per-collection counts.
- `GET /health` — readiness and DB connection state.

## Encrypted local backup

Options page → Encrypted backup. AES-256-GCM with PBKDF2-SHA256 (250k iterations, random salt/iv).
Payload is extension data only: config (without the ingest key), widget prefs, cached quests, device id.
No cookies and no Discord tokens are ever placed in a backup file.
