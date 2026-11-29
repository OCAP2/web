package ingestion

import (
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"testing"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/extension/v5/pkg/streaming"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestChunkFlusher_ErrorBranches(t *testing.T) {
	// NewChunkFlusher MkdirAll error (outputDir is an existing regular file)
	filePath := filepath.Join(t.TempDir(), "file")
	require.NoError(t, os.WriteFile(filePath, []byte("x"), 0644))
	_, err := NewChunkFlusher(filePath, 10)
	assert.Error(t, err)

	// Late chunk unmarshal error
	dir := t.TempDir()
	cf, err := NewChunkFlusher(dir, 2)
	require.NoError(t, err)
	require.NoError(t, cf.AddSoldierState(0, &pbv2.SoldierState{Id: 1}))
	require.NoError(t, cf.AddSoldierState(2, &pbv2.SoldierState{Id: 1}))
	// Corrupt chunk 0 on disk
	require.NoError(t, os.WriteFile(cf.chunkPath(0), []byte{0xff, 0xff, 0xff}, 0644))
	err = cf.AddSoldierState(0, &pbv2.SoldierState{Id: 1})
	assert.Error(t, err)

	// Flush error when switching chunks (invalid UTF-8 in chunk 0)
	cfSwitch, err := NewChunkFlusher(t.TempDir(), 2)
	require.NoError(t, err)
	require.NoError(t, cfSwitch.AddSoldierState(0, &pbv2.SoldierState{Id: 1, Name: "\xff"}))
	err = cfSwitch.AddSoldierState(2, &pbv2.SoldierState{Id: 1})
	assert.Error(t, err)

	// Flush error on writeChunk (invalid UTF-8 in SoldierState)
	cf2, err := NewChunkFlusher(t.TempDir(), 2)
	require.NoError(t, err)
	require.NoError(t, cf2.AddSoldierState(0, &pbv2.SoldierState{Id: 1, Name: "\xff"}))
	assert.Error(t, cf2.Flush())

	// writeAtomic CreateTemp error (missing parent dir)
	assert.Error(t, writeAtomic(filepath.Join(t.TempDir(), "missing", "a.pb"), []byte("x")))
}

func TestWritePlayerSnapshots_ExtraBranches(t *testing.T) {
	// Unattributed snapshot (invalid JSON or missing unitId) stays in m.Events
	m := &pbv2.Manifest{
		Events: []*pbv2.Event{
			{FrameNum: 1, Event: &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "inventorySnapshot", Message: `{}`}}},
			{FrameNum: 5, Event: &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "inventorySnapshot", Message: `{"unitId":2}`}}},
			{FrameNum: 2, Event: &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "inventorySnapshot", Message: `{"unitId":2}`}}},
			{FrameNum: 3, Event: &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "inventorySnapshot", Message: `{"unitId":1}`}}},
		},
	}
	dir := t.TempDir()
	require.NoError(t, writePlayerSnapshots(dir, m))
	assert.Len(t, m.Events, 1)
	assert.Equal(t, []uint32{1, 2}, m.SnapshotUnitIds)

	// MkdirAll error
	filePath := filepath.Join(t.TempDir(), "file")
	require.NoError(t, os.WriteFile(filePath, []byte("x"), 0644))
	m2 := &pbv2.Manifest{
		Events: []*pbv2.Event{
			{FrameNum: 1, Event: &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "inventorySnapshot", Message: `{"unitId":1}`}}},
		},
	}
	assert.Error(t, writePlayerSnapshots(filePath, m2))

	// proto.Marshal error (invalid UTF-8 in Message)
	m3 := &pbv2.Manifest{
		Events: []*pbv2.Event{
			{FrameNum: 1, Event: &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "inventorySnapshot", Message: `{"unitId":1,"bad":"` + "\xff" + `"}`}}},
		},
	}
	assert.Error(t, writePlayerSnapshots(t.TempDir(), m3))

	// writeAtomic error (snapshots/1.pb is a non-empty directory)
	dir4 := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(dir4, "snapshots", "1.pb", "sub"), 0755))
	m4 := &pbv2.Manifest{
		Events: []*pbv2.Event{
			{FrameNum: 1, Event: &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "inventorySnapshot", Message: `{"unitId":1}`}}},
		},
	}
	assert.Error(t, writePlayerSnapshots(dir4, m4))
}

