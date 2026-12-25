package munitions

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestACEFragIsEmpty(t *testing.T) {
	var nilFrag *ACEFrag
	assert.True(t, nilFrag.IsEmpty())
	assert.True(t, (&ACEFrag{}).IsEmpty())
	assert.False(t, (&ACEFrag{Enabled: 1}).IsEmpty())
	assert.False(t, (&ACEFrag{Metal: 120}).IsEmpty())
}

func TestClassifyAndRadii(t *testing.T) {
	cases := []struct {
		name     string
		entry    Entry
		wantCat  Category
		wantZero bool
	}{
		{
			name: "hand grenade with indirectHitRange",
			entry: Entry{
				Ammo: "GrenadeHand", DisplayName: "M67 Frag", Simulation: "shotGrenade",
				Hit: 8, IndirectHit: 8, IndirectHitRange: 6, Explosive: 1,
			},
			wantCat: CategoryGrenade,
		},
		{
			name: "ugl 40mm HE",
			entry: Entry{
				Ammo: "G_40mm_HE", DisplayName: "40 mm HE Grenade Round", Simulation: "shotShell",
				Hit: 80, IndirectHit: 8, IndirectHitRange: 6, Explosive: 1, Tags: []string{"ugl", "he"},
			},
			wantCat: CategoryUGL,
		},
		{
			name: "heat rocket",
			entry: Entry{
				Ammo: "R_PG32V_F", DisplayName: "RPG-42 Rocket HEAT", Simulation: "shotRocket",
				Hit: 150, IndirectHit: 20, IndirectHitRange: 4, Explosive: 0.4, Tags: []string{"heat"},
			},
			wantCat: CategoryRocket,
		},
		{
			name: "missile classified as rocket by hydra keyword",
			entry: Entry{
				Ammo: "Hydra_M247_Rocket", DisplayName: "Hydra 70 M247", Simulation: "shotMissile",
				IndirectHit: 180, IndirectHitRange: 45, Explosive: 0.8,
			},
			wantCat: CategoryRocket,
		},
		{
			name: "guided anti-tank missile",
			entry: Entry{
				Ammo: "M_Titan_AT", DisplayName: "Titan AT Missile", Simulation: "shotMissile",
				IndirectHit: 50, IndirectHitRange: 4, Explosive: 0.8,
			},
			wantCat: CategoryMissile,
		},
		{
			name: "placed demolition charge",
			entry: Entry{
				Ammo: "DemoCharge_Remote_Ammo", DisplayName: "M112 Demolition Block", Simulation: "shotMine",
				IndirectHit: 1000, Explosive: 1, MineTrigger: "RemoteTrigger",
			},
			wantCat: CategoryExplosive,
		},
		{
			name: "anti-personnel mine",
			entry: Entry{
				Ammo: "APERSMine_Range_Ammo", DisplayName: "APERS Mine", Simulation: "shotMine",
				IndirectHit: 25, IndirectHitRange: 6, Explosive: 1,
			},
			wantCat: CategoryMine,
		},
		{
			name: "mortar shell with ACE frag",
			entry: Entry{
				Ammo: "Sh_82mm_AMOS", DisplayName: "82mm HE Mortar", Simulation: "shotShell",
				IndirectHit: 120, IndirectHitRange: 18, Explosive: 0.9,
				ACEFrag: &ACEFrag{Enabled: 1, Metal: 3000, Charge: 420},
			},
			wantCat: CategoryMortar,
		},
		{
			name: "artillery shell",
			entry: Entry{
				Ammo: "Sh_155mm_AMOS", DisplayName: "155mm HE Shell", Simulation: "shotShell",
				IndirectHit: 240, IndirectHitRange: 28, Explosive: 0.9,
			},
			wantCat: CategoryShell,
		},
		{
			name: "heavy bomb",
			entry: Entry{
				Ammo: "Bo_GBU12_LGB", DisplayName: "GBU-12", Simulation: "shotShell",
				IndirectHit: 1100, Explosive: 1,
			},
			wantCat: CategoryBomb,
		},
		{
			name: "explosive autocannon bullet",
			entry: Entry{
				Ammo: "B_30mm_HE", DisplayName: "30mm HE", Simulation: "shotBullet",
				IndirectHit: 12, IndirectHitRange: 3, Explosive: 0.2,
			},
			wantCat: CategoryExplosiveAmmo,
		},
		{
			name: "shell with high indirectHit no keyword",
			entry: Entry{
				Ammo: "Custom_Heavy_Ord", Simulation: "shotShell",
				IndirectHit: 80, Explosive: 0.8,
			},
			wantCat: CategoryShell,
		},
		{
			name: "small shell falls into explosive_ammo",
			entry: Entry{
				Ammo: "Custom_Small_Shell", Simulation: "shotShell",
				IndirectHit: 10, Explosive: 0.5,
			},
			wantCat: CategoryExplosiveAmmo,
		},
		{
			name: "smoke grenade is non-explosive",
			entry: Entry{
				Ammo: "SmokeShell", DisplayName: "Smoke Grenade", Simulation: "shotSmokeX",
			},
			wantCat:  CategoryNonExplosive,
			wantZero: true,
		},
		{
			name: "stun grenade with low explosive is non-explosive",
			entry: Entry{
				Ammo: "ACE_G_M84", DisplayName: "M84 Stun Grenade", Simulation: "shotGrenade",
				IndirectHit: 1, Explosive: 0.05,
			},
			wantCat:  CategoryNonExplosive,
			wantZero: true,
		},
		{
			name: "empty sim zero damage is non-explosive",
			entry: Entry{
				Ammo: "Synthetic_Dummy", DisplayName: "Dummy Round", Tags: []string{"blank"},
			},
			wantCat:  CategoryNonExplosive,
			wantZero: true,
		},
		{
			name: "empty sim zero damage without tags is non-explosive",
			entry: Entry{
				Ammo: "Synthetic_Zero",
			},
			wantCat:  CategoryNonExplosive,
			wantZero: true,
		},
		{
			name: "keyword fallbacks without simulation - explosive",
			entry: Entry{Ammo: "custom_satchel", IndirectHit: 2500, Explosive: 1},
			wantCat: CategoryExplosive,
		},
		{
			name: "keyword fallbacks without simulation - mine",
			entry: Entry{Ammo: "custom_claymore", IndirectHit: 30, Explosive: 1},
			wantCat: CategoryMine,
		},
		{
			name: "keyword fallbacks without simulation - grenade",
			entry: Entry{Ammo: "custom_rgd5", IndirectHit: 8, Explosive: 1},
			wantCat: CategoryGrenade,
		},
		{
			name: "keyword fallbacks without simulation - rocket",
			entry: Entry{Ammo: "custom_rpg_he", IndirectHit: 20, Explosive: 1, Tags: []string{"he"}},
			wantCat: CategoryRocket,
		},
		{
			name: "keyword fallbacks without simulation - rocket thermobaric",
			entry: Entry{Ammo: "custom_rpg_tbg", IndirectHit: 60, Explosive: 1, Tags: []string{"thermobaric"}},
			wantCat: CategoryRocket,
		},
		{
			name: "keyword fallbacks without simulation - heavy rocket",
			entry: Entry{Ammo: "custom_hydra_he", IndirectHit: 150, Explosive: 1, Tags: []string{"he"}},
			wantCat: CategoryRocket,
		},
		{
			name: "keyword fallbacks without simulation - missile",
			entry: Entry{Ammo: "custom_javelin", IndirectHit: 50, Explosive: 1},
			wantCat: CategoryMissile,
		},
		{
			name: "keyword fallbacks without simulation - mortar",
			entry: Entry{Ammo: "custom_82mm", IndirectHit: 100, Explosive: 1},
			wantCat: CategoryMortar,
		},
		{
			name: "keyword fallbacks without simulation - shell",
			entry: Entry{Ammo: "custom_155mm", IndirectHit: 200, Explosive: 1},
			wantCat: CategoryShell,
		},
		{
			name: "keyword fallbacks without simulation - shell low power",
			entry: Entry{Ammo: "custom_shell_light", IndirectHit: 10, Explosive: 1},
			wantCat: CategoryShell,
		},
		{
			name: "keyword fallbacks without simulation - generic explosive ammo",
			entry: Entry{Ammo: "custom_cannon_he", IndirectHit: 30, Explosive: 1},
			wantCat: CategoryExplosiveAmmo,
		},
		{
			name: "explosive ammo small power",
			entry: Entry{Ammo: "custom_20mm_he", IndirectHit: 5, Explosive: 0.5},
			wantCat: CategoryExplosiveAmmo,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := tc.entry
			ComputeRadii(&e)
			assert.Equal(t, tc.wantCat, e.Category)
			if tc.wantZero {
				assert.Zero(t, e.CoreRadius)
				assert.Zero(t, e.BlastRadius)
			} else {
				assert.Greater(t, e.CoreRadius, 0.0)
				assert.GreaterOrEqual(t, e.BlastRadius, e.CoreRadius)
			}
		})
	}

	// Edge cases for DeriveBlastRadii and ComputeRadii(nil).
	ComputeRadii(nil)
	b, f := DeriveBlastRadii(0, 10, 1, CategoryGrenade, nil, nil)
	assert.Zero(t, b)
	assert.Zero(t, f)
	b, f = DeriveBlastRadii(math.NaN(), 10, 1, CategoryGrenade, nil, nil)
	assert.Zero(t, b)
	assert.Zero(t, f)
	assert.Zero(t, roundTenths(math.Inf(1)))
	assert.Zero(t, estimateCoreRadius(Entry{Category: CategoryUnknown}))
	assert.Greater(t, estimateCoreRadius(Entry{Category: CategoryUnknown, IndirectHit: 12}), 0.0)
}

