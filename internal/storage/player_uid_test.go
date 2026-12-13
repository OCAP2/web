package storage

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// uidRecording is a synthetic v1 recording as the extension writes it: player
// units and connection events carry the Steam UID, AI and vehicles do not.
const uidRecording = `{
	"worldName": "altis",
	"missionName": "Synthetic UID Mission",
	"endFrame": 40,
	"captureDelay": 1,
	"entities": [
		{"id": 0, "type": "unit", "name": "Nosey", "side": "WEST", "group": "Alpha", "role": "Medic", "startFrameNum": 0, "isPlayer": 1, "playerUid": "76561190000000001", "positions": [[[1, 2], 0, 1, 0, "Nosey", 1]], "framesFired": []},
		{"id": 1, "type": "unit", "name": "Rifleman", "side": "EAST", "group": "Bravo", "startFrameNum": 0, "isPlayer": 0, "positions": [], "framesFired": []},
		{"id": 2, "type": "vehicle", "name": "Offroad", "class": "car", "startFrameNum": 0, "positions": []}
	],
	"events": [
		[0, "connected", "Nosey", "76561190000000001"],
		[1, "connected", "Nomad"],
		[30, "disconnected", "Nosey", "76561190000000001"],
		[20, "killed", 1, [0, "MX"], 100],
		[5],
		[]
	],
	"Markers": [],
	"times": []
}`

func writeJSONRecording(t *testing.T, dir, name, content string, gzipped bool) {
	t.Helper()
	if !gzipped {
		require.NoError(t, os.WriteFile(filepath.Join(dir, name+".json"), []byte(content), 0o644))
		return
	}
	f, err := os.Create(filepath.Join(dir, name+".json.gz"))
	require.NoError(t, err)
	gz := gzip.NewWriter(f)
	_, err = gz.Write([]byte(content))
	require.NoError(t, err)
	require.NoError(t, gz.Close())
	require.NoError(t, f.Close())
}

func assertUIDManifest(t *testing.T, m *Manifest) {
	t.Helper()
	assert.Equal(t, "altis", m.WorldName)
	assert.Equal(t, "Synthetic UID Mission", m.MissionName)
	assert.Equal(t, uint32(40), m.EndFrame)
	assert.Equal(t, uint32(1000), m.CaptureDelayMs)
	require.Len(t, m.Entities, 3)
	assert.Equal(t, "76561190000000001", m.Entities[0].PlayerUID)
	assert.Equal(t, "Medic", m.Entities[0].Role)
	assert.True(t, m.Entities[0].IsPlayer)
	assert.Empty(t, m.Entities[1].PlayerUID, "AI has no Steam UID")
	assert.Equal(t, "car", m.Entities[2].VehicleClass)

	require.Len(t, m.Events, 4, "events shorter than [frame, type] are skipped")
	assert.Equal(t, Event{FrameNum: 0, Type: "connected", Message: "Nosey", PlayerUID: "76561190000000001"}, m.Events[0])
	assert.Equal(t, Event{FrameNum: 1, Type: "connected", Message: "Nomad"}, m.Events[1], "older recordings send no UID")
	assert.Equal(t, "76561190000000001", m.Events[2].PlayerUID)
	assert.Equal(t, "killed", m.Events[3].Type)
	assert.Equal(t, uint32(1), m.Events[3].TargetID)
}

func TestJSONManifestsCarryPlayerUIDs(t *testing.T) {
	for _, gzipped := range []bool{false, true} {
		dir := t.TempDir()
		writeJSONRecording(t, dir, "uid", uidRecording, gzipped)
		engine := NewJSONEngine(dir)

		loaded, err := engine.GetManifest(context.Background(), "uid")
		require.NoError(t, err)
		assertUIDManifest(t, loaded)

		streamed, err := engine.StreamManifest(context.Background(), "uid")
		require.NoError(t, err)
		assertUIDManifest(t, streamed)
		assert.Equal(t, loaded, streamed, "streaming reads the same manifest")
	}
}

func TestStreamManifestFailures(t *testing.T) {
	dir := t.TempDir()
	engine := NewJSONEngine(dir)

	_, err := engine.StreamManifest(context.Background(), "missing")
	assert.EqualError(t, err, "recording not found: missing")

	writeJSONRecording(t, dir, "broken", `{"entities": [{"id": 0}, `, false)
	_, err = engine.StreamManifest(context.Background(), "broken")
	assert.ErrorContains(t, err, "stream entities")

	writeJSONRecording(t, dir, "locked", uidRecording, true)
	original := openStreamFile
	t.Cleanup(func() { openStreamFile = original })
	openStreamFile = func(string) (readSeekCloser, error) { return nil, errors.New("synthetic open failure") }
	_, err = engine.StreamManifest(context.Background(), "locked")
	assert.EqualError(t, err, "synthetic open failure")
}

