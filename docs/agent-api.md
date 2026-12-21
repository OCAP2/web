# Agent API

The agent API serves the recording archive to scripts and language-model assistants as a catalog of named tools. It covers what the web UI shows and downloads, plus the admin page and the `convert`, `precompress` and `maptool` CLI commands. Each tool takes flat JSON arguments and answers with a short summary, the data, and suggested next calls.

It is plain HTTP and JSON. Every tool publishes a JSON Schema for its arguments, and the catalog is also served in the tool formats of MCP and of the common model APIs. The `mcp` command bridges the API to MCP clients over stdio (see [MCP adapter](#mcp-adapter)).

The API is on by default. Set `api.enabled` to `false` to remove its routes.

## Endpoints

All paths are under the configured `prefixURL`.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/v1/agent` | Index: version, tools callable with the request's role, authentication, endpoints and conventions |
| GET | `/api/v1/agent/tools` | Every tool with its access, argument JSON Schema and example |
| GET | `/api/v1/agent/tools?format=...` | The tools the request may call, in a model client's format (see [Tool formats](#tool-formats)) |
| GET | `/api/v1/agent/guide` | The same catalog as Markdown, for a model's context |
| GET | `/llms.txt` | Alias of the guide |
| GET | `/api/v1/agent/tools/{name}` | Call a read-only tool with query arguments |
| POST | `/api/v1/agent/tools/{name}` | Call any tool with a JSON object of arguments |
| POST | `/api/v1/agent/call` | Call any tool with `{"tool": "<name>", "arguments": {...}}` |
| GET | `/api/v1/agent/events` | Recording events as server-sent events (see [Events and webhooks](#events-and-webhooks)) |

A tool that changes state is called only with POST. A GET of one answers `405`, so a crawler or a link prefetch cannot trigger it. Its OpenAPI operations are listed under the `Agent` tag of `/swagger/openapi.json`.

## Envelope

Every answer, including failures, has this shape:

```json
{
  "tool": "search_recordings",
  "ok": true,
  "summary": "3 of 41 recordings match",
  "data": { "recordings": [], "total": 41, "nextCursor": "..." },
  "next": [
    { "tool": "get_recording", "arguments": { "id": "42" }, "reason": "details of the first result" }
  ]
}
```

A failure sets `ok` to `false` and carries an `error` with a stable `code`, a `message` and often a `hint`. The HTTP status matches the failure:

| Status | Code | Cause |
|--------|------|-------|
| 400 | `invalid_json`, `unknown_argument`, `missing_argument`, `invalid_argument` | The request or an argument is wrong. The hint lists the accepted arguments |
| 401 | `unauthorized` | No credential, or one the server does not accept |
| 403 | `forbidden` | The credential's role cannot call the tool |
| 404 | `unknown_tool`, `not_found` | No such tool, or no such recording or player |
| 405 | `method_not_allowed` | GET of a tool that changes state |
| 409 | `conflict`, `recording_in_progress`, `recording_unavailable`, `job_running` | The recording or job is in a state that does not allow the call. `recording_unavailable` is a recording being replaced or waiting for upload recovery; the same call succeeds once that is done |
| 413 | `body_too_large` | Arguments over 1 MiB |
| 429 | `rate_limited` | The caller used up its calls for the minute. `Retry-After` and `error.retryAfterSeconds` say when to try again |
| 429 | `too_many_streams` | The caller, or the server, has as many event streams open as it allows |
| 422 | `unreadable_recording` | The recording's stored data cannot be read |
| 500 | `internal_error`, `save_failed`, `drop_failed` | The cause is logged on the server, not returned. `save_failed` is a live recording that could not be saved; `drop_failed` is one that recorded nothing and could not be removed. Either is marked failed |
| 503 | `unavailable` | The feature the tool needs is not running |

## Arguments

Arguments are a flat JSON object. Integers and booleans may also be sent as strings, as query arguments always are. A list can be a JSON array, a repeated query parameter, or a comma-separated string. An empty string counts as absent, and absent arguments take their default. An argument a tool does not declare is rejected, so a misspelled name is not silently ignored.

Recording ids are the numeric ids of `GET /api/v1/operations`. A tool that takes `id` also accepts the stored filename. The `ids` of `delete_recordings` are only numeric ids, so a filename that looks like a number never selects a recording by name there. `lookup_recordings` resolves filenames with `.json.gz`, `.json` or `.gz` extensions and reports whether each recording is listed, has its files on disk, or both.

## Authentication

Requests act as one of three roles: none, viewer or admin. Viewer tools follow `auth.mode`. In `public` mode they need no credential. In other modes they need a viewer or admin credential. Admin tools always need an admin credential.

A credential is one of the following:

- An API key from `api.viewerKeys` or `api.adminKeys`, in the `X-API-Key` header or as `Authorization: Bearer <key>`.
- A managed API key made on the admin page or with `create_api_key`, sent the same way.
- An admin session token from the web login, as `Authorization: Bearer <token>`.

Configured API keys and unrestricted managed keys also authorize the REST routes of the web UI with the same roles. A managed key limited to tools cannot authorize a private REST request, including a download under `/data/`.

Admin REST responses, including newly issued keys, carry `Cache-Control: private, no-store`. Outside `public` mode the same rule applies to viewer REST responses and recording files. This prevents a shared cache from serving a previous caller's response when clients authenticate with either credential header.

On a private server, `download_recording` reports `requiresUnscopedRESTCredential: true`. If the caller has a tool-scoped key, `requiresSeparateCredential: true` means the file may be available but the caller must use a separate login token or unrestricted key to fetch it.

| Setting | Env Var | Description | Default |
|---------|---------|-------------|---------|
| `api.enabled` | `OCAP_API_ENABLED` | Serve the agent API | `true` |
| `api.adminKeys` | `OCAP_API_ADMINKEYS` | Keys that act as admin (comma-separated in the env var) | `[]` |
| `api.viewerKeys` | `OCAP_API_VIEWERKEYS` | Keys that act as viewer (comma-separated in the env var) | `[]` |

Startup fails when a key is shorter than 16 characters, contains whitespace, equals `secret`, or is listed twice. Generate keys randomly, for example with `openssl rand -hex 32`. The `secret` remains the recording producers' credential for `POST /api/v1/operations/add` and the streaming endpoint, and no agent tool accepts it. Login tokens are signed with `auth.sessionSecret`, or, when that is empty, with a key the server generates and keeps in an owner-only file next to its database, so the producer secret cannot sign an admin session.

### Managed keys

Admins create managed keys on the admin page under **API keys**, or with the `create_api_key` tool. They work without a restart. A managed key starts with `ocap_`, and its secret is shown only in the answer that creates it. The server stores a SHA-256 hash of it. If your session ends during creation, sign in again and revoke the unused key by name and prefix before creating another. A managed key has:

- A unique name, which the audit log and the rate limiter identify it by, as `key:<name>`.
- A role, viewer or admin.
- An optional expiry. An expired key is refused like an unknown one.
- An optional list of agent tools. A key limited to tools can call only those tools. It reads the events stream only when `recent_events` is in its list. A viewer key cannot be limited to admin tools. Blank tool names are rejected. Omitting `tools` or sending `[]` grants the full role, including REST access. On the admin page, select at least one tool or explicitly grant unrestricted access for the role.

A key cannot give the keys it creates more than it has: an admin key limited to tools cannot create keys, even with `create_api_key` in its list, and a key made by an expiring key expires no later than its issuer.

`revoke_api_key` or the admin page revokes a key at once. A revoked key stays listed. Keys from `setting.json` are counted on the admin page but not listed, and they cannot be revoked there.

## Tools

`GET /api/v1/agent/guide` documents every argument of every tool and is generated from the same catalog as the routes.

Viewer tools:

| Tool | Purpose |
|------|---------|
| `server_overview` | Archive totals, worlds, tags, newest recordings and enabled features. Call it first |
| `whoami` | The request's role and the tools it can call |
| `search_recordings` | Find recordings by text, tag, world, player, date or id range, with cursor paging. `sinceId` picks up recordings added after a previous check |
| `get_recording` | One recording's details, stored files and links to playback, statistics and download |
| `lookup_recordings` | Resolve filenames to recordings and report their publication state |
| `analyze_recording` | How a mission went: roster, kills and friendly fire, player deaths, connections and mass disconnects, server FPS, Zeus activity and data integrity |
| `recording_statistics` | Per-player, weapon and asset results of one recording from the player index |
| `download_recording` | The gzip JSON download URL of this recording. Its `id` query makes it answer `404` once the recording is deleted or another upload replaces it under the same filename. Native recordings are exported on request. Outside public mode, fetching the URL requires a viewer or admin session or a key with REST access |
| `search_players` | Find players by name or Steam UID |
| `player_profile` | A player's record across all recordings |
| `player_leaderboard` | Rank players, optionally within mission tags, with cursor paging |
| `archive_statistics` | Totals and top lists across all completed recordings |
| `list_worlds` | Installed maps and their display names |
| `player_timeline` | What happened to one player in a recording, in order: kills, deaths, hits, connects and disconnects, with totals and the units they played |
| `recording_events` | The event log of a recording: chat, mission messages, sector captures, kills, hits, connections and Zeus actions, filtered by type, time and text. `#login` passwords are masked |
| `positions_at` | Where every unit and vehicle was at one moment, with grid references, life state and crew, filtered by side, group or name |
| `mission_history` | Compare attendance, duration, outcome, server FPS and friendly fire for the latest runs of one mission. The whole name matches case-insensitively across Unicode before the run limit applies. As in replay, only the first valid FPS sample per frame counts. |
| `recent_events` | Recently added, saved, completed, failed and deleted recordings, after a `sinceId` |

Admin tools:

| Tool | CLI equivalent | Purpose |
|------|----------------|---------|
| `server_status` | | Version, uptime, memory, streams, jobs, conversion states and configuration without secrets |
| `conversion_status` | `convert --status` | Recordings by conversion state and storage format |
| `convert_recording` | `convert --input` | Convert one recording, including a completed JSON upload or stream saved with automatic conversion disabled, or retry a failed conversion |
| `convert_pending` | `convert --all` | Convert pending recordings, optionally retrying failed ones |
| `set_storage_format` | `convert --set-format` | Record a recording's storage format. Refused while the recording is being recorded, converted or replaced |
| `reindex_recording` | | Rebuild one recording's stats and player index |
| `edit_recording` | | Change mission name, tag or date |
| `delete_recordings` | | Delete recordings and their files. `dryRun` defaults to `true`. Confirm with the dry run's `next` call, which names the previewed recordings by id, so a recording uploaded under the same name meanwhile is not deleted |
| `precompress` | `precompress` | Write missing compressed sidecars and rebuild stale ones |
| `maptool_status` | `maptool tools` | Map toolchain, installed maps and import jobs |
| `list_jobs` | | Background jobs started by admin tools |
| `check_archive` | | Listed recordings without files, recordings with only partial files (chunks without a manifest, which cleanup never deletes), files no recording lists, failed conversions, and stale stats or player indexes |
| `cleanup_archive` | | Fix what `check_archive` finds, by action. `dryRun` defaults to `true` |
| `list_live_sessions` | | Recordings being streamed now, and recordings marked streaming that no session feeds |
| `finalize_live_session` | | Save a stuck live recording as partial now. Pass exactly one of `missionId` and recording `id`. Supplying both returns HTTP 400 and leaves both sessions untouched |
| `import_map` | | Import a grad_meh export copied to the server's `api.mapImportDir`. Paths outside it are refused, also through links, and the tool is off until it is set |
| `restyle_maps` | | Rebuild the style of every installed map |
| `cancel_map_job` | | Cancel a running or queued map tool job |
| `delete_map` | | Delete an installed map and its tiles. `name` is one installed world's directory name; a path or a name that is not an installed map answers `404` or `400` |
| `list_api_keys` | | Managed API keys and their state |
| `create_api_key` | | Make a managed key, optionally expiring and limited to tools |
| `revoke_api_key` | | Revoke a managed key |
| `audit_log` | | Who called which state-changing tool or admin route, and how it ended, newest first. Call it again with the answer's `next` arguments for older entries |

`convert_recording`, `convert_pending`, `reindex_recording`, `precompress` and `cleanup_archive` with `dryRun: false` start a background job and return its id. `list_jobs` reports its progress and result. Only one job of each kind runs at a time. During graceful shutdown the server stops accepting jobs, cancels running work and waits for job outcomes to reach SQLite before closing the database. On restart, jobs still marked as running are marked `interrupted`. The server keeps the newest 500 jobs. Manual conversion accepts both `.json.gz` and `.json`, preferring a readable gzip copy. During optional conversion of a completed JSON recording, the original stays playable until publication commits. Check the job for failure or interruption even when the recording still shows as completed.

`positions_at` leaves out a unit or vehicle that has no recorded position at that moment. A unit's role is the one it had then, when the recording stores it per frame. Converted v1 protobuf recordings store only the role it joined with. For converted v1 recordings, a chunk missing a declared frame is unreadable. Historical chunks that use an exclusive end bound remain supported.

`mission_history` uses the stored `playerKills` count for every run. It counts kills sourced from player-defined units, including vehicle targets and periods of AI control. A successful analysis also returns `killsByPlayers` for unit kills credited to players under the reported attribution method.

`positions_at` selects a frame using the capture interval of the copy it reads. If the recording changes during a read, the server retries with the new copy.

`player_timeline` reports `firstSeen` and `lastSeen` with a `presence` field. The value is `observed` for player samples across stints, `recorded` for usable unit bounds without samples, or `unknown` with null times when neither is reliable.

`player_timeline` and the roster and connections in `analyze_recording` use the same identity rules as Statistics. A legacy unit without a UID can join a player's timeline when its name identifies a single UID. An explicit UID on a connection event takes precedence over a matching display name. If a name matches multiple players, the tool returns `ambiguous_player`. Repeat the request with `uid`.

Analysis caches check file contents so a repair can refresh results even when the file size and modification time stay the same.

`analyze_recording`, `player_timeline`, `recording_events`, `positions_at` and `mission_history` read the same copy of a recording the player index is built from. They run at most two whole-recording reads at once and cache recent results until the recording changes. A cached result is not served while a failed upload of the recording waits to be rolled back, and is read again once the files it chose between change, including a native recording's chunks, so restoring one chunk refreshes the figures built from them. For a protobuf recording, `positions_at` reads only the chunk that holds the requested moment, and for a native one the chunks before it. A native chunk whose digest does not match the manifest is refused rather than read in part. `analyze_recording` and `player_timeline` credit kills and judge friendly fire as the statistics do: by who controlled the unit and the sides at the event. Like the statistics, a destroyed vehicle is a vehicle kill, not a kill, and a kill of the killer's own side is a team kill, civilians included. The combat section's `killsByPlayers`, `teamKillsByPlayers` and `vehicleKillsByPlayers` add up the players' statistics; `kills`, `vehicleKills` and `sameSideKills` count every unit, AI included. The timeline lists a destroyed vehicle as `vehicle_kill` and counts it in `vehicleKills`. When those samples cannot be read, `attribution` is `estimate` and the figures come from the units' spawn definitions. Server FPS comes from the recording's `serverFps` events, or when it has none, from a native recording's telemetry, as replay shows it.

`cleanup_archive` takes `actions` from `deleteMissingRows`, `removeOrphanFiles`, `retryFailed` and `reindexStale`. `deleteMissingRows` skips recordings that are being streamed, and `removeOrphanFiles` skips hidden files and the upload staging directory. It only removes recognized recording JSON or protobuf directories with a readable manifest and recognized artifact names. Review mixed directories and damaged files manually. Both check each recording or file again, while it is reserved against uploads, before removing it, and leave one that is waiting for upload recovery. Except for `reindexStale`, a dry run makes the same checks and lists what would be skipped. `retryFailed` leaves a native recording, and a recording that has no JSON copy to convert from, as they are: their chunks may be all that is left of them. With `reindexStale`, the reindex job is recorded before any other action changes anything, so a cleanup refused with `job_running` changes nothing.

`convert_recording` and `convert_pending` change no recording when their job is refused with `job_running`. A job result counts a recording that was converted by something else in the meantime as skipped. With `includeFailed`, `convert_pending` considers pending and failed recordings together, oldest first. A failed recording that cannot be retried appears in `refused` and leaves its slot available for the next eligible recording. The `limit` bounds the total recordings queued, including failed recordings reset for retry. The REST retry and `convert_recording` return `409` for failed native recordings and failed recordings with a protobuf directory but no readable `.json.gz` source.

`reindex_recording` answers `incomplete: true` and an error when a native recording's control or position data cannot be read: the player index is then kept as it was and marked incomplete. A missing declared medical snapshot also makes the job incomplete. Statistics can still show provisional data and previously indexed measurements. A batch job lists both cases under `incomplete`.

The `precompress` tool covers the recordings whose conversion is complete, one at a time, and leaves those still streaming or converting and files no recording lists. The CLI command walks the whole data directory.

`cancel_map_job` keeps a queued job from running.

## Tool formats

`GET /api/v1/agent/tools?format=<name>` lists only the tools the request may call, in a shape a client can pass on unchanged:

| Format | Shape |
|--------|-------|
| `mcp` | `{"tools": [...]}` with MCP `name`, `title`, `description`, `inputSchema` and `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) |
| `anthropic` | An array of `{name, description, input_schema}` for the Messages API `tools` parameter |
| `openai` | An array of `{"type": "function", "function": {name, description, parameters}}` for Chat Completions |
| `openai-responses` | An array of `{"type": "function", name, description, parameters}` for the Responses API |

A client runs a tool call by sending its arguments to `POST /api/v1/agent/tools/{name}` and giving the envelope back to the model.

## Rate limits

Each caller has a budget of agent API calls per minute: `api.rateLimit.perMinute` for every call, and `api.rateLimit.expensivePerMinute` for the tools that read a whole recording or the whole archive. A caller is its key or login, or its client address when anonymous. A call over budget answers `429` with `Retry-After`. `0` disables a limit.

## Events and webhooks

The server checks the recording list every `api.eventInterval` and reports changes as events:

| Event | When |
|-------|------|
| `recording.added` | A recording was listed, by upload or when a stream started |
| `recording.saved` | A recording's data was stored: an upload, or a stream that ended. An upload whose conversion failed still counts as saved |
| `recording.completed` | A recording finished conversion and can be played |
| `recording.failed` | A recording's conversion failed |
| `recording.deleted` | A recording was deleted |

Events come from comparing snapshots of the recording list, so a change undone between two checks is not reported. Each event has an `id` that increases, also across restarts: each start of the server takes the next run number from the database, and its ids start at that number times 2^30. Each event also has its `type`, its time `at`, and the recording as it was then: `id`, `filename`, `missionName`, `worldName`, `tag`, `date`, `status` and `links`. The links are absolute when `api.publicURL` is set. Use an HTTP or HTTPS base URL including the deployment prefix, without credentials, query parameters or fragments.

`GET /api/v1/agent/events` streams events as server-sent events with the viewer role. A client that reconnects with `Last-Event-ID`, or `?since=<id>`, first receives the events it missed, from the last 200 kept in memory. When some can no longer be replayed, because they were dropped or the server restarted, the stream sends an `event: gap` first: read the recording list again, for example with `search_recordings`. A stream that falls behind is told the same way. The stream closes once its credential is revoked or expires, or when a write to it fails or takes longer than 10 seconds. A caller may hold 4 streams at once and the server 256; past that the request is refused with `too_many_streams`.

`recent_events` returns the same events to a client that polls. Pass the answer's `lastId` as the next `sinceId`. `gap: true` means events were missed.

Each entry of `api.webhooks` receives events as JSON POSTs. Queue and delivery warnings identify the endpoint by `webhookIndex`, its zero-based position in this list. The logs omit the destination URL and raw transport errors because they can contain credentials.

```json
{
  "url": "https://bot.example.com/ocap",
  "secret": "a-long-random-string",
  "events": ["recording.completed"]
}
```

A delivery carries `X-OCAP-Event` with the type, `X-OCAP-Delivery` with the event id, and with a secret `X-OCAP-Signature: sha256=<hex>`: the HMAC-SHA256 of the body. A redirect is not followed and counts as a failed delivery, so a signed payload goes only to the configured URL. A delivery that fails with a network error, `429` or a `5xx` is retried after 1, 5 and 25 seconds. Each webhook queues up to 100 deliveries and drops the oldest when a slow endpoint lets the queue fill. `OCAP_API_WEBHOOKS` takes the list as a JSON array.

## Audit log

Every call to an admin tool or a tool that changes state, and every state-changing request to an admin REST route, is recorded with its time, caller, role, client address, arguments, HTTP status, error code and duration. A tool call records only the declared arguments it sent that passed validation. Arguments whose names contain `password`, `secret` or `token` are recorded as `[redacted]`. A call refused before its arguments are read, for its credential or the rate limit, is recorded without them, and at most 30 of those a minute are kept. The admin page shows the log under **Audit log**, `GET /api/v1/admin/audit` serves it, and `audit_log` searches it. Both page by entry: `nextBeforeId` in an answer, passed as `beforeId`, continues with the entries older than the last one shown, so calls logged in between repeat and skip nothing. The last page has no `nextBeforeId`. The server prunes entries older than `api.auditRetention` at startup, at least hourly while running, and every 100 writes. `0` keeps them all.

## MCP adapter

`ocap-webserver mcp` is a stdio MCP server that forwards to a running server's agent API. It needs no database or data directory, so it can run on the assistant's computer:

```sh
OCAP_API_KEY=ocap_... ocap-webserver mcp --url https://ocap.example.com/aar
```

| Flag | Default | Description |
|------|---------|-------------|
| `--url` | `$OCAP_URL` | The server's HTTP or HTTPS base URL with its prefix. Omit user credentials, query strings and fragments. |
| `--key` | `$OCAP_API_KEY` | API key. Prefer the variable, which other users on the computer cannot see |
| `--timeout` | `5m` | Timeout of one request to the server |

The adapter is built on the official Go SDK and negotiates MCP versions from `2024-11-05` to `2026-07-28`. At start it reads `/api/v1/agent` and `/api/v1/agent/tools?format=mcp`, so the client sees only the tools the key may call, and it fails when there are none. It serves tools only. A tool result has the envelope as `structuredContent`, the summary or error with its hint as the first text block, and the envelope as JSON in a second text block for clients that ignore structured content. A failed call sets `isError`. It writes MCP messages only to stdout and logs to stderr. It sends the key only to the scheme, host and port of `--url`: a redirect anywhere else ends the request. The adapter also rejects redirects that would change the HTTP method and discard tool arguments.

A client configuration, such as an assistant's `mcpServers` entry:

```json
{
  "mcpServers": {
    "ocap": {
      "command": "ocap-webserver",
      "args": ["mcp", "--url", "https://ocap.example.com"],
      "env": { "OCAP_API_KEY": "ocap_..." }
    }
  }
}
```

## Examples

```sh
# What the server holds, as a public viewer
curl -s https://ocap.example.com/api/v1/agent/tools/server_overview

# Recordings with a player, newest first
curl -s 'https://ocap.example.com/api/v1/agent/tools/search_recordings?player=Viper&limit=5'

# Combat and FPS report of recording 42, with a viewer key
curl -s -H "X-API-Key: $OCAP_VIEWER_KEY" \
  'https://ocap.example.com/api/v1/agent/tools/analyze_recording?id=42&sections=combat,fps'

# Preview the deletion of a recording by filename. The answer's next call
# names the previewed recording by id: send it to confirm.
curl -s -X POST -H "X-API-Key: $OCAP_ADMIN_KEY" \
  -d '{"filenames": ["2026_01_05__21_30_op_example.json.gz"]}' \
  https://ocap.example.com/api/v1/agent/tools/delete_recordings \
  | jq '.next[0]' > confirm.json
curl -s -X POST -H "X-API-Key: $OCAP_ADMIN_KEY" \
  -d @confirm.json https://ocap.example.com/api/v1/agent/call
```