func TestParseAndMergeFormats(t *testing.T) {
	// 1. ClassDumper dump with single-line and multi-part records + non-munition records skipped.
	dumpText := strings.Join([]string{
		`12:00:00 A3DUMP|{"record_type":"meta","game_version":"222.154089","world":"VR","language":"English","loaded_mods":["Arma 3","ModA"]}`,
		`12:00:01 A3DUMP|{"record_type":"entry","source_config":"CfgVehicles","classname":"B_Soldier_F","display_name":"Rifleman"}`,
		`12:00:01 A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"G_40mm_HE","display_name":"","mod_dir":"@base/","mod_name":"Arma 3","addons":["A3_Weapons_F"],"ammo_sim":"shotShell","ammo_hit":80,"ammo_indirect_hit":8,"ammo_indirect_range":6,"ammo_explosive":1,"default_magazine":"1Rnd_HE_Grenade_shell","ace_frag":{"enabled":1,"metal":200,"charge":32}}`,
		`12:00:01 A3DUMP_PART|7|0|2|{"record_type":"entry","source_config":"CfgMagazines","classname":"1Rnd_HE_Grenade_shell",`,
		`12:00:01 A3DUMP_PART|7|1|2|"display_name":"40 mm HE Grenade Round","picture":"\\A3\\ui\\gear_ugl_slug_ca.paa","ammo":"G_40mm_HE","ammo_sim":"shotShell","ammo_hit":80,"ammo_indirect_hit":8,"ammo_explosive":1,"addons":["A3_Weapons_F"]}`,
		`12:00:01 A3DUMP|{"record_type":"entry","source_config":"CfgMagazines","classname":"30Rnd_556x45_Stanag","display_name":"5.56mm Mag","ammo":"B_556x45_Ball","ammo_sim":"shotBullet","ammo_hit":8}`,
		`12:00:01 A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"SmokeShell","ammo_sim":"shotSmokeX","ammo_color":"white"}`,
		`12:00:01 A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"F_40mm_Green","ammo_sim":"shotIlluminating","ammo_color":"green"}`,
		`12:00:01 A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"B_IR_Strobe","ammo_sim":"shotNVGMarker","ammo_color":"ir"}`,
		`12:00:01 A3DUMP_PART|bad|0|1|{}`,
		`12:00:01 A3DUMP|not-json`,
		`12:00:02 A3DUMP|{"record_type":"done","elapsed_seconds":1.2}`,
	}, "\n")

	resDump, err := ParseReader("modpack-a.rpt", strings.NewReader(dumpText))
	require.NoError(t, err)
	assert.Equal(t, "classdumper-dump", resDump.Source.Format)
	assert.Equal(t, "222.154089", resDump.Source.GameVersion)
	assert.Equal(t, 2, resDump.Source.LoadedMods)

	// 2. Compatibility section JSON (arsenal.magazines_and_ordnance + mission_assets.ammo).
	compatJSON := `{
		"metadata": {"source_dumps": [{"game_version": "222.154089", "language": "English", "loaded_mods_count": 5}]},
		"mission_assets": {
			"ammo": [
				{"classname": "DemoCharge_Remote_Ammo", "display_name": "M112 Block", "ammo_sim": "shotMine", "ammo_indirect_hit": 1000, "ammo_indirect_range": 5, "ammo_explosive": 1, "mine_trigger": "RemoteTrigger", "default_magazine": "DemoCharge_Remote_Mag"}
			]
		},
		"arsenal": {
			"magazines_and_ordnance": {
				"grenades": [
					{"classname": "HandGrenade", "display_name": "M67 Fragmentation Grenade", "display_names": {"en": "M67 Fragmentation Grenade", "cs": "Granat M67"}, "ammo": "GrenadeHand", "ammo_sim": "shotGrenade", "ammo_hit": 8, "ammo_indirect_hit": 8, "ammo_explosive": 1, "ammo_tags": ["he"]}
				],
				"mines_and_explosives": [
					{"classname": "DemoCharge_Remote_Mag", "display_name": "M112 Demolition Block", "ammo": "DemoCharge_Remote_Ammo", "ammo_sim": "shotMine", "ammo_indirect_hit": 1000, "ammo_explosive": 1}
				],
				"magazines": [
					{"classname": "RPG32_HE_F", "display_name": "RPG-42 HE", "ammo": "R_PG32V_HE_F", "ammo_sim": "shotRocket", "submunition": "Sub_HE", "ammo_indirect_hit": 40, "ammo_explosive": 1},
					{"classname": "3Rnd_HE_Grenade_shell", "display_name": "40 mm 3Rnd HE", "ammo": "G_40mm_HE", "ammo_sim": "shotShell", "ammo_indirect_hit": 8, "ammo_explosive": 1},
					{"classname": "ATMine_Mag", "display_name": "AT Mine", "ammo": "ATMine_Range_Ammo", "ammo_sim": "shotMine", "ammo_indirect_hit": 200, "ammo_explosive": 1},
					{"classname": "HEDP_Mag", "display_name": "M433 HEDP", "ammo": "G_40mm_HEDP", "ammo_sim": "shotShell", "ammo_indirect_hit": 5, "ammo_explosive": 0.6},
					{"classname": "Tandem_Mag", "display_name": "PG-7VR Tandem", "ammo": "R_PG7VR", "ammo_sim": "shotRocket", "ammo_indirect_hit": 15, "ammo_explosive": 0.5},
					{"classname": "HEAT_Mag", "display_name": "RPG HEAT", "ammo": "R_HEAT", "ammo_sim": "shotRocket", "ammo_indirect_hit": 10, "ammo_explosive": 0.4},
					{"classname": "TBG_Mag", "display_name": "TBG-7V Thermobaric", "ammo": "R_TBG7V", "ammo_sim": "shotRocket", "ammo_indirect_hit": 60, "ammo_explosive": 1}
				]
			}
		}
	}`
	resCompat, err := ParseReader("compat.json", strings.NewReader(compatJSON))
	require.NoError(t, err)
	assert.Equal(t, "arma-catalog-section", resCompat.Source.Format)

	// 3. Slim JSON array and gzipped catalog.
	slimEntries := []Entry{
		{Ammo: "G_40mm_HE", DisplayName: "G_40mm_HE", Aliases: []string{"40mm HE Round (L123)"}, Icons: []string{"magIcons/gear_ugl_slug_ca.paa"}},
		{Ammo: "   "},
	}
	slimBytes, err := json.Marshal(slimEntries)
	require.NoError(t, err)
	var gzBuf bytes.Buffer
	gzw := gzip.NewWriter(&gzBuf)
	_, err = gzw.Write(slimBytes)
	require.NoError(t, err)
	require.NoError(t, gzw.Close())

	resSlim, err := ParseReader("extra.json.gz", bytes.NewReader(gzBuf.Bytes()))
	require.NoError(t, err)
	assert.Equal(t, "ocap-munitions-json", resSlim.Source.Format)

	// Merge and deduplicate across all three sources.
	cat := Merge([]*ParseResult{nil, resDump, resCompat, resSlim})
	assert.Equal(t, 3, cat.SourceCount)
	assert.Equal(t, len(cat.Munitions), cat.MunitionCount)

	// Verify G_40mm_HE merged CfgAmmo + CfgMagazines + slim aliases without duplicates.
	e, ok := cat.Resolve("g_40mm_he", "", "")
	require.True(t, ok)
	assert.Equal(t, "40 mm HE Grenade Round", e.DisplayName)
	assert.Equal(t, 6.0, e.IndirectHitRange)
	assert.Equal(t, CategoryUGL, e.Category)
	assert.Contains(t, e.Magazines, "1Rnd_HE_Grenade_shell")
	assert.Contains(t, e.Magazines, "3Rnd_HE_Grenade_shell")
	assert.Contains(t, e.Icons, "gear_ugl_slug_ca")
	require.NotNil(t, e.ACEFrag)
	assert.Equal(t, 1, e.ACEFrag.Enabled)

	// Resolve by magazine, weapon-magazine marker label, alias, and icon.
	byMag, ok := cat.Resolve("1Rnd_HE_Grenade_shell", "", "")
	require.True(t, ok)
	assert.Equal(t, "G_40mm_HE", byMag.Ammo)

	byMarker, ok := cat.Resolve("", "M203 grenade launcher - 40mm HE Round (L123)", "")
	require.True(t, ok)
	assert.Equal(t, "G_40mm_HE", byMarker.Ammo)

	byMarkerMag, ok := cat.Resolve("", "Launcher - 1Rnd_HE_Grenade_shell", "")
	require.True(t, ok)
	assert.Equal(t, "G_40mm_HE", byMarkerMag.Ammo)

	byTextAmmo, ok := cat.Resolve("", "DemoCharge_Remote_Ammo", "")
	require.True(t, ok)
	assert.Equal(t, CategoryExplosive, byTextAmmo.Category)

	byTextMag, ok := cat.Resolve("", "DemoCharge_Remote_Mag", "")
	require.True(t, ok)
	assert.Equal(t, "DemoCharge_Remote_Ammo", byTextMag.Ammo)

	byName, ok := cat.Resolve("", "M112 Demolition Block", "")
	require.True(t, ok)
	assert.Equal(t, "DemoCharge_Remote_Ammo", byName.Ammo)

	byIcon, ok := cat.Resolve("", "", "magIcons/gear_UGL_slug_CA.paa")
	require.True(t, ok)
	assert.Equal(t, "G_40mm_HE", byIcon.Ammo)

	// Misses & empty catalog.
	_, ok = cat.Resolve("nonexistent", "nonexistent", "magIcons/missing.paa")
	assert.False(t, ok)
	var nilCat *Catalog
	nilCat.BuildIndex()
	_, ok = nilCat.Resolve("G_40mm_HE", "", "")
	assert.False(t, ok)
	_, ok = EmptyCatalog().Resolve("G_40mm_HE", "", "")
	assert.False(t, ok)

	// Unindexed catalog auto-builds index on Resolve.
	unindexed := &Catalog{Munitions: []Entry{{Ammo: "TestAmmo", DisplayName: "Test"}}}
	found, ok := unindexed.Resolve("testammo", "", "")
	require.True(t, ok)
	assert.Equal(t, "TestAmmo", found.Ammo)
}

