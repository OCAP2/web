# OCAP Web component

![Go Coverage](https://raw.githubusercontent.com/OCAP2/web/badges/.badges/main/coverage.svg)
![UI Coverage](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/OCAP2/web/badges/ui-coverage.json)

OCAP Web serves and plays back Arma 3 mission recordings. It supports both legacy JSON recordings and chunked Protobuf format for efficient streaming of large recordings.

## Installation

### Pre-built binaries

Download the latest release from [GitHub Releases](https://github.com/OCAP2/web/releases):

| Platform | Archive |
|----------|---------|
| Windows x64 | `ocap-webserver-windows-amd64.zip` |
| Linux x64 | `ocap-webserver-linux-amd64.tar.gz` |
| Linux ARM64 | `ocap-webserver-linux-arm64.tar.gz` |

Each archive contains the binary and required assets (markers, ammo icons).

### Build from source

Requires [Go 1.27.4+](https://golang.org/dl/) and [Node.js 24+](https://nodejs.org/).

```bash
# Build the frontend
cd ui && npm ci && npm run build && cd ..

# Build the server (frontend is embedded into the binary)
go build -o ocap-webserver ./cmd/ocap-webserver

# Or build everything via Docker
docker build -t ocap-webserver .
```

For development setup and workflow details, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Docker

Docker images are available for `linux/amd64` and `linux/arm64` architectures in two variants:

| Variant | Tag | Description |
|---------|-----|-------------|
| **Slim** (default) | `latest`, `v1.2.3` | Web server only |
| **Full** | `full`, `v1.2.3-full` | Web server + integrated Map Manager (GDAL, tippecanoe, pmtiles) |

The **full** variant includes all tools needed for the Map Manager — an admin page that processes Arma 3 map data (grad_meh exports) into PMTiles and MapLibre styles directly from the web UI. The server auto-detects the available tools at startup; no extra configuration is needed.

```bash
# Slim — just the web server
docker run --name ocap-web -d \
  -p 5000:5000/tcp \
  -e OCAP_SECRET="same-secret" \
  -e OCAP_CONVERSION_ENABLED="true" \
  -v ocap-records:/var/lib/ocap/data \
  -v ocap-maps:/var/lib/ocap/maps \
  -v ocap-database:/var/lib/ocap/db \
  ghcr.io/ocap2/web:latest

# Full — web server with integrated Map Manager
docker run --name ocap-web -d \
  -p 5000:5000/tcp \
  -e OCAP_SECRET="same-secret" \
  -e OCAP_CONVERSION_ENABLED="true" \
  -v ocap-records:/var/lib/ocap/data \
  -v ocap-maps:/var/lib/ocap/maps \
  -v ocap-database:/var/lib/ocap/db \
  ghcr.io/ocap2/web:full
```

### Volumes

| Path | Description |
|------|-------------|
| `/var/lib/ocap/data` | Recording storage (JSON and chunked formats) |
| `/var/lib/ocap/maps` | Map tiles ([download here](https://drive.google.com/drive/folders/1qtT0Fr4Dfwd48ihZNc8YN-xgxHchKoiu)) |
| `/var/lib/ocap/db` | SQLite database |

## Pelican Panel

A [Pelican Panel](https://pelican.dev/) egg is provided for deploying OCAP2 Web as a managed server instance. Import `egg-ocap2-web.json` in the Pelican admin panel under **Eggs → Import Egg**.

The egg uses the project's Docker image (`ghcr.io/ocap2/web`) directly. Persistent data (database, recordings, maps) is stored under `/home/container/` via Pelican's volume mount.

## Configuration

The configuration file is called `setting.json`. All settings can also be set via environment variables with the `OCAP_` prefix. Nested keys use underscores: `auth.sessionTTL` → `OCAP_AUTH_SESSIONTTL`.

```json
{
  "listen": "127.0.0.1:5000",
  "secret": "your-secret",
  "logger": true,
  "auth": {
    "sessionTTL": "24h",
    "adminSteamIds": ["76561198012345678"],
    "steamApiKey": ""
  },
  "customize": {
    "enabled": true,
    "websiteURL": "https://example.com",
    "websiteLogo": "https://example.com/logo.png"
  },
  "conversion": {
    "enabled": true,
    "interval": "5m"
  },
  "streaming": {
    "enabled": true
  },
  "cors": {
    "allowedOrigins": []
  }
}
```

### Server

| Setting | Env Var | Description | Default |
|---------|---------|-------------|---------|
| `listen` | `OCAP_LISTEN` | Server address | `127.0.0.1:5000` |
| `prefixURL` | `OCAP_PREFIXURL` | URL prefix for all routes | `""` |
| `secret` | `OCAP_SECRET` | Authenticates recording producers for uploads and streaming. With `auth.mode` `password`, it must differ from `auth.password`, which viewers hold | *required* |
| `logger` | `OCAP_LOGGER` | Also write logs to `ocap.log` (they always go to STDOUT) | `false` |
| `logLevel` | `OCAP_LOGLEVEL` | Minimum log level: `debug`, `info`, `warn`, `error`. Healthcheck requests are logged at `debug` | `info` |

### Paths

| Setting | Env Var | Description | Default |
|---------|---------|-------------|---------|
| `db` | `OCAP_DB` | Path to the private SQLite database, or an SQLite `file:` URI. Keep it outside directories served over HTTP, including `data` and `maps` | `data.db` |
| `data` | `OCAP_DATA` | Path to recording storage | `data` |
| `maps` | `OCAP_MAPS` | Path to map tiles | `maps` |
| `markers` | `OCAP_MARKERS` | Path to marker icons | `assets/markers` |
| `ammo` | `OCAP_AMMO` | Path to ammo icons | `assets/ammo` |
| `fonts` | `OCAP_FONTS` | Path to fonts | `assets/fonts` |
| `static` | `OCAP_STATIC` | Serve frontend from this directory instead of the embedded build | *embedded* |

> **Docker note:** The Docker image overrides path defaults to `/var/lib/ocap/...` and `/usr/local/ocap/...`. See [Volumes](#volumes) for the Docker-specific paths.

### Admin Authentication

Admin access uses Steam OpenID — no passwords. Admins authenticate via their Steam account and are authorized against an allowlist of Steam64 IDs.

| Setting | Env Var | Description | Default |
|---------|---------|-------------|---------|
| `auth.sessionTTL` | `OCAP_AUTH_SESSIONTTL` | How long admin sessions last | `24h` |
| `auth.sessionSecret` | `OCAP_AUTH_SESSIONSECRET` | Signs login tokens. Use a dedicated secret distinct from producer and viewer credentials. When empty, the server generates a key and stores it in `<database>.session-key`, readable only by its own account | `""` |
| `auth.adminSteamIds` | `OCAP_AUTH_ADMINSTEAMIDS` | Steam64 IDs authorized for admin access (comma-separated, no brackets, in env var) | `[]` |
| `auth.steamApiKey` | `OCAP_AUTH_STEAMAPIKEY` | Steam Web API key for fetching display names and avatars ([get one here](https://steamcommunity.com/dev/apikey)) | `""` |

The Steam API key is optional. Without it, the admin badge shows the raw Steam64 ID. With it, the admin's Steam profile picture and display name are shown.

### Agent API

`/api/v1/agent` serves the archive to scripts and language-model assistants as a catalog of named tools with JSON arguments and answers. It covers what the UI shows and downloads, mission analysis, player timelines, chat and events, positions at a moment, mission history, and the admin and CLI operations: conversion, reindexing, editing, deletion, precompression, archive checks and cleanup, live sessions, map imports, API keys and the audit log. `GET /api/v1/agent/guide` (also `/llms.txt`) describes every tool in Markdown. `GET /api/v1/agent/tools?format=mcp|anthropic|openai|openai-responses` returns the callable tools in a model client's own format. See [Agent API](docs/agent-api.md) for the contract.

| Setting | Env Var | Description | Default |
|---------|---------|-------------|---------|
| `api.enabled` | `OCAP_API_ENABLED` | Serve the agent API | `true` |
| `api.adminKeys` | `OCAP_API_ADMINKEYS` | API keys that act as admin (comma-separated in the env var) | `[]` |
| `api.viewerKeys` | `OCAP_API_VIEWERKEYS` | API keys that act as viewer (comma-separated in the env var) | `[]` |
| `api.publicURL` | `OCAP_API_PUBLICURL` | The server's address as clients reach it, prefix included, for absolute links in webhook payloads | `""` |
| `api.rateLimit.perMinute` | `OCAP_API_RATELIMIT_PERMINUTE` | Agent API calls per minute of one caller; `0` disables the limit | `120` |
| `api.rateLimit.expensivePerMinute` | `OCAP_API_RATELIMIT_EXPENSIVEPERMINUTE` | Calls per minute of one caller to tools that read a whole recording; `0` disables the limit | `20` |
| `api.webhooks` | `OCAP_API_WEBHOOKS` | Endpoints that receive signed recording events (a JSON array in the env var) | `[]` |
| `api.eventInterval` | `OCAP_API_EVENTINTERVAL` | How often the recording list is checked for events, at least `1s` | `10s` |
| `api.mapImportDir` | `OCAP_API_MAPIMPORTDIR` | Directory the `import_map` tool takes map exports from. Empty turns the tool off | `""` |
| `api.auditRetention` | `OCAP_API_AUDITRETENTION` | How long the audit log keeps an entry; `0` keeps every entry | `2160h` |

Send a key in the `X-API-Key` header or as `Authorization: Bearer <key>`. Configured keys and unrestricted managed keys also authorize the UI's REST routes with the same role. Each key must be at least 16 characters, contain no whitespace, and differ from `secret`, which stays the recording producers' credential.

Admins can also create keys on the admin page under **API keys**, with an optional expiry and a list of the agent tools a key is limited to. Those keys take effect at once, without a restart, and can be revoked there. The **Audit log** page lists every state-changing call made by an admin session or a key.

`ocap-webserver mcp --url https://ocap.example.com` serves the same tools to an MCP client, such as a desktop assistant, over stdio. It reads the key from `OCAP_API_KEY`.

### Customization

For a full theming guide with example themes and an AI prompt to generate your own, see [Customization Docs](docs/customization.md).

| Setting | Env Var | Description | Default |
|---------|---------|-------------|---------|
| `customize.enabled` | `OCAP_CUSTOMIZE_ENABLED` | Enable the customize endpoint | `false` |
| `customize.websiteURL` | `OCAP_CUSTOMIZE_WEBSITEURL` | Link on the logo to your website | `""` |
| `customize.websiteLogo` | `OCAP_CUSTOMIZE_WEBSITELOGO` | URL to your website logo | `""` |
| `customize.websiteLogoSize` | `OCAP_CUSTOMIZE_WEBSITELOGOSIZE` | Logo size | `32px` |
| `customize.disableKillCount` | `OCAP_CUSTOMIZE_DISABLEKILLCOUNT` | Hide kill counts in the UI | `false` |
| `customize.hideMapFilters` | `OCAP_CUSTOMIZE_HIDEMAPFILTERS` | Hide the map filter dropdown on the recording list | `false` |
| `customize.headerTitle` | `OCAP_CUSTOMIZE_HEADERTITLE` | Custom header title | `""` |
| `customize.headerSubtitle` | `OCAP_CUSTOMIZE_HEADERSUBTITLE` | Custom header subtitle | `""` |
| `customize.cssOverrides` | `OCAP_CUSTOMIZE_CSSOVERRIDES` | CSS variable overrides (JSON object, see below) | `{}` |

#### CSS Overrides

Override any CSS custom property to theme the UI without rebuilding. In `setting.json`:

```json
"cssOverrides": {
  "--accent-primary": "#fcb00d",
  "--bg-dark": "#1a2a1a",
  "--text-on-accent": "#1a2a1a"
}
```

Via environment variable (for Docker), pass a JSON string:

```bash
OCAP_CUSTOMIZE_CSSOVERRIDES='{"--accent-primary":"#fcb00d","--bg-dark":"#1a2a1a","--text-on-accent":"#1a2a1a"}'
```

Common variables:

| Variable | Description | Default |
|----------|-------------|---------|
| `--accent-primary` | Primary accent color (buttons, links, highlights) | `#4A9EFF` |
| `--accent-primary-dark` | Darker variant for gradients | `#3585dd` |
| `--accent-danger` | Danger/error color | `#FF4A4A` |
| `--accent-success` | Success color | `#2DD4A0` |
| `--accent-warning` | Warning color | `#FFB84A` |
| `--text-on-accent` | Text color on accent-colored buttons | `#fff` |
| `--bg-dark` | Main background | `#0a0f14` |
| `--bg-surface` | Card/panel background | `#151e2b` |
| `--text-primary` | Primary text color | `#e5ebf1` |
| `--side-blufor` | BLUFOR faction color (map markers) | `#00a8ff` |
| `--side-opfor` | OPFOR faction color | `#ff0000` |
| `--side-ind` | Independent faction color | `#00cc00` |
| `--side-civ` | Civilian faction color | `#c900ff` |

### Conversion

Large recordings can be automatically converted to chunked binary format for better performance.

| Setting | Env Var | Description | Default |
|---------|---------|-------------|---------|
| `conversion.enabled` | `OCAP_CONVERSION_ENABLED` | Enable automatic background conversion | `false` |
| `conversion.interval` | `OCAP_CONVERSION_INTERVAL` | How often to check for pending conversions | `5m` |
| `conversion.batchSize` | `OCAP_CONVERSION_BATCHSIZE` | Max recordings to convert per interval | `1` |
| `conversion.chunkSize` | `OCAP_CONVERSION_CHUNKSIZE` | Frames per chunk (~5 min at 1 fps) | `300` |
| `conversion.retryFailed` | `OCAP_CONVERSION_RETRYFAILED` | Retry previously failed conversions | `false` |

Startup returns interrupted conversions to pending before accepting requests, even when automatic conversion is off. You can then restart them from the admin page or the agent API. A retry keeps existing protobuf files until the server has built a replacement. If a retry is refused because the source is missing or unreadable, restore the original `.json.gz` before retrying.

### Streaming

Live mission data can be streamed to the server via WebSocket.

| Setting | Env Var | Description | Default |
|---------|---------|-------------|---------|
| `streaming.enabled` | `OCAP_STREAMING_ENABLED` | Enable the WebSocket streaming endpoint | `false` |
| `streaming.pingInterval` | `OCAP_STREAMING_PINGINTERVAL` | Interval between WebSocket keepalive pings | `30s` |
| `streaming.pingTimeout` | `OCAP_STREAMING_PINGTIMEOUT` | Timeout waiting for pong response | `10s` |
| `streaming.resumeGrace` | `OCAP_STREAMING_RESUMEGRACE` | How long a disconnected mission waits for its producer to resume before it is saved as partial | `5m` |
| `streaming.ackInterval` | `OCAP_STREAMING_ACKINTERVAL` | How often received messages are acknowledged to a resuming producer | `1s` |
| `streaming.maxSessions` | `OCAP_STREAMING_MAXSESSIONS` | Missions ingested at once (each is held in memory until saved); a producer turned away retries. `0` = no limit | `0` |
| `streaming.protobufOnly` | `OCAP_STREAMING_PROTOBUFONLY` | Store streamed recordings only as protobuf, without the v1 `.json.gz` copy and the debug `manifest.json`. Their v1 JSON download is generated on request | `false` |
| `streaming.disableV1Fallback` | `OCAP_STREAMING_DISABLEV1FALLBACK` | When a streamed recording cannot be written as protobuf, fail the save instead of keeping the mission as v1 JSON. The producer gets no acknowledgement, the recording is marked failed, and a resumable extension sends the mission again | `false` |

### Munitions Catalog

Optional directory of community Arma 3 munitions dumps (auto-deduplicated at startup) that enriches recorded explosion blast radii and ballistic fireline velocities. See [Munitions Catalog](docs/munitions-catalog.md) for dumper usage, CLI subcommands, and Docker mounts.

| Setting | Env Var | Description | Default |
|---------|---------|-------------|---------|
| `munitions.dir` | `OCAP_MUNITIONS_DIR` | Directory scanned for munitions dumps and slim catalog JSON files | `munitions-catalogs` |
| `munitions.explosives` | `OCAP_MUNITIONS_EXPLOSIVES` | Load explosive blast-radius metadata from the catalog | `true` |
| `munitions.ballistics` | `OCAP_MUNITIONS_BALLISTICS` | Load muzzle velocity and drag metadata for ballistic trajectories | `true` |

### CORS

All responses include CORS headers so external services and web apps can fetch from the API.

| Setting | Env Var | Description | Default |
|---------|---------|-------------|---------|
| `cors.allowedOrigins` | `OCAP_CORS_ALLOWEDORIGINS` | Origins allowed to make cross-origin requests. Empty list permits all origins (`*`). Comma-separated in env var. | `[]` (all origins) |

When `allowedOrigins` is empty the server responds with `Access-Control-Allow-Origin: *`, which is appropriate for public read APIs. Responses expose the recording list's `X-Total-Count` and `X-Next-Cursor` headers, so a page on an allowed origin can read them and page through the list. Restrict to specific origins if you want to limit which external sites can call admin endpoints:

```json
"cors": {
  "allowedOrigins": ["https://admin.example.com", "https://replay.example.com"]
}
```

### Reverse Proxy

Behind a reverse proxy every request comes from the proxy's address. To log the client's address instead, list the proxies the server should trust. Forwarding headers are read only from requests whose direct peer is one of them; by default no proxy is trusted and headers are ignored.

| Setting | Env Var | Description | Default |
|---------|---------|-------------|---------|
| `trustedProxies` | `OCAP_TRUSTEDPROXIES` | IPs or CIDR ranges of trusted reverse proxies. Comma-separated in env var. | `[]` (trust none) |
| `remoteIPHeaders` | `OCAP_REMOTEIPHEADERS` | Headers holding the client address, tried in order. Comma-separated in env var. | `["X-Forwarded-For", "X-Real-IP"]` |

`X-Forwarded-For` is read right to left: trusted proxies are skipped and the first other address is the client, since entries further left can be sent by the client itself. The access log and the handlers then see the client in `remote_addr`.

```json
"trustedProxies": ["172.18.0.0/16"]
```

**Cloudflare in front of another proxy** (e.g. Cloudflare → Traefik → OCAP): only the direct peer (Traefik) is checked against `trustedProxies`, so a header that proxy merely passes on is only as trustworthy as whoever reached it.

- Recommended: keep `X-Forwarded-For`, let the proxy pass it on (Traefik: `forwardedHeaders.trustedIPs` with [Cloudflare's ranges](https://www.cloudflare.com/ips/)) and list both the proxy and Cloudflare's ranges in `trustedProxies`. Every hop appends its peer to the chain, so a client that bypasses Cloudflare ends up as the first untrusted entry and is logged as itself.
- Simpler: `"remoteIPHeaders": ["CF-Connecting-IP"]` with only the proxy in `trustedProxies`. This header holds a single address that the proxy passes on unchecked, so let only Cloudflare reach the proxy (firewall), otherwise a client that bypasses Cloudflare can set it itself.

## Recording List and Player Profiles

The recording list is paged on the server. `GET /api/v1/operations` takes these optional query parameters, and its `X-Total-Count` header carries the number of matches across all pages. Without `limit` it returns every match in id order, as before. A full page also carries `X-Next-Cursor`: passed back as `after`, it continues right behind that page's last recording, so recordings added or deleted in between neither repeat one nor skip one.

| Parameter | Description |
|-----------|-------------|
| `limit`, `after` | Page size (at most 500) and the `X-Next-Cursor` of the page before |
| `offset` | Matches to skip, counted when the request runs |
| `sort`, `dir` | `date` (by the instant, offsets of RFC3339 dates included), `name` or `duration`; `asc` (default) or `desc` |
| `q` | Mission name, world name or installed world display name contains, in any case of any script |
| `world` | Recorded on one of these worlds; repeat or comma-separate |
| `player` | Recordings a player of this in-game name took part in |
| `playerUid` | Recordings the player with this Steam UID took part in |
| `filename` | Exact stored recording filename (unambiguous even for numeric filenames) |
| `tagExact` | Tag equals, in the same case, as a tag chip in the UI selects |
| `name`, `tag`, `newer`, `older` | Mission name contains, tag contains, date range |
| `sinceId` | Only recordings with an id above this one, to pick up recordings added since a previous check |

`GET /api/v1/operations/summary` returns the totals and filter options of every recording. World names are stored in lower case, so each world it offers selects its recordings.

Players are indexed per recording by Steam UID when the recording has one and by in-game name otherwise, so a player keeps one profile under every name they play as, including several names in one recording, which still counts once. The UID and every name come from the player's units, connections and Zeus slots, though a connection alone does not count as taking part. A unit recorded without a UID takes the one its name was seen with in the same recording. A player recorded without any UID has a separate profile by name. Converted recordings are indexed from their JSON source, because the v1 protobuf has no UIDs. The index is built when a recording is converted, streamed or uploaded, and recordings stored before it existed are indexed once at startup.

`GET /api/v1/players?q=` searches players by any name they used or by exact Steam UID. `GET /api/v1/players/summary` gives totals across the player index, with one participation per player and recording. `GET /api/v1/players/profile?uid=` returns one player's missions, kills, deaths, sides and other names across recordings. Use `?name=` to find a player recorded without a UID.

`GET /api/v1/players/leaderboard` returns a page of `players`, the total matching players in `total`, and the selected mission types' index coverage in `indexedRecordings` and `recordings`. Use `q` for names and aliases, repeat `tag` to select one or more mission types, and page with `limit` (maximum 100). Pass an answer's `nextCursor` as `after` for the next page: it continues after the last player and ranks the same recordings as the first page, so uploads in between neither repeat nor skip a player. `offset` skips a number of players instead. Use `sort` with `dir=asc` or `dir=desc` to order the entire result before paging. The firing ratios use the recordings that have observed shot totals. Multiple hit events can be credited to one shot.

The **Players** page uses this data for recording activity, mission credits, medical coverage and combat averages. Recording time is the full duration of the relevant replays. Mission author credits match the exact recorded name or an unambiguous alias, and can include recordings the maker did not play in. Medical figures count samples and incapacitations observed in the recorded snapshots. The profile omits a recording's medical figures when there is no usable snapshot.

The **Statistics** page uses `GET /api/v1/statistics` for archive totals, activity by month, maps, roles, groups, authors, weapons and recorded assets. `GET /api/v1/operations/{id}/statistics` gives the indexed player roster, weapon and asset totals for one mission. Player shot totals require firing observations. Hit counts come from recorded events, which may contain several hits per shot. Weapon distance averages use events with a measured distance.

Player participation time uses observed player-controlled frames when available and recorded slot intervals for older captures. Distance uses sampled unit positions and skips gaps and large position jumps. Command roles are recognized from explicitly named mission slots such as platoon and squad leader. Weapon breakdowns credit players when the recording identifies the owner of the source unit.

### Moving statistics consumers to OCAP

- For a newly saved recording, look it up unambiguously by its stored filename with `GET /api/v1/operations?filename={storedFilename}` (unlike `GET /api/v1/operations/{id}`, which tries numeric IDs before filenames and can match a different recording when a stored filename is numeric). Use the matching entry's numeric `id` with `GET /api/v1/operations/{id}/statistics` and wait for `indexReady: true` before consuming the completed rollups. Both routes use the configured viewer authentication. OCAP indexes recordings on save, backfills at startup, and retries incomplete indexes at the conversion worker interval even when conversion is disabled.
- Compare the archive's expected recording filenames and IDs with the paginated `GET /api/v1/operations` results. Check that `indexedRecordings` matches `recordings` in `GET /api/v1/statistics`. Verify representative old and new recordings before switching consumers, especially ones with sparse telemetry or reused player slots.
- Point the archive page at `/statistics` and player comparisons at `/players`. Existing mission links to `/op/{id}`, `/op/{id}/events` and `/op/{id}/weapons` redirect under the configured prefix. They use the original numeric IDs, so preserve those IDs or map them by filename in the redirecting proxy. `/assorted-data` redirects to the archive summary.

### Retrospective structure and hide-zone import

`POST /api/v1/operations/{id}/structures` (admin authentication required) parses an unbinarized Arma 3 Eden `mission.sqm` and injects its editor-placed static structures (`missionStructure`) and Hide Terrain Objects / Edit Terrain Object hidden zones (`terrainHideZone`) into an existing recording's protobuf manifest and/or JSON copy without re-uploading the recording. Send the `mission.sqm` either as the raw request body or as `multipart/form-data` with a `file` field (up to 32 MiB).

| Parameter (query or multipart field) | Default | Description |
|---|---|---|
| `mode` | `replace` | `replace` replaces existing events for the event types present in the upload (leaving absent event types intact unless `allowEmpty=true`); `merge` appends after existing IDs |
| `dryRun` | `false` | Parse and report counts (`parsedObjects`, `structuresAdded`, `hideZonesAdded`, `catalogMatched`, `unmatchedClasses`) without modifying disk or database |
| `includeAll` | `false` | Include all visible Empty-side objects (still skipping already-recorded vehicle classes) instead of only static/likely-structure classes |
| `catalogOnly` | `false` | Only inject structures whose class resolves to a model path in the loaded 3D building catalog or `classModels` |
| `allowEmpty` | `false` | With `mode=replace`, clears recorded events for each type missing from the upload. A structures-only upload clears hide zones, a hide-zone-only upload clears structures, and an empty upload clears both. |
| `classModels` | _(none)_ | Multipart JSON object mapping Arma class names (case-insensitive) to P3D model paths |

## Large Recording Support

### Overview

Traditional JSON recordings load entirely into browser memory, which causes crashes with large missions (500MB+). The chunked streaming system solves this by:

1. Converting recordings to binary format (Protobuf)
2. Splitting into chunks (~5 minutes each)
3. Loading only needed chunks during playback
4. Caching chunks in browser storage (OPFS/IndexedDB)

### Storage Formats

| Format | Extension | Use Case | Streaming | Performance |
|--------|-----------|----------|-----------|-------------|
| JSON | `.gz` | Legacy, small recordings | No | Baseline |
| Protobuf | `.pb` | Default chunked format | Yes | Good |

### Workflow

```
┌─────────────────────────────────────────────────────────────────┐
│                         UPLOAD                                  │
│  Mission ends → JSON.gz uploaded → Stored in data/ directory    │
└─────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                       CONVERSION                                │
│  Background worker (or CLI) converts to chunked binary format   │
│                                                                 │
│  data/mission.gz  →  data/mission/                              │
│                         ├── manifest.pb (metadata + entities)   │
│                         └── chunks/                             │
│                               ├── 0000.pb (frames 0-299)        │
│                               ├── 0001.pb (frames 300-599)      │
│                               └── ...                           │
└─────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                        PLAYBACK                                 │
│  1. Load manifest (entities, events, metadata)                  │
│  2. Load chunks on-demand as playback progresses                │
│  3. Cache chunks in browser (OPFS) for future playback          │
│  4. Evict old chunks from memory (max 3 in RAM)                 │
└─────────────────────────────────────────────────────────────────┘
```

For detailed flowcharts of playback and conversion, see [Streaming Architecture](docs/streaming-architecture.md).

### CLI Commands

Convert recordings manually using the CLI:

```bash
# Convert a single file
./ocap-webserver convert --input data/mission.json.gz

# Convert all pending recordings
./ocap-webserver convert --all

# Show conversion status of all recordings
./ocap-webserver convert --status

# Change storage format for an existing operation
./ocap-webserver convert --set-format protobuf --id 1
```

Add compressed sidecars to recordings converted by an older build (see [Compression](#compression)):

```bash
# Show what is missing, without writing anything
./ocap-webserver precompress --dry-run

# Write the missing sidecars
./ocap-webserver precompress
```

Serve a running server's agent API to an MCP client over stdio (see [Agent API](docs/agent-api.md#mcp-adapter)):

```bash
OCAP_API_KEY=... ./ocap-webserver mcp --url https://ocap.example.com
```

### File Structure After Conversion

```
data/
├── mission_name.gz              # Original JSON (preserved)
└── mission_name/                # Chunked binary format
    ├── manifest.pb              # Metadata, entities, events
    ├── manifest.pb.zst          # Precompressed copies, served when the
    ├── manifest.pb.gz           #   client accepts the encoding
    ├── chunks/
    │   ├── 0000.pb              # Frames 0-299
    │   ├── 0000.pb.zst
    │   ├── 0000.pb.gz
    │   ├── 0001.pb              # Frames 300-599
    │   └── ...
    └── snapshots/               # Per-player detail, fetched on demand
        ├── 7.pb                 # Every snapshot recorded for unit 7
        ├── 7.pb.zst
        └── ...
```

The `.zst` and `.gz` files are optional: the server falls back to the raw `.pb` whenever one is
missing. See [Compression](#compression).

### Compression

A converted recording never changes, so its artifacts are compressed once during conversion rather
than on every request. Each `.pb` gets `.zst` and `.gz` copies written beside it:

| File | Size (3h45m mission, ~950 entities) |
|------|------|
| `manifest.pb` | 2.5 MB |
| `manifest.pb.zst` | 378 KB |
| `chunks/0000.pb` | 2.4 MB |
| `chunks/0000.pb.zst` | 33 KB |
| `chunks/0000.pb.gz` | 55 KB |

The server picks the best sidecar the client accepts — `zstd` first, then `gzip` — and serves it
with the matching `Content-Encoding`. A client that accepts neither, and any recording that has no
sidecars, gets the raw `.pb`. Nothing depends on the sidecars existing.

Compressing offline makes a much higher compression level affordable than a proxy can use on a live
response (roughly 30% smaller chunks), and the server spends no CPU re-compressing bytes that never
change.

Sidecars are written only for artifacts over 1 KB, and only when the result is actually smaller than
the original. Writes go through a temporary file and a rename, so a request either sees a complete
sidecar or none at all.

#### Reverse proxies

If a proxy sits in front of the server, make sure it compresses **`application/x-protobuf`** — the
type `.pb` files are served as. Most proxies only compress a default list of text types and skip
protobuf, which leaves the largest responses on the page uncompressed for any recording without
sidecars.

**Caddy** — the type has to be added to `encode`, because naming `match` replaces the default list:

```caddy
encode {
	zstd
	gzip
	match {
		header Content-Type text/*
		header Content-Type application/json*
		header Content-Type application/javascript*
		header Content-Type image/svg+xml*
		header Content-Type application/x-protobuf*
	}
}
```

**nginx** — `gzip` is `off` by default, and when enabled `gzip_types` still covers only
`text/html`, so protobuf has to be listed explicitly:

```nginx
server {
    server_name ocap.example.com;

    gzip on;
    gzip_vary on;            # adds Vary: Accept-Encoding
    gzip_comp_level 5;
    gzip_min_length 1024;
    gzip_proxied any;        # only needed if nginx itself sits behind another proxy or CDN
                             # (nginx keys this off the request's Via header)
    gzip_types
        text/plain
        text/css
        application/json
        application/javascript
        image/svg+xml
        application/x-protobuf;

    location / {
        proxy_pass http://127.0.0.1:5000;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Do **not** add `proxy_set_header Accept-Encoding "";`. It is a common recipe for making nginx do the
compressing itself, but it hides the client's supported encodings from the server, so the
precompressed sidecars are never used and every response is compressed from scratch instead.

Stock nginx has no zstd support (it needs a third-party module), but that only limits what nginx can
compress *itself*. Sidecars are passed straight through, so a client that accepts zstd still gets
the `.zst` copy — which is a good reason to run `precompress` on an nginx deployment.

Responses served from a sidecar already carry `Content-Encoding`, and both proxies skip those, so
there is no double compression.

Static frontend assets under `/assets/` are content-hashed and are sent with
`Cache-Control: public, max-age=31536000, immutable` plus an `ETag`. Do not override that with
`no-cache` in a proxy — the bundle is around 900 KB raw (~300 KB compressed) and would otherwise be
re-downloaded on every page load.

#### Backfilling existing recordings

Precompression happens during conversion, so recordings converted by an older build have no
sidecars. They still play — the server falls back to the raw file — but their transfers stay larger.
`precompress` adds the sidecars without re-converting anything:

```bash
# Show what is missing, without writing
./ocap-webserver precompress --dry-run

# Write the missing sidecars
./ocap-webserver precompress

# Point at a specific data directory
./ocap-webserver precompress --data /srv/ocap/data

# Rebuild every sidecar, including up-to-date ones
./ocap-webserver precompress --force
```

Notes:

- It reads each `.pb` and writes sidecars beside it. **The artifacts themselves are never rewritten.**
- `.json.gz` recordings are skipped. Their compression is inside the file already and the server
  serves them with `Content-Encoding: gzip`, so there is nothing to add.
- A second run skips current sidecars. It rebuilds any sidecar older than its artifact
  or whose decoded bytes differ from the source, even if a repair preserved the source timestamp.
- You can run it on a live server without restarting. Before serving a compressed manifest
  or chunk, the server compares its decoded bytes with the current file. If a repair or
  password redaction changed the file, the server skips stale sidecars until the next backfill.
- It compresses every artifact at a high level, so it is CPU- and I/O-heavy on a large library.
  Use `--dry-run` first to see the scale, and prefer off-peak.

Run it once after upgrading. Recordings converted from then on get their sidecars automatically.

### Player detail snapshots

Per-player detail (inventory, medical, stamina, radio) is kept in `snapshots/<unitId>.pb` instead
of the manifest, and fetched only when that player's profile is opened.

JSON recordings are unaffected. Chunked recordings converted before this keep their snapshots in
the manifest and still play; re-run `convert --input` to move them out.
