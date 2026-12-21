# Operational verification

## Startup and release

Build the SPA before deploying a server binary. The embed package can compile without built assets so the Vite proxy can drive API-only development. `OCAP_STATIC` overrides the embed. The [Dockerfile](../Dockerfile) builds and embeds the SPA and the [release workflow](../.github/workflows/build.yml) builds target binaries and injects version metadata. The full image adds map tools and their runtime libraries.

Use the [configuration and deployment guide](../README.md#configuration) for storage paths, proxy settings, and HTTP timeouts. For a release smoke on the intended platform, start with an isolated database, data directory and synthetic secret. Confirm the health and version endpoints, load the SPA and a hashed asset under the configured prefix, then stop the service. For a panel deployment, confirm the listener uses the assigned `SERVER_PORT` and the expected persistent paths. For reverse-proxied Steam sign-in, verify the external scheme, host and prefix through login and callback. Ensure a viewer can open a recording without acquiring admin access.

Server startup takes an exclusive lock on `<database>.publication.lock`, next to the database file with links and `file:` URIs resolved, while recovering the archive. Conversion writers share that lock while staging and publishing. If startup reports an active publication, retry startup after the writer finishes. Leave the lock file in place.

If `convert --input` reports pending publication, wait for the active writer to finish. After an interrupted swap, restart the web server with the same database and data directory so startup recovery can restore the previous replay. Retry the conversion after recovery. Keep the staging directory and swap journal intact.

Without `auth.sessionSecret`, the key that signs login tokens is in `<database>.session-key`. The server creates it for its own account only and replaces it when the file is damaged or other accounts can read it, which ends every session. On Windows the file takes its access from the database's folder, so restrict that folder. Treat a copy of the file as a credential. A database restored without it works, and users sign in again. If the server warns that it cannot store the key, sessions end at each restart until the folder is writable.

## Map import and recovery

See the [Map Manager deployment notes](../README.md#docker). Use `OCAP_TMP` when the system temp volume lacks space for map processing. It redirects scratch for the server and the GDAL and tippecanoe subprocesses. The HTTP handler owns the extracted upload until the job manager accepts it. During shutdown, the manager cancels queued imports and removes their staging directories. On successful processing, [JobManager](../internal/maptool/jobmanager.go) removes job scratch and the explicitly assigned extraction directory. Failed jobs can leave scratch and incomplete output. The scanner reads `error.json` for incomplete outputs so the cause survives reload or restart. Inspect the job error, tools, and scratch space before re-uploading. Use the admin cancel action for an active job. Inspect its resulting state and paths before removing any retained files.

Preserve the world name from the export metadata and the output layout read by the scanner and playback. MapLibre styles sort categories to keep rendering stable when input layers arrive in a different order. [Scanner](../internal/maptool/scanner.go) · [Styles](../internal/maptool/styles.go)

In a disposable full-image instance, import a small synthetic export. Verify the job reaches completion via the event stream, the map is listed, and its styles and tiles load in the browser. Cancel an import and run one import with a missing input to check status, retained artifacts, and recovery. Confirm the first and updated job lists agree after reconnect. The local [map-boundary case](testkit.md#cases) exercises the Go and UI boundaries with synthetic input, without running GDAL, tippecanoe, or PMTiles.

## Arsenal loadout import

Use a sample loadout with a carried item, a loaded magazine, a binocular, and a modded assigned radio. In playback, open the player's Gear tab at the sample frame. Run the [playback-delivery case](testkit.md#cases) to check reconstruction and both output formats locally.

1. Copy the vanilla export and import it with Ctrl+V in the editor or main-menu Virtual Arsenal. Use that environment because multiplayer clipboard access blocked this check in prior testing.
2. Copy the ACE export and import it in ACE Arsenal with the same mod set. Confirm the radio occupies the radio slot and the binocular occupies its dedicated slot.
3. Compare the imported loadout with the source Gear tab. Check the container item count, the loaded magazine, and that the radio is accepted as its base class. When editing an export format, import the previous and proposed outputs against the same loadout.

The vanilla import format was established by in-game comparisons. Its header, spacing, magazine and assigned-item commands carry compatibility requirements. The exporter documents those details. [Arsenal exporter](../ui/src/pages/recording-playback/arsenalExport.ts)