func TestParseReaderEdgeAndErrorCases(t *testing.T) {
	// Empty input.
	res, err := ParseReader("empty.json", strings.NewReader("   \n"))
	require.NoError(t, err)
	assert.Equal(t, "empty", res.Source.Format)

	// Plain JSONL (without A3DUMP| prefix).
	jsonl := "{\"record_type\":\"meta\",\"language\":\"English\"}\n{\"record_type\":\"entry\",\"source_config\":\"CfgAmmo\",\"classname\":\"GrenadeHand\",\"ammo_sim\":\"shotGrenade\",\"ammo_indirect_hit\":8,\"ammo_indirect_range\":6,\"ammo_explosive\":1}\n"
	res, err = ParseReader("plain.jsonl", strings.NewReader(jsonl))
	require.NoError(t, err)
	assert.Len(t, res.Records, 1)

	// Single record_type JSON object.
	single := `{"record_type":"entry","source_config":"CfgAmmo","classname":"GrenadeHand","ammo_sim":"shotGrenade","ammo_indirect_hit":8,"ammo_indirect_range":6}`
	res, err = ParseReader("single.json", strings.NewReader(single))
	require.NoError(t, err)
	assert.Len(t, res.Records, 1)

	// Native catalog object with empty ammo skipped.
	native := `{"schemaVersion":1,"sources":[{"file":"a.rpt","format":"classdumper-dump","gameVersion":"222","language":"English","loadedMods":3,"entries":1}],"munitions":[{"ammo":"GrenadeHand","indirectHitRange":6},{"ammo":""}]}`
	res, err = ParseReader("native.json", strings.NewReader(native))
	require.NoError(t, err)
	assert.Len(t, res.Records, 1)
	assert.Equal(t, "222", res.Source.GameVersion)

	// Error paths.
	_, err = ParseReader("bad.txt", strings.NewReader("not a catalog at all"))
	assert.Error(t, err)

	_, err = ParseReader("bad-array.json", strings.NewReader("[{invalid"))
	assert.Error(t, err)

	_, err = ParseReader("bad-munitions.json", strings.NewReader(`{"munitions": "nope"}`))
	assert.Error(t, err)

	_, err = ParseReader("bad-ammo.json", strings.NewReader(`{"mission_assets":{"ammo":"nope"}}`))
	assert.Error(t, err)

	_, err = ParseReader("bad-ord.json", strings.NewReader(`{"arsenal":{"magazines_and_ordnance":"nope"}}`))
	assert.Error(t, err)

	_, err = ParseReader("unrelated.json", strings.NewReader(`{"hello":"world"}`))
	assert.Error(t, err)

	_, err = ParseReader("bad.gz", bytes.NewReader([]byte{0x1f, 0x8b, 0x00, 0x00}))
	assert.Error(t, err)

	_, err = ParseFile(filepath.Join(t.TempDir(), "missing.json"))
	assert.Error(t, err)
}

