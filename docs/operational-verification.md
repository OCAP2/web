# Operational verification

## Startup and release

Build the SPA before deploying a server binary. The embed package can compile without built assets so the Vite proxy can drive API-only development. `OCAP_STATIC` overrides the embed. The [Dockerfile](../Dockerfile) builds and embeds the SPA and the [release workflow](../.github/workflows/build.yml) builds target binaries and injects version metadata. The full image adds map tools and their runtime libraries.

Use the [configuration and deployment guide](../README.md#configuration) for storage paths, proxy settings, and HTTP timeouts. For a release smoke on the intended platform, start with an isolated database, data directory and synthetic secret. Confirm the health and version endpoints, load the SPA and a hashed asset under the configured prefix, then stop the service. For a panel deployment, confirm the listener uses the assigned `SERVER_PORT` and the expected persistent paths. For reverse-proxied Steam sign-in, verify the external scheme, host and prefix through login and callback. Ensure a viewer can open a recording without acquiring admin access.

## Map import and recovery

See the [Map Manager deployment notes](../README.md#docker). Use `OCAP_TMP` when the system temp volume lacks space for map processing. It redirects scratch for the server and the GDAL and tippecanoe subprocesses. The HTTP handler owns the extracted upload until submission. On successful processing, [JobManager](../internal/maptool/jobmanager.go) removes job scratch and the explicitly assigned extraction directory. Failed jobs can leave scratch and incomplete output. The scanner reads `error.json` for incomplete outputs so the cause survives reload or restart. Inspect the job error, tools, and scratch space before re-uploading. Use the admin cancel action for an active job. Inspect its resulting state and paths before removing any retained files.

In a disposable full-image instance, import a small synthetic export. Verify the job reaches completion via the event stream, the map is listed, and its styles and tiles load in the browser. Cancel an import and run one import with a missing input to check status, retained artifacts, and recovery. Confirm the first and updated job lists agree after reconnect. The local [map-boundary case](../testkit/README.md#cases) exercises the Go and UI boundaries with synthetic input, without running GDAL, tippecanoe, or PMTiles.
