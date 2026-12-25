# Optional Munitions & Ballistics Catalogs

OCAP2 Web renders explosion blast radii and extrapolated bullet trajectories during mission playback. Out of the box, playback works with **zero configuration** using recorded event data and built-in Arma 3 defaults — even on servers with no catalog configured.

Operators and communities playing with custom modpacks can optionally populate the `munitions-catalogs/` folder so OCAP resolves accurate blast/fragmentation radii, human-readable munition names, and per-weapon/per-magazine muzzle velocities without maintainers having to maintain mod lists upstream.

## Server Configuration (`munitions-catalogs/*`)

Both explosive blast metadata and ballistic bullet speeds are independently optional via `setting.json` (or env vars `OCAP_MUNITIONS_DIR`, `OCAP_MUNITIONS_EXPLOSIVES`, `OCAP_MUNITIONS_BALLISTICS`):

```json
{
  "munitions": {
    "dir": "munitions-catalogs",
    "explosives": true,
    "ballistics": true
  }
}
```

- If `dir` does not exist or is empty, OCAP starts normally and uses built-in defaults.
- Drop any number of catalog or dump files into `munitions-catalogs/` (e.g. `vanilla.json`, `modpack-a.rpt`, `modpack-b.json.gz`).
- On startup (or via `ocap-webserver munitions sync`), OCAP reads every supported file matched by `munitions-catalogs/*`, deduplicates entries by lowercase `CfgAmmo` classname, merges display names/aliases/magazines/weapons/icons/ballistics (including per-magazine and weapon `initSpeed` overrides), computes core and effective blast radii, and writes `munitions-catalogs/catalog.merged.json` as an optional cache.
- Read-only directories (e.g. a `:ro` Docker bind mount) are supported: OCAP logs a warning that `catalog.merged.json` could not be written and serves the merged in-memory catalog normally.
- In Docker deployments, the runtime `WORKDIR` is `/usr/local/ocap` and the declared data volume is `/var/lib/ocap/data`: mount your catalog folder at `-v ./munitions-catalogs:/usr/local/ocap/munitions-catalogs:ro`, or place it under `/var/lib/ocap/data/munitions-catalogs` with `OCAP_MUNITIONS_DIR=/var/lib/ocap/data/munitions-catalogs`.
- Setting `munitions.explosives: false` disables catalog explosive enrichment only; recorded `explosion` events still render on the map with their recorded radius and keep their View Settings toggle.
- `catalog.merged.json` is skipped when scanning inputs and regenerated whenever source files exist, so adding or replacing dump files and restarting always produces a clean deduplicated catalog. If you start from a shared pre-merged `catalog.merged.json` and later add another dump beside it, rename the shared file (e.g. `base.json`) so its entries are merged rather than overwritten. `ocap-webserver munitions inspect` reads the directory without rewriting `catalog.merged.json`.

## Supported Input Formats

All formats (plain or `.gz` compressed) are detected automatically by the Go server and CLI:

1. **Slim OCAP munitions catalog JSON** (`schemaVersion: 1`, `munitions: [...]`, `ballistics: [...]`) — produced by `ocap-webserver munitions import` or `catalog.merged.json`.
2. **Raw `ClassDumper.VR` dumps** (`.rpt`, `.txt`, `.jsonl` containing `A3DUMP|` / `A3DUMP_PART|` lines) — produced by [missions/ClassDumper.VR](../missions/ClassDumper.VR/README.md) or any compatible Arma 3 config dumper.
3. **Section-based Arma 3 catalog JSON** — extracts `mission_assets.ammo`, `arsenal.magazines_and_ordnance.*`, and `arsenal.weapons.*` while ignoring unrelated sections.

## Generating a Dump & CLI Usage

Use [missions/ClassDumper.VR](../missions/ClassDumper.VR/README.md) in Arma 3 Eden Editor to export both explosives and ballistics (or either one on its own). Save the output into `munitions-catalogs/`, or compile a slim JSON file first:

```bash
# Import both explosives and ballistics
ocap-webserver munitions import -o munitions-catalogs/modpack.json raw-dump.txt

# Import explosives only, or ballistics only
ocap-webserver munitions import --ballistics=false -o munitions-catalogs/explosives.json raw-dump.txt
ocap-webserver munitions import --explosives=false -o munitions-catalogs/ballistics.json raw-dump.txt

# Deduplicate all files in munitions-catalogs/ into catalog.merged.json
ocap-webserver munitions sync --dir munitions-catalogs

# Inspect resolved blast radii and/or bullet speed
ocap-webserver munitions inspect --dir munitions-catalogs G_40mm_HE
ocap-webserver munitions inspect --dir munitions-catalogs arifle_MX_F
```

## Blast Radius & Ballistic Trajectory Playback

- **Explosion blast radii:**
  - **Core radius (`coreRadius`)**: `CfgAmmo.indirectHitRange` from the recorded explosion event or catalog entry, falling back to category baselines when absent.
  - **Effective blast radius (`blastRadius`)**: models Arma 3 indirect splash falloff (up to `4 × indirectHitRange` scaled by `indirectHit`, tapered for large ordnance) and incorporates optional ACE3 fragmentation parameters (`ace_frag_*`).
  - **Fallback:** works without a catalog using recorded `explosion` payloads and category-based outer radius estimation.
- **Bullet & projectile trajectory extrapolation:**
  - **Advanced (default when metadata is available on the canvas renderer):** resolves shooter muzzle velocity (`initSpeed`, honoring per-magazine velocities and `CfgWeapons.initSpeed` overrides/multipliers across all compatible magazines) and aerodynamic drag (`airFriction`) from the optional catalog using:
    1. Per-shot `weapon` / `magazine` metadata from native v2 recordings (covers players, AI, and vehicle weapons directly).
    2. Player `inventorySnapshot` weapon + catalog-compatible loaded magazine (loading per-unit snapshot sidecars on demand for chunked v1 recordings).
    3. Same-frame `hit`/`killed` combat event weapon names when present, falling back to occupied vehicle type or built-in infantry defaults (for example, v1 AI shots without a combat event on the same frame; v1 recordings do not distinguish turret gunners from cargo passengers firing personal weapons, whereas native v2 per-shot metadata handles both directly).
    Works even when the server has no catalog. Trajectories smoothly extend forward in real time on the canvas along the ballistic path with a bright leading tip, staggering multi-round bursts, carrying long-range flights across frames, and freezing mid-flight when paused.
  - **Simple:** classic instant static firelines. Switch between **Advanced** and **Simple** anytime in **View Settings**.
  - **Slow-motion playback:** speed strip supports down to **0.1×** (`0.1×`, `0.25×`, `0.5×`, `1×`, `2×`, `5×`, `10×`, `20×`, `60×`) for inspecting gunfights and ballistic flights frame by frame.

## HTTP API

Authenticated viewers (or anyone in `public` auth mode) can read the compiled catalog from:

```
GET /api/v1/munitions
```

When no catalog files are installed, the endpoint returns `{"schemaVersion":1,"features":{"explosives":true,"ballistics":true},"sourceCount":0,"munitionCount":0,"ballisticCount":0,"munitions":[],"ballistics":[]}`.