func TestLoadAndSyncDir(t *testing.T) {
	// Empty path or nonexistent directory returns empty catalog without error.
	cat, err := LoadAndSyncDir("")
	require.NoError(t, err)
	assert.Equal(t, 0, cat.MunitionCount)

	missing := filepath.Join(t.TempDir(), "does-not-exist")
	cat, err = LoadAndSyncDir(missing)
	require.NoError(t, err)
	assert.Equal(t, 0, cat.MunitionCount)

	files, err := DiscoverInputFiles("")
	require.NoError(t, err)
	assert.Empty(t, files)

	files, err = DiscoverInputFiles(missing)
	require.NoError(t, err)
	assert.Empty(t, files)

	// Empty directory returns empty catalog.
	dir := t.TempDir()
	cat, err = LoadAndSyncDir(dir)
	require.NoError(t, err)
	assert.Equal(t, 0, cat.MunitionCount)

	// Drop multiple modpack files + ignored files (subdir, README, hidden, bad file).
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "subdir"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "README.md"), []byte("docs"), 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(dir, ".hidden.json"), []byte("{}"), 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "broken.txt"), []byte("garbage"), 0o644))

	packA := `A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"GrenadeHand","display_name":"GrenadeHand","ammo_sim":"shotGrenade","ammo_indirect_hit":8,"ammo_indirect_range":6,"ammo_explosive":1}`
	packB := `{"schemaVersion":1,"munitions":[{"ammo":"GrenadeHand","displayName":"M67 Fragmentation Grenade","magazines":["HandGrenade"]},{"ammo":"R_PG32V_F","displayName":"RPG-42 Rocket","simulation":"shotRocket","indirectHit":20,"indirectHitRange":4,"explosive":0.5}]}`
	require.NoError(t, os.WriteFile(filepath.Join(dir, "01-vanilla.rpt"), []byte(packA), 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "02-modpack.json"), []byte(packB), 0o644))

	cat, err = LoadAndSyncDir(dir)
	require.NoError(t, err)
	assert.Equal(t, 2, cat.SourceCount)
	assert.Equal(t, 2, cat.MunitionCount)

	mergedPath := filepath.Join(dir, MergedCatalogFilename)
	require.FileExists(t, mergedPath)
	firstGen := cat.GeneratedAt

	// Re-sync with identical inputs preserves GeneratedAt and stays idempotent.
	cat2, err := LoadAndSyncDir(dir)
	require.NoError(t, err)
	assert.Equal(t, 2, cat2.MunitionCount)
	assert.Equal(t, firstGen, cat2.GeneratedAt)

	// Removing raw sources leaves catalog.merged.json, which is loaded directly.
	require.NoError(t, os.Remove(filepath.Join(dir, "01-vanilla.rpt")))
	require.NoError(t, os.Remove(filepath.Join(dir, "02-modpack.json")))
	require.NoError(t, os.Remove(filepath.Join(dir, "broken.txt")))

	cat3, err := LoadAndSyncDir(dir)
	require.NoError(t, err)
	assert.Equal(t, 2, cat3.MunitionCount)

	// Corrupt pre-merged file with no source files returns an error.
	require.NoError(t, os.WriteFile(mergedPath, []byte("not json"), 0o644))
	_, err = LoadAndSyncDir(dir)
	assert.Error(t, err)
}

