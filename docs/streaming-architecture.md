# Streaming Architecture

This document describes the playback and conversion flows for large recording support.

## Recording ingestion

With streaming enabled, recording follows `addon → extension WebSocket proxy → web`.
The extension parses addon commands into the shared `extension/v5/pkg/core` types
and forwards `pkg/streaming` envelopes. The web service owns entity history,
projectile and placed-object processing, statistics, serialization and storage.
The proxy does not create a local mission database or export/upload a mission file.

Enable it explicitly so existing installations keep their behavior:

Web `setting.json` (or `OCAP_STREAMING_ENABLED=true`):

```json
{"secret":"same-secret","streaming":{"enabled":true}}
```

Extension `ocap_recorder.cfg.json`, alongside the extension DLL/SO:

```json
{
  "api":{"serverUrl":"https://ocap.example/ocap","apiKey":"same-secret","uploadTimeout":"10m"},
  "storage":{"type":"websocket"}
}
```

The extension connects to `/ocap/api/v1/stream` in this example. Its build must
include the enabled WebSocket factory; older extension builds reject this storage
type even though they contain a WebSocket backend. `uploadTimeout` also controls
the proxy's wait for the final save acknowledgement. Memory recording remains
the extension default, and streaming remains disabled by default on the web.

The receiver supports all 28 message types in the current shared protocol,
including entity deletion, sectors, mission focus, radio, ACE medical events and
placed objects, as well as the original soldiers, vehicles, markers, combat,
general/chat events, telemetry and time records. Extension frames are one-based;
the current proxy declares `frameBase: 1` at mission start. The receiver converts
those frames, including snapshot `diffOf` references, to playback's zero-based
timeline. Older clients that omit the declaration keep their zero-based frames,
legacy marker end sentinel and projectile trajectory field name. Unknown future
message types are logged and skipped.