func TestProtocol_ExtraBranches(t *testing.T) {
	s := NewSession()
	s.frameBase = 1

	// Invalid JSON on DeleteSoldier and MissionFocusStart
	assert.Error(t, s.HandleMessage(streaming.Envelope{Type: streaming.TypeDeleteSoldier, Payload: json.RawMessage(`{bad`)}))
	assert.Error(t, s.HandleMessage(streaming.Envelope{Type: streaming.TypeMissionFocusStart, Payload: json.RawMessage(`{bad`)}))

	// Unknown message type
	assert.ErrorContains(t, s.HandleMessage(streaming.Envelope{Type: "no_such_type", Payload: json.RawMessage(`{}`)}), "unknown streaming message type")

	// GeneralEvent inventorySnapshot with diffOf > 0 and frameBase == 1
	assert.NoError(t, s.HandleMessage(streaming.Envelope{
		Type:    streaming.TypeGeneralEvent,
		Payload: json.RawMessage(`{"CaptureFrame":5,"Name":"inventorySnapshot","Message":"{\"unitId\":1,\"diffOf\":3}"}`),
	}))

	// FocusRanges with open focusStart
	assert.NoError(t, s.HandleMessage(streaming.Envelope{
		Type:    streaming.TypeMissionFocusStart,
		Payload: json.RawMessage(`{"Frame":2}`),
	}))
	s.trackFrame(10)
	ranges := s.FocusRanges()
	require.Len(t, ranges, 1)
	assert.Equal(t, core.Frame(1), ranges[0].Start)
	assert.Equal(t, core.Frame(11), ranges[0].End)

	// legacyPayload invalid JSON
	raw := json.RawMessage(`{not-json`)
	assert.Equal(t, raw, legacyPayload(streaming.TypeAddMarker, raw))
}

func TestSession_ExtraBranches(t *testing.T) {
	s := NewSession()
	s.SetMission(&core.Mission{
		MissionName:      "M",
		CaptureDelay:     1,
		ExtensionVersion: "5.0",
		AddonVersion:     "5.0",
		ExtensionBuild:   "b123",
		Author:           "Maker",
		Tag:              "TvT",
	}, &core.World{WorldName: "altis"})

	// Player with empty UnitName + Zeus entity
	s.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "", Side: "WEST", IsPlayer: true, JoinFrame: 0})
	s.HandleAddSoldier(core.Soldier{ID: 2, UnitName: "P2", Side: "WEST", IsPlayer: true, JoinFrame: 0})
	s.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 0})
	s.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 0}) // duplicate frame
	vehID := uint16(3)
	s.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 1, InVehicleObjectID: &vehID})

	s.HandleAddVehicle(core.Vehicle{ID: 3, DisplayName: "Truck", JoinFrame: 0})
	s.HandleVehicleState(core.VehicleState{VehicleID: 3, CaptureFrame: 0, Crew: "[]"})
	s.HandleVehicleState(core.VehicleState{VehicleID: 3, CaptureFrame: 0, Crew: "[]"}) // duplicate frame
	s.HandleVehicleState(core.VehicleState{VehicleID: 3, CaptureFrame: 1, Crew: "[bad"})

	s.HandleGeneralEvent(core.GeneralEvent{
		CaptureFrame: 0,
		Name:         "zeusEntity",
		Message:      `{"curatorId":99,"name":"Zeus1"}`,
	})

	// Unknown marker ID / name
	s.HandleMarkerState(core.MarkerState{MarkerID: 999, CaptureFrame: 1})
	s.HandleDeleteMarker("no_such_marker", 1)

	stats := s.Stats()
	assert.Equal(t, 3, stats.PlayerCount)
	assert.Equal(t, 1, stats.Sides["VIRTUAL"].Players)

	v1 := s.ToV1JSON()
	assert.Equal(t, "b123", v1["extensionBuild"])
	assert.Equal(t, "Maker", v1["missionAuthor"])

	// WriteJSONGzNamed success & error
	outDir := t.TempDir()
	assert.NoError(t, s.WriteJSONGzNamed(outDir, "test_out"))
	assert.Error(t, s.WriteJSONGzNamed(filepath.Join(t.TempDir(), "missing", "dir"), "test_out"))

	// Finalize with recorded chunkErr
	s.recordChunkError(assert.AnError)
	err := s.Finalize(t.TempDir())
	assert.ErrorIs(t, err, assert.AnError)
}