func TestHelperFunctions(t *testing.T) {
	assert.Equal(t, "", normalizeModDir(""))
	assert.Equal(t, "@mod_a", normalizeModDir(`C:\mods\@mod_a\`))
	assert.Equal(t, "gear_m67_ca", normalizeIconName(`magIcons/gear_M67_CA.paa`))
	assert.Equal(t, "gear_m67_ca", normalizeIconName(`gear_m67_ca.png`))
	assert.Equal(t, "", normalizeIconName(""))
	assert.Equal(t, "", normalizeIconName("/"))
	assert.Nil(t, cleanStringSlice([]string{"", "  "}))
	assert.Nil(t, filterOutAlias([]string{"Same", "same"}, "same"))
	assert.Equal(t, []string{"Alt"}, filterOutAlias([]string{"Same", "Alt", "alt"}, "Same"))

	assert.Equal(t, 0.0, EstimateAirFriction(300, 1, "shotRocket"))
	assert.Equal(t, -0.001, EstimateAirFriction(20, 1, "shotGrenade"))
	assert.Equal(t, -0.001, EstimateAirFriction(0, 1, "shotBullet"))
	assert.Equal(t, -0.0016, EstimateAirFriction(340, 1, "shotBullet"))
	assert.Equal(t, -0.00075, EstimateAirFriction(950, 1.8, "shotBullet"))
	assert.Equal(t, -0.0011, EstimateAirFriction(820, 1, "shotBullet"))
}

func TestBallisticsExtractionLinkingAndOptionalToggles(t *testing.T) {
	dump := strings.Join([]string{
		`A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"B_556x45_Ball","display_name":"B_556x45_Ball","ammo_sim":"shotBullet","typical_speed":920,"air_friction":-0.0012,"ammo_caliber":0.9,"default_magazine":"30Rnd_556x45_Stanag"}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgMagazines","classname":"30Rnd_556x45_Stanag","display_name":"5.56mm 30Rnd Mag","ammo":"B_556x45_Ball","ammo_sim":"shotBullet","init_speed":880,"ammo_caliber":0.9}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgWeapons","classname":"arifle_MX_F","display_name":"MX 6.5mm","magazines":["30Rnd_556x45_Stanag"]}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"G_40mm_HE","display_name":"40mm HE","ammo_sim":"shotShell","ammo_indirect_hit":8,"ammo_indirect_range":6,"ammo_explosive":1,"typical_speed":80}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"SmokeShell","ammo_sim":"shotSmokeX","typical_speed":20}`,
	}, "\n")

	weaponsCompat := `{"arsenal":{"weapons":{"assault_rifles":[{"classname":"arifle_SPAR_01","display_name":"SPAR-16","magazines":["30Rnd_556x45_Stanag"]}]}}}`

	res1, err := ParseReader("dump.rpt", strings.NewReader(dump))
	require.NoError(t, err)
	res2, err := ParseReader("weapons.json", strings.NewReader(weaponsCompat))
	require.NoError(t, err)

	// Both explosives and ballistics enabled.
	both := MergeWithOptions([]*ParseResult{res1, res2}, DefaultOptions())
	assert.True(t, both.Features.Explosives)
	assert.True(t, both.Features.Ballistics)
	assert.Equal(t, 2, both.MunitionCount) // G_40mm_HE + SmokeShell
	assert.Equal(t, 2, both.BallisticCount) // B_556x45_Ball + G_40mm_HE (SmokeShell excluded)

	// Magazine initSpeed (880) beats CfgAmmo typicalSpeed (920), airFriction preserved from CfgAmmo.
	b, ok := both.ResolveBallistic("arifle_SPAR_01", "", "", "")
	require.True(t, ok)
	assert.Equal(t, "B_556x45_Ball", b.Ammo)
	assert.Equal(t, 880.0, b.InitSpeed)
	assert.Equal(t, -0.0012, b.AirFriction)
	assert.Contains(t, b.Weapons, "arifle_MX_F")
	assert.Contains(t, b.Weapons, "arifle_SPAR_01")

	byMag, ok := both.ResolveBallistic("", "30Rnd_556x45_Stanag", "", "")
	require.True(t, ok)
	assert.Equal(t, "B_556x45_Ball", byMag.Ammo)

	byAlias, ok := both.ResolveBallistic("", "", "", "SPAR-16")
	require.True(t, ok)
	assert.Equal(t, "B_556x45_Ball", byAlias.Ammo)

	byAmmo, ok := both.ResolveBallistic("", "", "G_40mm_HE", "")
	require.True(t, ok)
	assert.Equal(t, 80.0, byAmmo.InitSpeed)
	assert.True(t, byAmmo.Subsonic)

	_, ok = both.ResolveBallistic("nope", "nope", "nope", "nope")
	assert.False(t, ok)

	// Explosives-only mode omits ballistics.
	expOnly := MergeWithOptions([]*ParseResult{res1, res2}, Options{IncludeExplosives: true, IncludeBallistics: false})
	assert.True(t, expOnly.Features.Explosives)
	assert.False(t, expOnly.Features.Ballistics)
	assert.Equal(t, 2, expOnly.MunitionCount)
	assert.Equal(t, 0, expOnly.BallisticCount)

	// Ballistics-only mode omits explosives.
	balOnly := MergeWithOptions([]*ParseResult{res1, res2}, Options{IncludeExplosives: false, IncludeBallistics: true})
	assert.False(t, balOnly.Features.Explosives)
	assert.True(t, balOnly.Features.Ballistics)
	assert.Equal(t, 0, balOnly.MunitionCount)
	assert.Equal(t, 2, balOnly.BallisticCount)

	// Both disabled skips directory scan cleanly.
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, "dump.rpt"), []byte(dump), 0o644))
	disabled, err := LoadAndSyncDirWithOptions(dir, Options{IncludeExplosives: false, IncludeBallistics: false})
	require.NoError(t, err)
	assert.False(t, disabled.Features.Explosives)
	assert.False(t, disabled.Features.Ballistics)
	assert.Equal(t, 0, disabled.MunitionCount)
	assert.Equal(t, 0, disabled.BallisticCount)

	// Native round-trip with ballistics JSON.
	rawJSON, err := json.Marshal(both)
	require.NoError(t, err)
	reParsed, err := ParseReader("merged.json", bytes.NewReader(rawJSON))
	require.NoError(t, err)
	assert.Len(t, reParsed.BallisticRecords, 2)

	// Unindexed catalog auto-builds ballistic index.
	unindexed := &Catalog{Ballistics: []BallisticEntry{{Ammo: "B_Test", InitSpeed: 750}}}
	got, ok := unindexed.ResolveBallistic("", "", "b_test", "")
	require.True(t, ok)
	assert.Equal(t, 750.0, got.InitSpeed)

	// Nil/empty ResolveBallistic.
	var nilCat *Catalog
	_, ok = nilCat.ResolveBallistic("a", "b", "c", "d")
	assert.False(t, ok)

	// Bad weapons JSON error branch.
	_, err = ParseReader("bad-weapons.json", strings.NewReader(`{"arsenal":{"weapons":"nope"}}`))
	assert.Error(t, err)
}

func TestPerMagazineAndWeaponSpeedsAndReadOnlyDir(t *testing.T) {
	// Two magazines sharing B_556x45_Ball at 900 m/s and 300 m/s (subsonic),
	// plus two weapons: one with fixed initSpeed override (950) and one with
	// negative multiplier (-1.1 => 1.1x magazine speed).
	dump := strings.Join([]string{
		`A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"B_556x45_Ball","display_name":"B_556x45_Ball","ammo_sim":"shotBullet","typical_speed":820,"air_friction":-0.0012}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"B_556x45_Tracer","display_name":"B_556x45_Tracer","ammo_sim":"shotBullet","typical_speed":820,"air_friction":-0.0012}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgMagazines","classname":"30Rnd_556_Std","display_name":"5.56mm Standard","ammo":"B_556x45_Ball","ammo_sim":"shotBullet","init_speed":900}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgMagazines","classname":"30Rnd_556_Sub","display_name":"5.56mm Subsonic","ammo":"B_556x45_Ball","ammo_sim":"shotBullet","init_speed":300}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgMagazines","classname":"30Rnd_556_Tracer","display_name":"5.56mm Tracer","ammo":"B_556x45_Tracer","ammo_sim":"shotBullet","init_speed":920}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgWeapons","classname":"arifle_Override_F","display_name":"Long Barrel","init_speed":950,"magazines":["30Rnd_556_Std"]}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgWeapons","classname":"arifle_Mult_F","display_name":"Carbine","init_speed":-1.1,"magazines":["30Rnd_556_Sub","30Rnd_556_Std","30Rnd_556_Tracer"]}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgWeapons","classname":"","magazines":["30Rnd_556_Std"]}`,
	}, "\n") + "\n"

	res, err := ParseReader("speeds.rpt", strings.NewReader(dump))
	require.NoError(t, err)
	cat := Merge([]*ParseResult{res})

	b, ok := cat.ResolveBallistic("", "30Rnd_556_Sub", "", "")
	require.True(t, ok)
	assert.Equal(t, 900.0, b.EffectiveSpeed("", "30Rnd_556_Std"))
	assert.Equal(t, 300.0, b.EffectiveSpeed("", "30Rnd_556_Sub"))
	assert.Equal(t, 950.0, b.EffectiveSpeed("arifle_Override_F", "30Rnd_556_Sub"))
	assert.Equal(t, 330.0, b.EffectiveSpeed("arifle_Mult_F", "30Rnd_556_Sub"))
	assert.Equal(t, 990.0, b.EffectiveSpeed("arifle_Mult_F", "30Rnd_556_Std"))

	// Weapon initSpeed override must apply to every compatible ammo class (not just the first).
	bTracer, ok := cat.ResolveBallistic("", "30Rnd_556_Tracer", "", "")
	require.True(t, ok)
	assert.Equal(t, 1012.0, bTracer.EffectiveSpeed("arifle_Mult_F", "30Rnd_556_Tracer"))

	// Round-trip preserves magazineSpeeds and weaponSpeeds through JSON + merge.
	raw, err := json.Marshal(cat)
	require.NoError(t, err)
	reParsed, err := ParseReader("roundtrip.json", bytes.NewReader(raw))
	require.NoError(t, err)
	reMerged := Merge([]*ParseResult{reParsed, reParsed})
	b2, ok := reMerged.ResolveBallistic("arifle_Mult_F", "30Rnd_556_Sub", "", "")
	require.True(t, ok)
	assert.Equal(t, 330.0, b2.EffectiveSpeed("arifle_Mult_F", "30Rnd_556_Sub"))

	// LoadDir is strictly read-only and never creates catalog.merged.json.
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, "speeds.rpt"), []byte(dump), 0o644))
	roCat, err := LoadDir(dir)
	require.NoError(t, err)
	assert.Equal(t, 2, roCat.BallisticCount)
	assert.NoFileExists(t, filepath.Join(dir, MergedCatalogFilename))

	// LoadAndSyncDirWithOptions returns the merged catalog alongside ErrCacheWrite
	// when catalog.merged.json cannot be written.
	require.NoError(t, os.MkdirAll(filepath.Join(dir, MergedCatalogFilename), 0o755))
	synced, err := LoadAndSyncDir(dir)
	require.ErrorIs(t, err, ErrCacheWrite)
	require.NotNil(t, synced)
	assert.Equal(t, 2, synced.BallisticCount)
}

func TestDefaultInitSpeedOrderIndependenceAndDisplayNameOverrides(t *testing.T) {
	ammoLine := `A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"B_556x45_Ball","display_name":"B_556x45_Ball","ammo_sim":"shotBullet","typical_speed":820,"default_magazine":"30Rnd_556_Std"}`
	ammoNoDefault := `A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"B_556x45_Ball","display_name":"B_556x45_Ball","ammo_sim":"shotBullet","typical_speed":820}`
	stdMag := `A3DUMP|{"record_type":"entry","source_config":"CfgMagazines","classname":"30Rnd_556_Std","display_name":"5.56 mm 30Rnd Mag","ammo":"B_556x45_Ball","ammo_sim":"shotBullet","init_speed":920}`
	subMag := `A3DUMP|{"record_type":"entry","source_config":"CfgMagazines","classname":"30Rnd_556_Sub","display_name":"5.56 mm 30Rnd Sub","ammo":"B_556x45_Ball","ammo_sim":"shotBullet","init_speed":310}`
	weap := `A3DUMP|{"record_type":"entry","source_config":"CfgWeapons","classname":"arifle_MXC_F","display_name":"MXC 6.5 mm","init_speed":-0.8,"magazines":["30Rnd_556_Std","30Rnd_556_Sub"]}`

	for name, lines := range map[string][]string{
		"default_mag_std_then_sub": {ammoLine, stdMag, subMag, weap},
		"default_mag_sub_then_std": {ammoLine, subMag, stdMag, weap},
		"no_default_std_then_sub":  {ammoNoDefault, stdMag, subMag, weap},
		"no_default_sub_then_std":  {ammoNoDefault, subMag, stdMag, weap},
	} {
		t.Run(name, func(t *testing.T) {
			res, err := ParseReader(name+".rpt", strings.NewReader(strings.Join(lines, "\n")+"\n"))
			require.NoError(t, err)
			cat := Merge([]*ParseResult{res})

			// Default InitSpeed must always be 920 regardless of magazine line order.
			b, ok := cat.ResolveBallistic("arifle_MXC_F", "", "", "")
			require.True(t, ok)
			assert.Equal(t, 920.0, b.InitSpeed)

			// Classname lookups.
			assert.Equal(t, 736.0, b.EffectiveSpeed("arifle_MXC_F", "30Rnd_556_Std"))
			assert.Equal(t, 248.0, b.EffectiveSpeed("arifle_MXC_F", "30Rnd_556_Sub"))

			// Native v2 display-name lookups must produce the exact same speeds.
			bStd, ok := cat.ResolveBallistic("MXC 6.5 mm", "5.56 mm 30Rnd Mag", "", "")
			require.True(t, ok)
			assert.Equal(t, 736.0, bStd.EffectiveSpeed("MXC 6.5 mm", "5.56 mm 30Rnd Mag"))

			bSub, ok := cat.ResolveBallistic("MXC 6.5 mm", "5.56 mm 30Rnd Sub", "", "")
			require.True(t, ok)
			assert.Equal(t, 248.0, bSub.EffectiveSpeed("MXC 6.5 mm", "5.56 mm 30Rnd Sub"))

			// Re-merging the serialized merged catalog preserves default InitSpeed (920)
			// even though MagazineSpeeds only retains the deviating 310 m/s subsonic entry.
			rawJSON, err := json.Marshal(cat)
			require.NoError(t, err)
			reloaded, err := ParseReader("shared.json", bytes.NewReader(rawJSON))
			require.NoError(t, err)
			cat2 := Merge([]*ParseResult{reloaded})
			b2, ok := cat2.ResolveBallistic("MXC 6.5 mm", "5.56 mm 30Rnd Mag", "", "")
			require.True(t, ok)
			assert.Equal(t, 920.0, b2.InitSpeed)
			assert.Equal(t, 736.0, b2.EffectiveSpeed("MXC 6.5 mm", "5.56 mm 30Rnd Mag"))
			assert.Equal(t, 248.0, b2.EffectiveSpeed("MXC 6.5 mm", "5.56 mm 30Rnd Sub"))
		})
	}

	// Without a CfgAmmo row at all, first magazine seen wins (later magazines do not overwrite).
	magsOnly := strings.Join([]string{stdMag, subMag, weap}, "\n") + "\n"
	res, err := ParseReader("mags_only.rpt", strings.NewReader(magsOnly))
	require.NoError(t, err)
	cat := Merge([]*ParseResult{res})
	b, ok := cat.ResolveBallistic("MXC 6.5 mm", "", "", "")
	require.True(t, ok)
	assert.Equal(t, 920.0, b.InitSpeed)
}

func TestMergeSlimCatalogsPreservesMagazineSpeedsAndDefaultOrder(t *testing.T) {
	// Case 1: Two separately imported slim catalogs sharing an ammo class with
	// different magazine velocities must preserve every magazine speed on sync.
	carbineDump := strings.Join([]string{
		`A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"B_556x45_Ball","ammo_sim":"shotBullet","typical_speed":920,"air_friction":-0.001}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgMagazines","classname":"mag_carbine","display_name":"Carbine Mag","ammo":"B_556x45_Ball","ammo_sim":"shotBullet","init_speed":920}`,
	}, "\n") + "\n"
	pdwDump := strings.Join([]string{
		`A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"B_556x45_Ball","ammo_sim":"shotBullet","typical_speed":920,"air_friction":-0.001}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgMagazines","classname":"mag_pdw","display_name":"PDW Mag","ammo":"B_556x45_Ball","ammo_sim":"shotBullet","init_speed":500}`,
	}, "\n") + "\n"

	resCarbine, err := ParseReader("carbine.rpt", strings.NewReader(carbineDump))
	require.NoError(t, err)
	resPDW, err := ParseReader("pdw.rpt", strings.NewReader(pdwDump))
	require.NoError(t, err)

	catCarbine := Merge([]*ParseResult{resCarbine})
	catPDW := Merge([]*ParseResult{resPDW})

	// Both slim catalogs retain their magazine speeds explicitly (not pruned).
	assert.Equal(t, 920.0, catCarbine.Ballistics[0].MagazineSpeeds["mag_carbine"])
	assert.Equal(t, 500.0, catPDW.Ballistics[0].MagazineSpeeds["mag_pdw"])

	for _, order := range []struct {
		name  string
		files [2]struct {
			name string
			cat  *Catalog
		}
	}{
		{
			name: "carbine_then_pdw",
			files: [2]struct {
				name string
				cat  *Catalog
			}{{"a_carbine.json", catCarbine}, {"z_pdw.json", catPDW}},
		},
		{
			name: "pdw_then_carbine",
			files: [2]struct {
				name string
				cat  *Catalog
			}{{"a_pdw.json", catPDW}, {"z_carbine.json", catCarbine}},
		},
	} {
		t.Run(order.name, func(t *testing.T) {
			dir := t.TempDir()
			for _, f := range order.files {
				require.NoError(t, WriteCatalog(filepath.Join(dir, f.name), f.cat))
			}
			synced, err := LoadAndSyncDir(dir)
			require.NoError(t, err)
			b, ok := synced.ResolveBallistic("", "mag_carbine", "", "")
			require.True(t, ok)
			assert.Equal(t, 920.0, b.InitSpeed)
			assert.Equal(t, 920.0, b.EffectiveSpeed("", "mag_carbine"))
			assert.Equal(t, 500.0, b.EffectiveSpeed("", "mag_pdw"))
		})
	}

	// Case 1b: defaultMagazine persisted in slim catalogs keeps the ammo's
	// default speed independent of file order even when the default magazine
	// is slower than another magazine.
	subDefDump := strings.Join([]string{
		`A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"B_9x39_Ball","ammo_sim":"shotBullet","default_magazine":"mag_9x39_sub","typical_speed":290,"air_friction":-0.0016}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgMagazines","classname":"mag_9x39_sub","display_name":"9x39 Sub","ammo":"B_9x39_Ball","ammo_sim":"shotBullet","init_speed":290}`,
	}, "\n") + "\n"
	hotDump := strings.Join([]string{
		`A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"B_9x39_Ball","ammo_sim":"shotBullet","typical_speed":420,"air_friction":-0.0016}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgMagazines","classname":"mag_9x39_hot","display_name":"9x39 Hot","ammo":"B_9x39_Ball","ammo_sim":"shotBullet","init_speed":420}`,
	}, "\n") + "\n"
	resSub, err := ParseReader("sub.rpt", strings.NewReader(subDefDump))
	require.NoError(t, err)
	resHot, err := ParseReader("hot.rpt", strings.NewReader(hotDump))
	require.NoError(t, err)
	catSub := Merge([]*ParseResult{resSub})
	catHot := Merge([]*ParseResult{resHot})
	assert.Equal(t, "mag_9x39_sub", catSub.Ballistics[0].DefaultMagazine)

	for _, pair := range [][2]struct {
		name string
		cat  *Catalog
	}{
		{{"a_sub.json", catSub}, {"z_hot.json", catHot}},
		{{"a_hot.json", catHot}, {"z_sub.json", catSub}},
	} {
		dir := t.TempDir()
		require.NoError(t, WriteCatalog(filepath.Join(dir, pair[0].name), pair[0].cat))
		require.NoError(t, WriteCatalog(filepath.Join(dir, pair[1].name), pair[1].cat))
		synced, err := LoadAndSyncDir(dir)
		require.NoError(t, err)
		b, ok := synced.ResolveBallistic("", "", "B_9x39_Ball", "")
		require.True(t, ok)
		assert.Equal(t, 290.0, b.InitSpeed)
		assert.Equal(t, 290.0, b.EffectiveSpeed("", "mag_9x39_sub"))
		assert.Equal(t, 420.0, b.EffectiveSpeed("", "mag_9x39_hot"))
	}

	// Case 2: A shared base.json catalog (default 920, subsonic 310) merged with a
	// raw add-on dump adding one 500 m/s magazine must keep default 920 and all
	// per-magazine speeds regardless of whether the dump sorts before or after base.json.
	baseCat := &Catalog{
		SchemaVersion: SchemaVersion,
		Features:      Features{Explosives: true, Ballistics: true},
		Munitions:     []Entry{},
		Ballistics: []BallisticEntry{
			{
				Ammo:           "B_556x45_Ball",
				DisplayName:    "5.56 mm Standard",
				InitSpeed:      920,
				AirFriction:    -0.001,
				Magazines:      []string{"mag_std", "mag_sub"},
				MagazineSpeeds: map[string]float64{"mag_sub": 310}, // even legacy pruned base.json works
			},
		},
	}
	addonDump := `A3DUMP|{"record_type":"entry","source_config":"CfgMagazines","classname":"mag_pdw","display_name":"PDW Mag","ammo":"B_556x45_Ball","ammo_sim":"shotBullet","init_speed":500}` + "\n"

	for _, addonName := range []string{"addon.rpt", "z-addon.rpt"} {
		t.Run("base_plus_"+addonName, func(t *testing.T) {
			dir := t.TempDir()
			require.NoError(t, WriteCatalog(filepath.Join(dir, "base.json"), baseCat))
			require.NoError(t, os.WriteFile(filepath.Join(dir, addonName), []byte(addonDump), 0o644))

			synced, err := LoadAndSyncDir(dir)
			require.NoError(t, err)
			b, ok := synced.ResolveBallistic("", "", "B_556x45_Ball", "")
			require.True(t, ok)
			assert.Equal(t, 920.0, b.InitSpeed)
			assert.Equal(t, 920.0, b.EffectiveSpeed("", "mag_std"))
			assert.Equal(t, 310.0, b.EffectiveSpeed("", "mag_sub"))
			assert.Equal(t, 500.0, b.EffectiveSpeed("", "mag_pdw"))
		})
	}
}

