# ClassDumper.VR (OCAP2 Munitions & Ballistics Dumper)

Lightweight Arma 3 Virtual Reality scenario that exports live `CfgAmmo`, `CfgMagazines`, and slim `CfgWeapons` magazine-link metadata for OCAP2 Web's optional `munitions-catalogs/` folder:

- **Explosives (optional):** `indirectHitRange`, `indirectHit`, `explosive`, simulation type, submunitions, mine triggers, optional ACE3 fragmentation parameters (`ace_frag_*`), display names, and magazine icons.
- **Ballistics / Bullet Speeds (optional):** `initSpeed`, `typicalSpeed`, `airFriction`, `caliber`, and weapon → magazine links for advanced ballistic bullet trajectory extrapolation.

Both sections can be toggled independently from the player scroll menu (Full Munitions + Ballistics, Explosives Only, Ballistics Only, or RPT Log).

## How to Run

1. Copy the `ClassDumper.VR` folder into your Arma 3 missions directory:
   - Default profile: `%USERPROFILE%\Documents\Arma 3\missions\ClassDumper.VR`
   - Named profile: `%USERPROFILE%\Documents\Arma 3 - Other Profiles\<Profile>\missions\ClassDumper.VR`
2. Launch Arma 3 with the modpack you want to catalog (or vanilla Arma 3).
3. Open **Eden Editor → Virtual Reality → Open ClassDumper → Play Scenario**.
4. Wait for the `OCAP Munitions ClassDumper Complete` hint (or choose a mode from the scroll menu):
   - **Clipboard mode (default):** paste the clipboard into a file such as `modpack-name.txt` inside your server's `munitions-catalogs/` folder.
   - **RPT mode (automatic fallback if > 8 MB, or chosen from the scroll menu):** copy the latest `.rpt` from `%LOCALAPPDATA%\Arma 3\` into `munitions-catalogs/`.
5. Repeat across as many modpacks as you like — drop each dump into `munitions-catalogs/`.

## Using the Dumps in OCAP2 Web

You do **not** have to merge dumps manually:

- Start `ocap-webserver`: on startup it reads all files in `munitions-catalogs/*`, deduplicates and merges them by `CfgAmmo` classname, and writes `munitions-catalogs/catalog.merged.json`.
- Or convert/sync offline with the built-in Go CLI (passing `--explosives=false` or `--ballistics=false` to keep only one half):

```bash
# Convert one or more raw dumps into a compact shareable JSON catalog
ocap-webserver munitions import -o munitions-catalogs/my-modpack.json dump1.txt dump2.rpt

# Deduplicate all files in munitions-catalogs/ and refresh catalog.merged.json
ocap-webserver munitions sync --dir munitions-catalogs

# Inspect resolved blast radii and bullet speed for a class, weapon, magazine, or name
ocap-webserver munitions inspect --dir munitions-catalogs G_40mm_HE
ocap-webserver munitions inspect --dir munitions-catalogs arifle_MX_F
```