func TestWriterV2_ExtraBranches(t *testing.T) {
	s := NewSession()
	s.SetMission(&core.Mission{MissionName: "M", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	hitID := uint16(1)
	s.placedEvents = append(s.placedEvents, core.PlacedObjectEvent{CaptureFrame: 1, PlacedID: 1, HitEntityID: &hitID})
	srcID := uint(2)
	s.aceDeaths = append(s.aceDeaths, core.Ace3DeathEvent{CaptureFrame: 2, SoldierID: 1, LastDamageSourceID: &srcID})
	s.aceDeaths = append(s.aceDeaths, core.Ace3DeathEvent{CaptureFrame: 1, SoldierID: 2})

	// WriteV2Manifest writePlayerSnapshots error
	filePath := filepath.Join(t.TempDir(), "file")
	require.NoError(t, os.WriteFile(filePath, []byte("x"), 0644))
	sErr := NewSession()
	sErr.HandleGeneralEvent(core.GeneralEvent{CaptureFrame: 1, Name: "inventorySnapshot", Message: `{"unitId":1}`})
	assert.Error(t, WriteV2Manifest(sErr, filePath, 1))

	// WriteV2Manifest proto.Marshal error (invalid UTF-8 in AceDeath Reason)
	sBad := NewSession()
	sBad.aceDeaths = append(sBad.aceDeaths, core.Ace3DeathEvent{CaptureFrame: 1, SoldierID: 1, Reason: "\xff"})
	assert.ErrorContains(t, WriteV2Manifest(sBad, t.TempDir(), 1), "marshal manifest")

	// WriteV2Manifest writeAtomic error (manifest.pb is a non-empty directory)
	dirPB := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(dirPB, "manifest.pb", "sub"), 0755))
	assert.ErrorContains(t, WriteV2Manifest(s, dirPB, 1), "write manifest.pb")

	// WriteV2Manifest write manifest.json error (manifest.json is a directory)
	dirJSON := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(dirJSON, "manifest.json"), 0755))
	assert.ErrorContains(t, WriteV2Manifest(s, dirJSON, 1), "write manifest.json")
}

type fakeTempWriteCloser struct {
	name     string
	writeErr error
	closeErr error
}

func (f fakeTempWriteCloser) Write(p []byte) (int, error) {
	if f.writeErr != nil {
		return 0, f.writeErr
	}
	return len(p), nil
}

func (f fakeTempWriteCloser) Close() error { return f.closeErr }
func (f fakeTempWriteCloser) Name() string { return f.name }

type fakeGzipWriteCloser struct {
	w        io.Writer
	closeErr error
}

func (g fakeGzipWriteCloser) Write(p []byte) (int, error) { return g.w.Write(p) }
func (g fakeGzipWriteCloser) Close() error                { return g.closeErr }