func TestWeaponLinkSkipsSecondaryUGLGrenadesOnRifles(t *testing.T) {
	dump := strings.Join([]string{
		`A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"B_65x39_Caseless","ammo_sim":"shotBullet","default_magazine":"30Rnd_65x39_caseless_mag","typical_speed":800,"air_friction":-0.0009}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgMagazines","classname":"30Rnd_65x39_caseless_mag","display_name":"6.5 mm 30Rnd Mag","ammo":"B_65x39_Caseless","ammo_sim":"shotBullet","init_speed":800}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"G_40mm_HE","ammo_sim":"shotGrenade","default_magazine":"1Rnd_HE_Grenade_shell","typical_speed":80,"air_friction":-0.001}`,
		`A3DUMP|{"record_type":"entry","source_config":"CfgMagazines","classname":"1Rnd_HE_Grenade_shell","display_name":"40mm HE Grenade","ammo":"G_40mm_HE","ammo_sim":"shotGrenade","init_speed":80}`,
		// Rifle row that mistakenly includes a UGL 40mm round alongside its 6.5mm mag (e.g. legacy dump).
		`A3DUMP|{"record_type":"entry","source_config":"CfgWeapons","classname":"arifle_MX_GL_F","display_name":"MX 3GL 6.5 mm","magazines":["1Rnd_HE_Grenade_shell","30Rnd_65x39_caseless_mag"]}`,
		// Standalone grenade launcher lists only grenade rounds and must still link.
		`A3DUMP|{"record_type":"entry","source_config":"CfgWeapons","classname":"glaunch_M32_F","display_name":"M32 40mm","magazines":["1Rnd_HE_Grenade_shell"]}`,
	}, "\n") + "\n"

	res, err := ParseReader("ugl.rpt", strings.NewReader(dump))
	require.NoError(t, err)
	cat := Merge([]*ParseResult{res})

	// MX 3GL resolves to its 6.5mm bullet (800 m/s), NOT the 40mm UGL round (80 m/s).
	rifle, ok := cat.ResolveBallistic("arifle_MX_GL_F", "", "", "")
	require.True(t, ok)
	assert.Equal(t, "B_65x39_Caseless", rifle.Ammo)
	assert.Equal(t, 800.0, rifle.EffectiveSpeed("arifle_MX_GL_F", ""))

	// Grenade entry must NOT list the rifle in its weapons.
	gren, ok := cat.ResolveBallistic("", "", "G_40mm_HE", "")
	require.True(t, ok)
	assert.NotContains(t, gren.Weapons, "arifle_MX_GL_F")
	assert.Contains(t, gren.Weapons, "glaunch_M32_F")

	// Standalone launcher resolves to 80 m/s.
	launcher, ok := cat.ResolveBallistic("glaunch_M32_F", "", "", "")
	require.True(t, ok)
	assert.Equal(t, 80.0, launcher.EffectiveSpeed("glaunch_M32_F", ""))
}