A chat message that starts with `#login`, in any case, carries the server admin
password. The addon masks it before sending, and the web masks it again on
receipt for older addons: the command is kept and everything after it becomes
`********`, a fixed mask that does not reveal the password's length. Both skip
the same leading whitespace: Unicode White_Space and U+FEFF. Files stored
before this rule are masked in place before the server first serves any of
them, and swept once at startup: the v2 manifest and each precompressed sidecar
that differs from it, since a sidecar can be requested by name, and the v1 JSON
under both `.json.gz` and `.json`. JSON chat is matched as decoded, since a
writer may spell letters as `\u` escapes, and the JSON is read as a stream:
only one event is held at a time, so a long position history costs no memory.
The manifest with its sidecars, the `.json.gz` and the `.json` are each checked
and served on their own: a part the server cannot vouch for is not served, and
keeps only itself from being served, so a damaged copy in one format leaves the
other playable. That covers a JSON it cannot read to the end, a manifest of no
schema it writes, and a sidecar left without its manifest, as a partial restore
can leave one. A JSON is read when it is one JSON object with nothing after it
but whitespace, and its gzip stream, if it has one, ends with a matching
trailer. The player opens a protobuf recording whose manifest or first chunk
does not load from its v1 JSON instead: the copy, the source a conversion
keeps, or the conversion the server makes on request. It reads a v1 JSON from
the `.json.gz`, and from the `.json` when that does not load, the order the
server reads them in. `chat_redaction_revision` marks a recording once all
three parts are clean. No file
that can hold chat is served if it belongs to no recording or no check
reads it: a `manifest.*` file other than the manifest and its sidecars, or a
file under the temporary name it was written under, which a crash from before
masking may have left. A file is served only by the very name the check
opens it by: where a disk tells names apart, another spelling, such as `.JSON`
or a dot after the name, is another file, which no check reads. Only the
manifest's own sidecars stand in for a file that is asked for, and a sidecar,
asked for by name or chosen by `Accept-Encoding`, is served only while it
decodes to the manifest beside it: a `precompress` run that read the manifest
before it was masked can write sidecars of the old bytes after the recording
is marked. A sidecar is removed before its artifact is replaced, so a failure
part way leaves none of the old bytes. An upload is staged in a directory of its own under
`.upload-staging/`, which `/data/` never serves and no recording may be named
after, and masked there before it is published by a rename, because a replaced
recording keeps its mark until the new row is written. An upload the check
cannot read to the end is refused with 400, and the recording it would replace
is left as it was. A check holds its recording's lock from reading a file to
renaming the masked copy into place, and publishing an upload, deleting a
recording and removing a stream segment hold it too, so that copy never lands
on the files that replaced or removed the ones it read. Live chunk writes also
hold this lock and check the recording ID before renaming a chunk, so an old
connection cannot overwrite a replacement replay. Publishing an upload
moves the previous recording's gzip, plain `.json` file, and protobuf directory
into private staging before writing the new row, so the conversion worker
cannot finish or index that row from the old native manifest. SQLite records
the swap before anything moves and clears it in the transaction that publishes
the replacement. A failed publication moves the old files back. After a process
interruption, startup restores any pending swap before opening the recording
routes or starting workers. Upload publication and background jobs reserve
the native and JSON paths, including when a JSON path is a neighboring
recording's native output path. A pending swap retains that reservation until
recovery and blocks deletion of an overlapping recording. Chat checks also
wait for recovery, and restored paths are marked for sanitization before they
can be served. Workers skip jobs queued for a replaced row. At the plain
`.json` and protobuf paths, the upload moves only a regular file and a
directory respectively, preserving neighboring recordings. Conversion also
preserves a regular file at the protobuf output path. If the upload's
own JSON reads to the end, the recording stays `json`, its stats and players are
read from that JSON, and it is marked `completed` so the recording list launches
it as it does with conversion switched off; only an unreadable copy is marked
`failed`. Server-side JSON manifest streaming for stats and
player indexing reads `.json.gz` first and falls back to an intact plain `.json`
(ignoring directories) before falling back to a converted v1 protobuf manifest,
preserving Steam UIDs when only the plain `.json` is readable. A fallback does
not replace totals read from a better copy; see
[statistics and the player index](#statistics-and-the-player-index). `/data/` serves a file only by the name it is stored
under: no backslash, and on Windows no other case, trailing dot or space, 8.3
short name or stream suffix. Conversion carries chat into v1 protobuf as JSON
in the event message, masked too, and playback masks again. The v1 JSON chat entry is `[frame, "chat",
message, fromName, channel]`; copies written earlier end at the message.

Each accepted mission gets one unique storage key, used for its database row,
v2 directory and v1 `.json.gz` copy. At mission end the web writes:

- Native **v2 protobuf** metadata and chunks, retaining the richer entity states,
  telemetry, mission metadata, radio/ACE events, placed objects and focus ranges.
  Chunks store state changes and a boundary seed so seeking requires only the
  requested chunk. Late messages amend their original chunk; empty timeline spans
  still have addressable chunk files.
- Player snapshot sidecars using the existing `snapshots/<unitId>.pb` format and
  endpoint, keeping large inventories out of the startup manifest. Older v2 files
  with inline snapshots remain readable.
- A **v1 JSON.gz copy** for legacy playback, downloads and fallback conversion,
  and a readable `manifest.json` next to `manifest.pb` for debugging.
  Existing uploads, v1 conversion, schema-v1 protobuf and JSON playback retain
  their existing paths. Legacy conversion never overwrites a native v2 recording.

With `streaming.protobufOnly`, the web writes neither the v1 copy nor
`manifest.json`. The viewer download URL serves a stored v1 JSON.gz when there
is one; for a native v2 recording without it, the server converts the protobuf
recording to v1 JSON on request. Each conversion holds the whole mission in
memory, so the server runs one at a time and queues the rest.

A soldier deletion is placed by its capture frame. The extension buffers states
and deletions separately, so a deletion can arrive after states captured later;
those states mean the player returned, and the deletion opens a disconnected
gap instead of ending the soldier. In v2 the gap starts with a break state, a
soldier state that carries only its ID, at the frame after the deletion. In the
v1 copy and download each frame of the gap is an empty unit position row, which
keeps the dense frame index. Playback and statistics treat both as absence.

An end-mission acknowledgement is sent only after the recording and operation
are saved. Direct v2 output is already finalized and needs no conversion job.
If v2 writing fails, the v1 JSON becomes the operation's source and follows the
existing conversion setting; with `protobufOnly` it is written at that point.
With `streaming.disableV1Fallback`, the save fails instead and no v1 JSON is
kept. A failed save is reported by closing the connection without a success
acknowledgement, and the row is marked failed. A resumable producer can replay
the mission.

### Resume after a network failure

Producers that declare `protocolVersion: 2` or later in `start_mission` get lossless
recovery from network failures. Older producers keep the behavior described in
the next section.

- `start_mission` carries a `missionId` (a random UUID per recording) and a
  `producerId` (a random UUID per extension process). Every envelope carries a
  `seq`, starting with 1 for `start_mission`.
- The server acknowledges `start_mission` with `protocolVersion: 3` (resume
  plus `discard_mission`, see below), and then
  acknowledges received envelopes cumulatively (`{"type":"ack","seq":N}`) every
  `streaming.ackInterval` and during bursts. The extension holds every envelope
  in memory until it is acknowledged.
- When the connection drops, the session stays registered under its mission id
  for `streaming.resumeGrace`. The extension keeps recording, reconnects, and
  sends `resume`. The server answers `resume_ok` with the last `seq` it holds,
  and the extension resends everything after it. Envelopes keep their capture
  frames, so resent data lands on its original frames. Duplicates are ignored.
- If the server no longer holds the mission (`resume_unknown`, for example after
  a web restart), the extension starts a new segment: it sends `start_mission`
  again followed by every envelope the server never acknowledged. The skipped
  numbers mark the new recording `partial`.
- If the mission was already saved, or discarded, but the `end_mission` or
  `discard_mission` acknowledgement was lost, the server answers
  `resume_completed` instead.
- Servers at protocol version 3 put `protocolVersion: 3` on every resume reply.
- A connection that resumes a mission closes any older connection still bound to
  it, such as a half-open socket. The extension also abandons a socket whose
  written envelopes stay unacknowledged for 20 seconds.
- Sessions are keyed only by mission id, so any number of game servers can stream
  to one web server. Only a session of the same producer is affected by a new
  `start_mission`: its earlier mission is saved as `partial` at once instead of
  waiting for the grace period. A start marked `"recovered": true` resends an
  older mission from the extension's spool. It supersedes nothing, and the
  producer's next start does not supersede it either: the producer may be
  recording its next mission meanwhile. A `resume` marked the same way makes
  the session it continues exempt too.
- A session not resumed within the grace period is saved with `partial` appended
  to its tags. A session superseded or expired before it received anything
  after `start_mission`, or ended as interrupted with nothing in it, is
  removed instead: an empty recording is not kept.

| Setting | Default | Meaning |
|---|---|---|
| `streaming.resumeGrace` | `5m` | How long a disconnected mission waits for its producer |
| `streaming.ackInterval` | `1s` | How often received envelopes are acknowledged |
| `streaming.maxSessions` | `0` | Missions ingested at once; `0` = no limit |
| `streaming.protobufOnly` | `false` | Store native v2 recordings without the v1 copy and `manifest.json` |
| `streaming.disableV1Fallback` | `false` | Fail a save whose v2 recording cannot be written instead of keeping it as v1 JSON |

Each session holds its mission in memory until it is saved, so many game
servers resending missions in full after a web restart can add up.
`maxSessions` bounds that. A refused `start_mission` closes the connection;
the producer keeps its data and retries with backoff. Resuming or repeating
the start of a mission already admitted needs no new slot. The live duration
and player count of a streaming recording are written to the database at most
every 15 seconds per mission.

The extension holds unacknowledged envelopes in memory (256 MiB by default) and
spools every envelope of the mission to disk until the mission is saved. During
a long outage, memory keeps the newest envelopes and the rest are resent from
the spool. When the server answers `resume_unknown` (after a web restart, or a
return past the grace period), the extension resends the whole mission from the
spool. The server then holds a complete recording, and on `end_mission` it
deletes the partial segments it had saved under the same mission id: rows and
files. A replay that still has a numbering gap, for example because the spool
hit its disk limit, keeps the earlier segments.

The mission id is stored with each streamed operation (`stream_mission_id`,
migration 15), together with whether `end_mission` saved it (`stream_ended`).
That record outlives a restart, so a producer whose `end_mission`
acknowledgement was lost still gets `resume_completed`, not a duplicate.

At startup, recordings still marked `streaming` belong to sessions the previous
process lost. They are marked `failed` instead of staying live forever. A
producer that returns replaces them with its full resend.

Without a spool (`spoolDir` empty) a full memory buffer refuses envelopes, and
the gap marks the recording partial, as does a resend after the server lost the
mission.

**Game server crashes.** The spool stays on disk when the game server
crashes. The next extension process resends the mission from it:
1. It resumes as the crashed process' producer id, read from the spooled
   `start_mission`. The server therefore continues a session still waiting in
   its grace period, or takes the whole mission with `resume_unknown`.
2. It then sends an `end_mission` with `"interrupted": true`.

The server saves such a recording with `partial` appended to its tags. It
still replaces the earlier partial segments when nothing is missing. Missions
whose save was never confirmed are recovered the same way, with their own
`end_mission`.

### Discarding a mission

The addon enforces its save limits, such as `OCAP_settings_minMissionTime`, by
not saving a recording. A streamed recording already lives on the server,
which would save it as `partial` once its producer is gone. So instead of
`end_mission` the producer sends a numbered `discard_mission`, whose payload
names the mission (`{"missionId":"…","producerId":"…"}`):

- The server removes the recording's `streaming` row and files, along with the
  partial and failed segments earlier attempts of the same mission id left
  behind, and acknowledges it like `end_mission`
  (`{"type":"ack","for":"discard_mission","seq":N}`). Recordings marked as
  saved through `end_mission` (`stream_ended`, set before the session leaves
  the registry) are never removed.
- It also ends a legacy session (no numbering) the same way; the disconnect that
  follows no longer saves it as `partial`.
- Like `end_mission`, it is acknowledged only once the recording is gone: until
  then progress acknowledgements stop short of its number. If the removal
  fails, the server closes the connection without acknowledging it, marks the
  session's row `failed` (it is removed last), and the producer repeats the
  discard. A legacy session has no mission id to repeat it by; its row stays
  `failed`.
- The mission id is remembered as finished for an hour, in memory only, so a
  producer whose acknowledgement was lost gets `resume_completed`. After a web
  restart it gets `resume_unknown` and repeats the discard, which finds nothing
  left to remove. A live connection repeats it by resending the mission from
  its spool into a new session first, which the discard then drops with the
  rest; recovery repeats it without a session.
- An unconfirmed discard stays in the extension's spool. Recovery sends only the
  `discard_mission` again, never the mission data. When the server no longer
  holds the session (`resume_unknown`), for example because the resume grace
  expired and the mission was saved as `partial`, or the web server restarted
  and marked it `failed`, the discard is sent without a session. The server
  then removes every recording of that mission id not saved through
  `end_mission`, and acknowledges it without `seq`. It holds off a start of the
  mission id meanwhile. A session of the mission still waiting for its producer
  (`producerId` must match) is dropped in its place, and one being saved is
  waited for. One a connection still feeds, or another producer's, is left
  alone, and the discard is not acknowledged.
- Files are removed on a best-effort basis, as for a deleted operation: once the
  row is gone, the discard counts as done.

The extension sends `discard_mission` only to servers that acknowledged
`start_mission`, or answered `resume` for the session-less form, with
`protocolVersion: 3` or later. With an older server it closes the connection
instead, and that server saves the recording as `partial`.

### Legacy producers

For producers without `protocolVersion: 2` or later, disconnecting without `end_mission`,
including an addon/extension crash or a normal WebSocket close, finalizes
received data and appends `partial` to the mission's existing tags. Repeated
starts cannot silently discard an active mission. Their reconnect starts a new
recording segment.

The session retains history in web memory until it is saved. A web process
crash is not the same as a producer disconnect and does not guarantee a finalized
recording. This protocol does not yet include a durable ingestion journal.

### Verification

Run `go test ./...` and the UI typecheck, tests, lint and build normally. The
ingestion tests cover every shared message type, both output formats, late frames,
gaps, snapshot sidecars, failed finalization and legacy fallback. The companion
extension also has an opt-in test using its real WebSocket backend:

```sh
OCAP_TEST_WEB_URL=http://127.0.0.1:5000 OCAP_TEST_WEB_SECRET=same-secret \
  go test ./internal/storage/websocket -run 'TestWebIngestionIntegration|TestWebResumeIntegration' -count=1 -v
```

Use a disposable web database/data directory with streaming enabled for that test.
`TestWebResumeIntegration` routes the extension through a proxy that it cuts three
times mid-mission, and expects one complete, non-partial recording.

## Playback Flow

```mermaid
flowchart TD
    A[User selects recording] --> B{Check storageFormat}

    B -->|protobuf| C[Streaming Mode]
    B -->|json or empty| D[Legacy Mode]

    subgraph Legacy[Legacy Mode - small recordings]
        D --> D1[Download entire JSON.gz]
        D1 --> D2[Decompress in browser]
        D2 --> D3[Load all data into memory]
        D3 --> D4[Start playback]
    end

    subgraph Streaming[Streaming Mode - large recordings]
        C --> C1[Fetch manifest]
        C1 --> C2[Initialize entities from manifest]
        C2 --> C3[Start playback]
        C3 --> C4{Need chunk for current frame?}
        C4 -->|Chunk in memory| C5[Use cached chunk]
        C4 -->|Chunk not loaded| C6{Check browser cache}
        C6 -->|Cache hit| C7[Load from OPFS/IndexedDB]
        C6 -->|Cache miss| C8[Fetch chunk from server]
        C8 --> C9[Cache in browser storage]
        C7 --> C10[Decode chunk]
        C9 --> C10
        C10 --> C11[Store in memory LRU cache]
        C11 --> C5
        C5 --> C12[Update entity positions]
        C12 --> C13{Playback continues?}
        C13 -->|Yes| C4
        C13 -->|No| C14[End]
    end

    D4 --> E[Playback running]
    C14 --> E
```

### Playback analysis and player detail

- **Event factions follow the recorded frame.** Friendly-fire checks resolve sides for both the victim and the source at the hit or kill frame. A unit can change side during a recording, including during Zeus remote control. Older recordings or an unloaded chunk fall back to the unit's spawn side. Startup reads the manifest and first chunk. The event side index samples later chunks as playback or analysis loads them and retains the sampled sides after eviction. The reactive event reference version refreshes filters and scores as that evidence arrives. [Event side index](../ui/src/playback/eventSides.ts) · [Playback engine](../ui/src/playback/engine.ts)
- **Whole-mission analysis visits each chunk while it is held.** Use `visitAllFrames()` for work such as FPS diagnostics and occupancy totals. Fetching every chunk first would evict early frames from the bounded cache before analysis could read them. The traversal restores the playhead chunk when it finishes or a later chunk fails. [Playback engine](../ui/src/playback/engine.ts)
- **Player detail can arrive after playback starts.** Inline snapshots and per-player sidecars feed the same index. Each player and snapshot type has its own chain, and readers use the latest reconstructed payload at or before the requested frame. Active map transmissions request the radio data they need even if the viewer has never opened Comms or a profile. Requests share the playback engine's sidecar cache and discard results for a recording that has since been replaced. [Event manager](../ui/src/playback/eventManager.ts) · [Render bridge](../ui/src/pages/recording-playback/useRenderBridge.ts)

- **Player profiles follow the playhead across respawns.** The Units roster groups lives by player and group. An open profile follows the recorded UID across groups and uses the named roster slot when there is no UID. Gear, medical, stamina, and radio snapshots stay with their recorded unit ID, so a new life waits for its own first sample. [Units roster](../ui/src/pages/recording-playback/components/UnitsTab.tsx) · [Respawn regression](../ui/src/pages/recording-playback/__tests__/UnitsTab.test.tsx)

Run `go run ./cmd/ocap-testkit run playback-delivery` for the local checks, including equivalent full JSON snapshots and compact protobuf snapshot sidecars. [Testkit](testkit.md#cases)

## Conversion Flow

Startup requeues interrupted conversions before starting workers or opening the
HTTP routes. Recovery checks the row and its status under the same reservation
used by uploads. Recovery and retry leave existing playback files in place.
When a failed row already has a protobuf directory, retry verifies its
`.json.gz` source through the end of the recording before resetting the row.

The worker builds the new manifest and chunks in private staging on the same
filesystem. When replacing an existing directory, it records the swap in
`upload_swaps` before moving the old directory aside. If publication fails or
the process exits during the swap, rollback or startup recovery restores the
previous directory. Neither step moves the source JSON.

A manual conversion of a completed JSON recording leaves its status completed
until the replacement commits. A failed or interrupted job leaves the original
playable. During a pending swap, replay requests return HTTP 503 with
`Retry-After` and `no-store`. Successful responses use the opened file for
the entire transfer. On-demand v2 downloads hold the artifact lock while reading snapshots and chunks so a rollback cannot hide medical events. Public recording URLs require cache revalidation on every request. Repairs can preserve modification times, so HTTP
revalidation uses content ETags where available and ignores date validators.

```mermaid
flowchart TD
    A[New JSON.gz uploaded] --> B[Stored in database]
    B --> C{Conversion enabled?}

    C -->|No| D[Stays as JSON]
    D --> E[Legacy playback only]

    C -->|Yes| F[Mark as pending]
    F --> G[Background worker picks up]

    subgraph Conversion[Conversion Process]
        G --> H[Read JSON.gz]
        H --> I[Parse entities and frames]
        I --> J[Split into chunks]
        J --> L[Encode as .pb files]
        L --> N[Write manifest + chunks]
    end

    N --> O[Update database]
    O --> P[storageFormat = protobuf]
    P --> Q[Streaming playback available]

    subgraph Manual[Manual Conversion via CLI]
        R[convert --input file.gz] --> H
        S[convert --all] --> G
    end
```

### Statistics and the player index

See [recording recovery regressions](recording-recovery.md) for the review history and executable recovery checks.

- **Native chunk integrity.** Finalized native recordings carry a SHA-256 digest for each chunk in the manifest. Player backfill checks the bytes against those digests before using telemetry, including when a partial chunk still decodes. Older native manifests without digests use the existing sparse chunk checks. [Native writer](../internal/ingestion/chunk_flusher.go) · [Telemetry reader](../internal/storage/player_positions.go)
- **Restored protobuf artifacts trigger another index pass.** Manifests, historical chunks and medical snapshot sidecars can decode from a valid prefix. The index records its inputs and checks ready reports for changes during backfill, including after a restart. Provisional reports retain byte evidence for readable inputs and mark declared sidecars that could not be read. A repair can update figures when previously read inputs match or extend their saved prefixes and missing inputs become available. A manifest extension may introduce additional inputs. A ready converted v1 index also checks for a returning JSON source. [Artifact tracking](../internal/storage/player_index_artifacts.go) · [Backfill](../internal/conversion/worker.go)
- **Index recovery uses the recording source.** The worker reads native v2 first, then gzip JSON, plain JSON, and finally converted v1 protobuf. It checks native metadata against the saved operation before accepting a new index; a converted manifest is checked against the saved totals but not the map, which an upload may leave as `unknown`. An unreadable preferred copy leaves verified figures searchable and the index pending. A Protobuf file cut at a field boundary still decodes, and can change which player receives credit. A refresh with the current index revision from the same copy keeps verified figures and retries unless measurements match for each player and the weapon breakdown agrees. It keeps provisional figures against a read that measures less. A revision bump can change figures. On a first index, a readable fallback can supply provisional figures. When a declared medical sidecar disappears, the affected player keeps their stored medical figures until the sidecar can be read again. [Worker](../internal/conversion/worker.go) · [Player index](../internal/server/players.go)
- **The first sweep after an upgrade can correct counters.** Older databases may have no source recorded for their player rows. The worker checks whether the available recording accounts for the stored players and events. A plain-only recording can finish backfill with a corrected team-kill count when a player changed sides. An incomplete copy keeps the operation pending for another sweep. [Upgrade and recovery tests](../internal/conversion/players_test.go)
- **A hit belongs to whoever fired.** A player is credited with a combat event only while they controlled the unit. A native hit is linked to its raw projectile and credited by the frame it was fired on. An AI round landing after a takeover is not the player's, and the player's round landing after a disconnect still is. Event timing, side checks and weapon totals keep the impact frame and every hit. v1 JSON has no raw projectiles, so its hits are credited at impact. [Native reader](../internal/storage/protobuf_v2.go) · [Combat statistics](../internal/conversion/player_combat.go)
- **Conversion keeps whether control was recorded.** A v1 JSON unit state carries a player-control flag only from producers that sent one, and a state without it is not evidence of AI control. Schema-v1 `is_player` cannot say whether the flag was there, so conversion sets `player_flag_missing` on each unit state whose row lacked it, and `player_control_recorded` on each unit to say it did so. A reader of the conversion alone then treats a state with the flag and without player control as AI, as the JSON reader does, even beside rows without the flag. Control is known only for the frames whose state carried the flag, and is read without the capture interval that movement needs. States without the flag, and recordings converted before these fields existed, keep the reading for recordings without the flag. [Schema](../pkg/schemas/protobuf/v1/ocap.proto) · [Telemetry](../internal/storage/player_positions.go)
- **Movement requires recorded coordinates.** New v1 conversions set `position_missing` on a state whose JSON row lacks usable horizontal coordinates. Older v1 recordings keep the existing interpretation of their stored coordinates, including the origin. Both readers start a new movement segment after an empty row. A native disconnect before the first position leaves the v1 export starting at the first recorded sample. [Movement tests](../internal/storage/player_positions_test.go) · [Export tests](../internal/ingestion/export_v1_from_v2_test.go)

## Browser Caching

The browser uses a two-tier caching system:

1. **Memory Cache (LRU)**: Up to 3 chunks kept in RAM for instant access
2. **Persistent Cache (OPFS/IndexedDB)**: Chunks saved to browser storage for future sessions

This allows:
- Smooth playback without re-downloading chunks
- Seeking to previously viewed sections instantly
- Reduced server load on repeat viewings
