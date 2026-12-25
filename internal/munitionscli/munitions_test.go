package munitionscli

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OCAP2/web/internal/munitions"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRunUsageAndUnknown(t *testing.T) {
	var out, errBuf bytes.Buffer
	assert.Equal(t, 0, run(nil, &out, &errBuf))
	assert.Contains(t, out.String(), "ocap-webserver munitions")

	out.Reset()
	assert.Equal(t, 0, run([]string{"help"}, &out, &errBuf))
	assert.Contains(t, out.String(), "Subcommands:")

	out.Reset()
	errBuf.Reset()
	assert.Equal(t, 2, run([]string{"bogus"}, &out, &errBuf))
	assert.Contains(t, errBuf.String(), "unknown subcommand")

	// Cover exported Run entrypoint with help flag.
	assert.Equal(t, 0, Run([]string{"--help"}))
}

func TestRunImportSyncInspect(t *testing.T) {
	dir := t.TempDir()
	dumpFile := filepath.Join(dir, "sample.rpt")
	dumpContent := strings.Join([]string{
		`A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"Sh_82mm_AMOS","display_name":"82mm HE","ammo_sim":"shotShell","ammo_indirect_hit":120,"ammo_indirect_range":18,"ammo_explosive":0.9,"typical_speed":200,"default_magazine":"8Rnd_82mm_Mo_shells","ace_frag":{"enabled":1,"metal":3000,"charge":420}}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgMagazines","classname":"30Rnd_556x45_Stanag","display_name":"5.56mm Mag","ammo":"B_556x45_Ball","ammo_sim":"shotBullet","init_speed":880}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgWeapons","classname":"arifle_MX_F","display_name":"MX","magazines":["30Rnd_556x45_Stanag"]}`,
	}, "\n") + "\n"
	require.NoError(t, os.WriteFile(dumpFile, []byte(dumpContent), 0o644))

	catDir := filepath.Join(dir, "munitions-catalogs")
	outFile := filepath.Join(catDir, "vanilla.json")

	// Import into slim catalog file.
	var out, errBuf bytes.Buffer
	assert.Equal(t, 0, run([]string{"import", "-o", outFile, dumpFile}, &out, &errBuf))
	assert.Contains(t, out.String(), "Wrote 1 explosives and 2 ballistics")
	require.FileExists(t, outFile)

	// Sync folder to produce catalog.merged.json.
	out.Reset()
	errBuf.Reset()
	assert.Equal(t, 0, run([]string{"sync", "--dir", catDir}, &out, &errBuf))
	assert.Contains(t, out.String(), "Synced 1 explosives and 2 ballistics")
	require.FileExists(t, filepath.Join(catDir, munitions.MergedCatalogFilename))

	// Inspect matching explosive + ballistic entry.
	out.Reset()
	errBuf.Reset()
	assert.Equal(t, 0, run([]string{"inspect", "--dir", catDir, "Sh_82mm_AMOS"}, &out, &errBuf))
	assert.Contains(t, out.String(), "82mm HE")
	assert.Contains(t, out.String(), "Frag radius:")
	assert.Contains(t, out.String(), "Magazines:")
	assert.Contains(t, out.String(), "Ballistic:")

	// Inspect bullet weapon speed.
	out.Reset()
	errBuf.Reset()
	assert.Equal(t, 0, run([]string{"inspect", "--dir", catDir, "arifle_MX_F"}, &out, &errBuf))
	assert.Contains(t, out.String(), "initSpeed=880.0 m/s")
	assert.Contains(t, out.String(), "Weapons:")

	// Inspect missing entry.
	out.Reset()
	errBuf.Reset()
	assert.Equal(t, 0, run([]string{"inspect", "--dir", catDir, "NoSuchAmmo"}, &out, &errBuf))
	assert.Contains(t, out.String(), "No catalog match")

	// Inspect must be read-only and must not create or rewrite catalog.merged.json.
	inspectDir := filepath.Join(dir, "inspect-only")
	require.NoError(t, os.MkdirAll(inspectDir, 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(inspectDir, "pack.rpt"), []byte(dumpContent), 0o644))
	out.Reset()
	errBuf.Reset()
	assert.Equal(t, 0, run([]string{"inspect", "--dir", inspectDir, "arifle_MX_F"}, &out, &errBuf))
	assert.Contains(t, out.String(), "initSpeed=880.0 m/s")
	assert.NoFileExists(t, filepath.Join(inspectDir, munitions.MergedCatalogFilename))

	// Sync on an unwritable cache path warns to stderr but still reports merged counts.
	roSyncDir := filepath.Join(dir, "ro-sync")
	require.NoError(t, os.MkdirAll(filepath.Join(roSyncDir, munitions.MergedCatalogFilename), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(roSyncDir, "pack.rpt"), []byte(dumpContent), 0o644))
	out.Reset()
	errBuf.Reset()
	assert.Equal(t, 0, run([]string{"sync", "--dir", roSyncDir}, &out, &errBuf))
	assert.Contains(t, errBuf.String(), "warning:")
	assert.Contains(t, out.String(), "Merged 1 explosives and 2 ballistics")
	assert.Contains(t, out.String(), "cache not written")

	// Sync empty/missing directory.
	out.Reset()
	errBuf.Reset()
	assert.Equal(t, 0, run([]string{"sync", "--dir", filepath.Join(dir, "empty")}, &out, &errBuf))
	assert.Contains(t, out.String(), "No munitions found")
}

func TestRunErrorPaths(t *testing.T) {
	var out, errBuf bytes.Buffer

	// Flag parse errors.
	assert.Equal(t, 2, run([]string{"sync", "--bad-flag"}, &out, &errBuf))
	assert.Equal(t, 2, run([]string{"import", "--bad-flag"}, &out, &errBuf))
	assert.Equal(t, 2, run([]string{"inspect", "--bad-flag"}, &out, &errBuf))

	// Missing args / required flags.
	assert.Equal(t, 2, run([]string{"import"}, &out, &errBuf))
	assert.Equal(t, 2, run([]string{"import", "some.rpt"}, &out, &errBuf))
	assert.Equal(t, 2, run([]string{"inspect"}, &out, &errBuf))

	// Missing input file.
	assert.Equal(t, 1, run([]string{"import", "-o", filepath.Join(t.TempDir(), "out.json"), filepath.Join(t.TempDir(), "missing.rpt")}, &out, &errBuf))

	// Write failure (output path is an existing directory).
	dir := t.TempDir()
	validFile := filepath.Join(dir, "ok.json")
	require.NoError(t, os.WriteFile(validFile, []byte(`[{"ammo":"GrenadeHand","indirectHitRange":6}]`), 0o644))
	outDir := filepath.Join(dir, "occupied")
	require.NoError(t, os.MkdirAll(outDir, 0o755))
	assert.Equal(t, 1, run([]string{"import", "-o", outDir, validFile}, &out, &errBuf))

	// Sync / inspect error when pre-merged file is corrupt and no raw inputs exist.
	badDir := filepath.Join(dir, "badcat")
	require.NoError(t, os.MkdirAll(badDir, 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(badDir, munitions.MergedCatalogFilename), []byte("corrupt"), 0o644))
	assert.Equal(t, 1, run([]string{"sync", "--dir", badDir}, &out, &errBuf))
	assert.Equal(t, 1, run([]string{"inspect", "--dir", badDir, "GrenadeHand"}, &out, &errBuf))
}