func TestLoaderEdgeCasesCoverage(t *testing.T) {
	// JSONL with blank lines, invalid JSON object line, and valid entry line.
	jsonl := "\n  \n{\"record_type\":\"entry\",\"source_config\":\"CfgAmmo\",\"classname\":\"GrenadeHand\",\"ammo_sim\":\"shotGrenade\",\"ammo_indirect_range\":6}\n{invalid-json}\n"
	res, err := ParseReader("mixed.jsonl", strings.NewReader(jsonl))
	require.NoError(t, err)
	assert.Len(t, res.Records, 1)

	// Invalid JSONL fails cleanly.
	_, err = ParseReader("bad.jsonl", strings.NewReader("not-json-at-all\n"))
	assert.Error(t, err)

	// Compat JSON with malformed metadata still parses munitions cleanly.
	compat := `{"metadata":"not-an-object","mission_assets":{"ammo":[{"source_config":"CfgAmmo","classname":"G_Smoke","ammo_sim":"shotSmokeX","display_name":"Smoke"},{"source_config":"CfgAmmo","classname":"G_Gren","ammo_sim":"shotGrenade","display_name":"Frag"}]}}`
	res, err = ParseReader("compat.json", strings.NewReader(compat))
	require.NoError(t, err)
	assert.Len(t, res.Records, 2)

	// Entry merge upgrades raw classname displayName to human displayName and preserves aliases.
	r1 := &ParseResult{
		Records: []parsedRecord{
			{entry: Entry{Ammo: "M_Test", DisplayName: "M_Test", Aliases: []string{"M_Test", "M_Test", "Alt"}, IndirectHitRange: 5}, fromAmmo: false},
		},
		BallisticRecords: []parsedBallisticRecord{
			{entry: BallisticEntry{Ammo: "B_Test", DisplayName: "B_Test", InitSpeed: 700}, fromAmmo: true},
		},
	}
	r2 := &ParseResult{
		Records: []parsedRecord{
			{entry: Entry{Ammo: "M_Test", DisplayName: "Human Name", Aliases: []string{"Alt", "Second"}, Simulation: "shotRocket", IndirectHitRange: 6}, fromAmmo: true},
		},
		BallisticRecords: []parsedBallisticRecord{
			{entry: BallisticEntry{Ammo: "B_Test", DisplayName: "Human Bullet", InitSpeed: 850, Simulation: "shotBullet", AirFriction: -0.001, Caliber: 1.2}, fromAmmo: false},
		},
	}
	m := Merge([]*ParseResult{nil, r1, r2})
	e, ok := m.Resolve("M_Test", "", "")
	require.True(t, ok)
	assert.Equal(t, "Human Name", e.DisplayName)
	assert.Contains(t, e.Aliases, "Second")
	b, ok := m.ResolveBallistic("", "", "B_Test", "")
	require.True(t, ok)
	assert.Equal(t, "Human Bullet", b.DisplayName)
	assert.Equal(t, 850.0, b.InitSpeed)

	// catalogsEquivalent detects feature/count differences.
	cA := EmptyCatalogWithOptions(Options{IncludeExplosives: true, IncludeBallistics: true})
	cB := EmptyCatalogWithOptions(Options{IncludeExplosives: true, IncludeBallistics: false})
	assert.False(t, catalogsEquivalent(cA, cB))

	// WriteCatalog fails when parent path is a file.
	fileParent := filepath.Join(t.TempDir(), "blocker")
	require.NoError(t, os.WriteFile(fileParent, []byte("x"), 0o644))
	assert.Error(t, WriteCatalog(filepath.Join(fileParent, "out.json"), cA))

	// Empty dir string returns nil inputs.
	files, err := DiscoverInputFiles("   ")
	require.NoError(t, err)
	assert.Nil(t, files)

	// normalizeSpeedMap handles empty, non-positive, and valid entries while retaining all positive speeds.
	assert.Nil(t, normalizeSpeedMap(nil))
	assert.Nil(t, normalizeSpeedMap(map[string]float64{"m2": 0}))
	assert.Equal(t, map[string]float64{"sub": 300, "std": 800}, normalizeSpeedMap(map[string]float64{"SUB": 300, "std": 800}))
}