func TestJSONEngineFallsBackFromBrokenGzipToPlainJSON(t *testing.T) {
	dir := t.TempDir()
	engine := NewJSONEngine(dir)

	// Write a truncated .json.gz alongside an intact plain .json.
	writeJSONRecording(t, dir, "fallback", uidRecording, true)
	gzPath := filepath.Join(dir, "fallback.json.gz")
	rawGz, err := os.ReadFile(gzPath)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(gzPath, rawGz[:len(rawGz)/2], 0o644))
	writeJSONRecording(t, dir, "fallback", uidRecording, false)

	streamed, err := engine.StreamManifest(context.Background(), "fallback")
	require.NoError(t, err)
	assertUIDManifest(t, streamed)

	loaded, err := engine.GetManifest(context.Background(), "fallback")
	require.NoError(t, err)
	assertUIDManifest(t, loaded)

	// When both .json.gz and .json are unreadable, the .json.gz error stands.
	require.NoError(t, os.WriteFile(filepath.Join(dir, "bothbad.json.gz"), []byte("not gzip"), 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "bothbad.json"), []byte("{bad"), 0o644))
	_, err = engine.StreamManifest(context.Background(), "bothbad")
	assert.Error(t, err)
	_, err = engine.GetManifest(context.Background(), "bothbad")
	assert.Error(t, err)

	// A neighboring recording directory at <filename>.json is ignored.
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "dirneighbor.json"), 0o755))
	assert.False(t, engine.HasJSONSource("dirneighbor"))
	assert.True(t, engine.HasJSONSource("fallback"))
	_, err = engine.StreamManifest(context.Background(), "dirneighbor")
	assert.EqualError(t, err, "recording not found: dirneighbor")
}

func TestV2ManifestCarriesPlayerUIDs(t *testing.T) {
	connected, err := json.Marshal(map[string]any{"playerUid": "76561190000000002"})
	require.NoError(t, err)

	engine := writeV2Manifest(t, t.TempDir(), "rec", &pbv2.Manifest{
		Version:    2,
		FrameCount: 10,
		Soldiers: []*pbv2.SoldierDef{
			{Id: 1, Name: "Nomad", IsPlayer: true, PlayerUid: "76561190000000002"},
			{Id: 2, Name: "Rifleman"},
		},
		Events: []*pbv2.Event{
			{FrameNum: 1, Event: &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "connected", Message: "Nomad", ExtraDataJson: connected}}},
			{FrameNum: 2, Event: &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "disconnected", Message: "Nomad"}}},
		},
	})

	m := getV2(t, engine, "rec")
	require.Len(t, m.Entities, 2)
	assert.Equal(t, "76561190000000002", m.Entities[0].PlayerUID)
	assert.Empty(t, m.Entities[1].PlayerUID)
	require.Len(t, m.Events, 2)
	assert.Equal(t, "76561190000000002", m.Events[0].PlayerUID)
	assert.Empty(t, m.Events[1].PlayerUID)
}

func TestConvertedV1ProtobufPreservesPlayerUIDAcrossRespawnGroups(t *testing.T) {
	dir := t.TempDir()
	const respawnJSON = `{
		"worldName": "altis",
		"missionName": "Alpha to Bravo Respawn",
		"endFrame": 5,
		"captureDelay": 1,
		"entities": [
			{"id": 1, "type": "unit", "name": "Pat", "side": "WEST", "group": "Alpha", "isPlayer": 1, "playerUid": "76561190000000099", "startFrameNum": 0,
				"positions": [[[10, 20], 0, 1, 0, "Pat", 1], [[10, 20], 0, 1, 0, "Pat", 0], [[10, 20], 0, 1, 0, "Pat", 0]], "framesFired": []},
			{"id": 2, "type": "unit", "name": "Pat", "side": "WEST", "group": "Bravo", "isPlayer": 1, "playerUid": "76561190000000099", "startFrameNum": 1,
				"positions": [[[50, 60], 0, 1, 0, "Pat", 1], [[50, 60], 0, 0, 0, "Pat", 0]], "framesFired": []}
		],
		"events": [], "Markers": [], "times": []
	}`
	writeJSONRecording(t, dir, "respawn", respawnJSON, true)
	engine := NewProtobufEngine(dir)
	require.NoError(t, engine.Convert(context.Background(), filepath.Join(dir, "respawn.json.gz"), filepath.Join(dir, "respawn")))

	manifest, err := engine.GetManifest(context.Background(), "respawn")
	require.NoError(t, err)
	require.Len(t, manifest.Entities, 2)
	assert.Equal(t, "76561190000000099", manifest.Entities[0].PlayerUID)
	assert.Equal(t, "Alpha", manifest.Entities[0].Group)
	assert.True(t, manifest.Entities[0].PlayerControlRecorded)
	assert.Equal(t, "76561190000000099", manifest.Entities[1].PlayerUID)
	assert.Equal(t, "Bravo", manifest.Entities[1].Group)
	assert.True(t, manifest.Entities[1].PlayerControlRecorded)
}