func TestIngestion_100PercentCoverage(t *testing.T) {
	// chunk_flusher.go:153 (Flush backfill empty chunks fails)
	cfDir := t.TempDir()
	cf, err := NewChunkFlusher(cfDir, 2)
	require.NoError(t, err)
	require.NoError(t, cf.AddSoldierState(4, &pbv2.SoldierState{Id: 1})) // cf.current.Index = 2, flushed = 0
	require.NoError(t, os.RemoveAll(cf.chunksDir))
	require.NoError(t, os.WriteFile(cf.chunksDir, []byte("file"), 0644))
	assert.Error(t, cf.Flush())

	// chunk_flusher.go:189, 192, 196 (writeAtomic writeErr / closeErr / chmodErr)
	origCreate, origChmod, origGzip := createTempFile, chmodFile, newGzipWriter
	defer func() {
		createTempFile = origCreate
		chmodFile = origChmod
		newGzipWriter = origGzip
	}()

	tmpPath := filepath.Join(t.TempDir(), "tmp")
	createTempFile = func(string, string) (tempWriteCloser, error) {
		return fakeTempWriteCloser{name: tmpPath, writeErr: errors.New("write fail")}, nil
	}
	assert.ErrorContains(t, writeAtomic(filepath.Join(t.TempDir(), "x"), []byte("a")), "write fail")

	createTempFile = func(string, string) (tempWriteCloser, error) {
		return fakeTempWriteCloser{name: tmpPath, closeErr: errors.New("close fail")}, nil
	}
	assert.ErrorContains(t, writeAtomic(filepath.Join(t.TempDir(), "x"), []byte("a")), "close fail")

	createTempFile = origCreate
	chmodFile = func(string, os.FileMode) error { return errors.New("chmod fail") }
	assert.ErrorContains(t, writeAtomic(filepath.Join(t.TempDir(), "x"), []byte("a")), "chmod fail")
	chmodFile = origChmod

	// session.go:1083, 1086, 1089, 1093 (WriteJSONGzNamed error paths)
	sErr := NewSession()
	createTempFile = func(string, string) (tempWriteCloser, error) {
		return fakeTempWriteCloser{name: tmpPath, writeErr: errors.New("enc fail")}, nil
	}
	assert.ErrorContains(t, sErr.WriteJSONGzNamed(t.TempDir(), "m"), "encode JSON")

	createTempFile = func(string, string) (tempWriteCloser, error) {
		return fakeTempWriteCloser{name: tmpPath}, nil
	}
	newGzipWriter = func(w io.Writer) io.WriteCloser {
		return fakeGzipWriteCloser{w: w, closeErr: errors.New("gz close fail")}
	}
	assert.ErrorContains(t, sErr.WriteJSONGzNamed(t.TempDir(), "m"), "close gzip")
	newGzipWriter = origGzip

	createTempFile = func(string, string) (tempWriteCloser, error) {
		return fakeTempWriteCloser{name: tmpPath, closeErr: errors.New("f close fail")}, nil
	}
	assert.ErrorContains(t, sErr.WriteJSONGzNamed(t.TempDir(), "m"), "close file")

	createTempFile = origCreate
	chmodFile = func(string, os.FileMode) error { return errors.New("s chmod fail") }
	assert.ErrorContains(t, sErr.WriteJSONGzNamed(t.TempDir(), "m"), "chmod file")
	chmodFile = origChmod

	// session.go:293 (Finalize seedChunkBoundaries fails when chunk 0001.pb is corrupted)
	finDir := t.TempDir()
	sFin := NewSession()
	fl, err := NewChunkFlusher(finDir, 2)
	require.NoError(t, err)
	sFin.SetChunkFlusher(fl)
	sFin.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "A"})
	sFin.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 1})
	sFin.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 3})
	// Flush chunk 0 and chunk 1 (frame 4 -> chunk 2)
	sFin.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 5})
	// Remove chunk 0001.pb and replace with a directory so seedChunkBoundaries(idx=1) fails
	p1 := fl.chunkPath(1)
	require.NoError(t, os.Remove(p1))
	require.NoError(t, os.MkdirAll(p1, 0755))
	assert.Error(t, sFin.Finalize(finDir))

	// writer_v2.go:39 (manifestToJSON marshal fails with NaN World Latitude)
	sNaN := NewSession()
	sNaN.SetMission(nil, &core.World{WorldName: "altis", Latitude: float32(math.NaN())})
	assert.ErrorContains(t, WriteV2Manifest(sNaN, t.TempDir(), 1), "marshal JSON archive")

	// writer_v2.go:185, 186 (multiple soldiers & vehicles trigger sort comparators)
	sSort := NewSession()
	sSort.HandleAddSoldier(core.Soldier{ID: 10, UnitName: "B"})
	sSort.HandleAddSoldier(core.Soldier{ID: 2, UnitName: "A"})
	sSort.HandleAddVehicle(core.Vehicle{ID: 20, DisplayName: "V2"})
	sSort.HandleAddVehicle(core.Vehicle{ID: 3, DisplayName: "V1"})
	m := buildManifest(sSort, 1)
	assert.Equal(t, uint32(2), m.Soldiers[0].Id)
	assert.Equal(t, uint32(3), m.Vehicles[0].Id)

	// protocol.go:17 (empty payload)
	assert.ErrorContains(t, sSort.HandleMessage(streaming.Envelope{Type: streaming.TypeAddSoldier}), "missing")
}
