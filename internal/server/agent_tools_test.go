package server

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/OCAP2/web/internal/storage"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// archiveFixture is a synthetic archive covering each storage state.
type archiveFixture struct {
	alpha, bravo, live, native, ghost, legacy Operation
}

func (a *agentHarness) seedArchive() archiveFixture {
	a.t.Helper()
	f := archiveFixture{
		alpha: a.store(Operation{WorldName: "altis", MissionName: "Operation Alpha", MissionDuration: 3725, Filename: "alpha",
			Date: "2026-01-10", Tag: "coop", MissionAuthor: "Maker", StorageFormat: "protobuf", ConversionStatus: ConversionStatusCompleted,
			PlayerCount: 12, KillCount: 30, PlayerKillCount: 20}),
		bravo: a.store(Operation{WorldName: "stratis", MissionName: "Bravo Night", MissionDuration: 900, Filename: "bravo",
			Date: "2026-02-20", Tag: "tvt", StorageFormat: "json", ConversionStatus: ConversionStatusPending}),
		live: a.store(Operation{WorldName: "altis", MissionName: "Live Mission", Filename: "live",
			Date: "2026-03-01", StorageFormat: "protobuf", ConversionStatus: ConversionStatusStreaming}),
		native: a.store(Operation{WorldName: "tanoa", MissionName: "Native Mission", MissionDuration: 60, Filename: "native",
			Date: "2026-02-01", StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: ConversionStatusCompleted}),
		ghost: a.store(Operation{WorldName: "altis", MissionName: "Ghost", Filename: "ghost",
			Date: "2025-12-01", StorageFormat: "json", ConversionStatus: ConversionStatusCompleted}),
		legacy: a.store(Operation{WorldName: "altis", MissionName: "Legacy", Filename: "legacy.json.gz",
			Date: "2025-11-01", StorageFormat: "json", ConversionStatus: ConversionStatusCompleted}),
	}
	a.write("alpha.json.gz", "synthetic gzip bytes")
	a.write("bravo.json", "{}")
	a.write("native/manifest.pb", "synthetic manifest")
	a.write("legacy.json.gz", "synthetic")
	a.write("orphan.json.gz", "synthetic")
	return f
}

func idOf(op Operation) string { return strconv.FormatInt(op.ID, 10) }

func TestAgentServerOverview(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()

	status, env := a.get("server_overview", "", "")
	require.Equal(t, http.StatusOK, status)
	assert.True(t, env.OK)
	assert.Equal(t, "6 recordings on 3 worlds, 0 players indexed.", env.Summary)
	overview := data[struct {
		Server     map[string]string `json:"server"`
		Features   map[string]bool   `json:"features"`
		Recordings OperationsSummary `json:"recordings"`
		Newest     []agentRecording  `json:"newestRecordings"`
	}](t, env)
	assert.Equal(t, "public", overview.Server["authMode"])
	assert.Equal(t, roleViewer, overview.Server["yourRole"])
	assert.Equal(t, "http://example.com/ocap/", overview.Server["url"])
	assert.True(t, overview.Features["recordingAnalysis"])
	assert.False(t, overview.Features["mapTool"])
	require.Len(t, overview.Newest, 5)
	assert.Equal(t, f.live.ID, overview.Newest[0].ID, "newest first")
	assert.Len(t, env.Next, 3)

	for _, test := range []struct {
		name   string
		break_ []string
	}{
		{"summary", []string{`CREATE TEMP VIEW operations AS SELECT id FROM main.operations`}},
		{"players", []string{`CREATE TEMP VIEW operation_players AS SELECT 1 AS unrelated`}},
		{"newest", []string{`CREATE TEMP VIEW operations AS SELECT id, world_name, tag, player_count, kill_count FROM main.operations`}},
	} {
		t.Run(test.name, func(t *testing.T) {
			b := newAgentHarness(t, "public")
			b.seedArchive()
			breakQueries(t, b.repo, test.break_...)
			status, env := b.get("server_overview", "", "")
			assert.Equal(t, http.StatusInternalServerError, status)
			assert.Equal(t, "internal_error", env.Error.Code)
		})
	}
}

func TestAgentSearchRecordings(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()
	require.NoError(t, os.MkdirAll(filepath.Join(a.maps, "altis"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(a.maps, "altis", "meta.json"), []byte(`{"displayName":"Altis Island"}`), 0o644))

	type page struct {
		Total      int              `json:"total"`
		Recordings []agentRecording `json:"recordings"`
		NextCursor string           `json:"nextCursor"`
	}

	status, env := a.get("search_recordings", "?query=island&limit=2", "")
	require.Equal(t, http.StatusOK, status)
	first := data[page](t, env)
	assert.Equal(t, 4, first.Total, "the world display name matches every altis recording")
	require.Len(t, first.Recordings, 2)
	assert.Equal(t, f.live.ID, first.Recordings[0].ID)
	require.NotEmpty(t, first.NextCursor)
	require.Len(t, env.Next, 3)
	assert.Equal(t, "search_recordings", env.Next[0].Tool)
	assert.Equal(t, first.NextCursor, env.Next[0].Arguments["cursor"])
	assert.Equal(t, "get_recording", env.Next[1].Tool)

	alpha := first.Recordings[1]
	assert.Equal(t, f.alpha.ID, alpha.ID)
	assert.Equal(t, "1h 02m", alpha.Duration)
	assert.Equal(t, "http://example.com/ocap/recording/"+idOf(f.alpha)+"/alpha", alpha.Links.Playback)
	assert.Equal(t, "http://example.com/ocap/statistics?mission="+idOf(f.alpha), alpha.Links.Statistics)
	assert.Equal(t, "http://example.com/ocap/data/alpha.json.gz?id="+idOf(f.alpha), alpha.Links.Download)
	assert.Equal(t, "http://example.com/ocap/api/v1/operations/"+idOf(f.alpha), alpha.Links.API)

	status, env = a.call("search_recordings", "", map[string]any{"query": "island", "limit": 2, "cursor": first.NextCursor})
	require.Equal(t, http.StatusOK, status)
	second := data[page](t, env)
	require.Len(t, second.Recordings, 2)
	assert.Equal(t, f.ghost.ID, second.Recordings[0].ID)

	status, env = a.call("search_recordings", "", map[string]any{"sort": "id", "sinceId": f.native.ID - 1, "world": []string{"tanoa", "altis"}})
	require.Equal(t, http.StatusOK, status)
	ids := data[page](t, env)
	require.Len(t, ids.Recordings, 3, "sinceId is exclusive")
	assert.Equal(t, []int64{f.native.ID, f.ghost.ID, f.legacy.ID}, []int64{ids.Recordings[0].ID, ids.Recordings[1].ID, ids.Recordings[2].ID})

	status, env = a.call("search_recordings", "", map[string]any{"tagExact": "tvt", "name": "Night", "newer": "2026-02-01", "older": "2026-02-28", "sort": "name", "dir": "asc"})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, 1, data[page](t, env).Total)

	status, env = a.call("search_recordings", "", map[string]any{"query": "nothing matches this"})
	require.Equal(t, http.StatusOK, status)
	assert.Empty(t, env.Next)
	assert.Equal(t, "0 recordings match; showing 0.", env.Summary)

	status, env = a.call("search_recordings", "", map[string]any{"cursor": "not-a-cursor"})
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "invalid_argument", env.Error.Code)

	status, env = a.call("search_recordings", "", map[string]any{"sort": "players"})
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Contains(t, env.Error.Message, "must be one of date, name, duration, id")

	for name, view := range map[string]string{
		"count":  `CREATE TEMP VIEW operations AS SELECT id FROM main.operations`,
		"select": `CREATE TEMP VIEW operations AS SELECT id, mission_name, date, tag, world_name, mission_author, filename FROM main.operations`,
	} {
		t.Run(name, func(t *testing.T) {
			b := newAgentHarness(t, "public")
			b.seedArchive()
			breakQueries(t, b.repo, view)
			status, _ := b.get("search_recordings", "", "")
			assert.Equal(t, http.StatusInternalServerError, status)
		})
	}
}

func TestAgentGetRecording(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()

	for _, ref := range []string{idOf(f.alpha), "alpha"} {
		status, env := a.get("get_recording", "?id="+ref, "")
		require.Equal(t, http.StatusOK, status, ref)
		assert.Equal(t, `"Operation Alpha" on altis, 2026-01-10, 1h 02m, 12 players, completed.`, env.Summary)
		detail := data[struct {
			Recording     agentRecording `json:"recording"`
			Files         recordingFiles `json:"files"`
			PlaybackReady bool           `json:"playbackReady"`
		}](t, env)
		assert.Equal(t, f.alpha.ID, detail.Recording.ID)
		assert.True(t, detail.Files.JSONGzip)
		assert.EqualValues(t, len("synthetic gzip bytes"), detail.Files.JSONGzipBytes)
		assert.True(t, detail.PlaybackReady)
		require.Len(t, env.Next, 3)
		assert.Equal(t, idOf(f.alpha), env.Next[0].Arguments["id"])
	}

	status, env := a.get("get_recording", "?id=nothing", "")
	assert.Equal(t, http.StatusNotFound, status)
	assert.Equal(t, "not_found", env.Error.Code)
	assert.Contains(t, env.Error.Hint, "lookup_recordings")

	status, env = a.get("get_recording", "", "")
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "missing_argument", env.Error.Code)

	breakQueries(t, a.repo, `CREATE TEMP VIEW operations AS SELECT id FROM main.operations`)
	status, _ = a.get("get_recording", "?id=1", "")
	assert.Equal(t, http.StatusInternalServerError, status)
}

func TestAgentLookupRecordings(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()

	status, env := a.call("lookup_recordings", "", map[string]any{"filenames": []string{
		"alpha.json.gz", "ghost", "orphan.json", "nothing.gz", "..", "legacy",
	}})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, "6 filenames: 2 published, 1 missing files, 1 unregistered files, 1 absent, 1 invalid.", env.Summary)
	results := data[struct {
		Results []lookupResult    `json:"results"`
		States  map[string]string `json:"states"`
	}](t, env)
	require.Len(t, results.Results, 6)
	want := []struct{ filename, state string }{
		{"alpha", "published"}, {"ghost", "missing_files"}, {"orphan", "unregistered_files"},
		{"nothing", "absent"}, {"..", "invalid_name"}, {"legacy", "published"},
	}
	for i, w := range want {
		assert.Equal(t, w.filename, results.Results[i].Filename, i)
		assert.Equal(t, w.state, results.Results[i].State, i)
		assert.Contains(t, results.States, w.state)
	}
	assert.Equal(t, f.alpha.ID, results.Results[0].Recordings[0].ID)
	assert.Equal(t, f.legacy.ID, results.Results[5].Recordings[0].ID, "a row stored with its extension is matched")
	assert.Nil(t, results.Results[4].Files)

	many := make([]string, maxAgentLookups+1)
	for i := range many {
		many[i] = "name" + strconv.Itoa(i)
	}
	status, env = a.call("lookup_recordings", "", map[string]any{"filenames": many})
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "invalid_argument", env.Error.Code)

	breakQueries(t, a.repo, `CREATE TEMP VIEW operations AS SELECT id FROM main.operations`)
	status, _ = a.call("lookup_recordings", "", map[string]any{"filenames": []string{"alpha"}})
	assert.Equal(t, http.StatusInternalServerError, status)
}

func sampleAnalysis() *RecordingAnalysis {
	return &RecordingAnalysis{
		Source: "json", WorldName: "altis", MissionName: "Operation Alpha", CaptureDelaySeconds: 1, EndFrame: 3724,
		DurationSeconds: 3725, EndMission: &AnalysisEndMission{Side: "WEST", Message: "Won", Frame: 3700, TimeSeconds: 3700},
		Roster: AnalysisRoster{DistinctPlayers: 2, Players: []AnalysisPlayer{{Name: "Alice"}, {Name: "Bob"}}},
		Combat: AnalysisCombat{Kills: 3, KillsByPlayers: 2, SameSideKills: 1, PlayerDeaths: 1,
			SameSideKillList:    []AnalysisKill{{Killer: "Alice", Victim: "Bob"}},
			PlayerDeathTimeline: []AnalysisKill{{Killer: "AI", Victim: "Bob"}, {Killer: "Bob", Victim: "Carol"}},
		},
		Connections: AnalysisConnections{Disconnects: 4},
		ServerFPS:   &AnalysisFPS{Samples: 10, Median: 42, Low5Percent: 20},
		EventCounts: []AnalysisCount{{Name: "killed", Count: 3}},
	}
}

func TestAgentAnalyzeRecording(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()
	a.worker.analysis = sampleAnalysis()

	status, env := a.get("analyze_recording", "?id="+idOf(f.alpha), "")
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, `"Operation Alpha": 1h 02m, 2 players, 3 killed (0 vehicles); by players 2 kills, 0 team kills, 0 vehicles; 1 same-side kills, 1 player deaths, 4 disconnects. Server FPS median 42.0, low 5% 20.0.`, env.Summary)
	full := data[map[string]any](t, env)
	for _, key := range []string{"recording", "summary", "roster", "combat", "connections", "serverFps", "zeus", "eventCounts", "integrity"} {
		assert.Contains(t, full, key)
	}
	assert.Equal(t, "1h 02m", full["summary"].(map[string]any)["duration"])
	require.Len(t, env.Next, 1)
	assert.Equal(t, "recording_statistics", env.Next[0].Tool)

	status, env = a.call("analyze_recording", "", map[string]any{"id": f.alpha.ID, "sections": []string{"combat"}, "player": "BOB"})
	require.Equal(t, http.StatusOK, status)
	partial := data[struct {
		Combat AnalysisCombat  `json:"combat"`
		Roster *AnalysisRoster `json:"roster"`
	}](t, env)
	assert.Nil(t, partial.Roster)
	assert.Len(t, partial.Combat.PlayerDeathTimeline, 2)
	assert.Len(t, partial.Combat.SameSideKillList, 1)
	assert.Equal(t, 1, a.worker.analyzed, "the second call is served from the cache")

	view := filterAnalysis(a.worker.analysis, "carol")
	assert.Empty(t, view.Roster.Players)
	assert.Len(t, view.Combat.PlayerDeathTimeline, 1)
	assert.Len(t, a.worker.analysis.Combat.PlayerDeathTimeline, 2, "the cached analysis is not modified")

	a.worker.analysis = &RecordingAnalysis{MissionName: "Native Mission"}
	status, env = a.call("analyze_recording", "", map[string]any{"id": f.native.ID, "sections": []string{"summary"}})
	require.Equal(t, http.StatusOK, status)
	assert.NotContains(t, env.Summary, "Server FPS")

	status, env = a.call("analyze_recording", "", map[string]any{"id": f.live.ID})
	assert.Equal(t, http.StatusConflict, status)
	assert.Equal(t, "recording_in_progress", env.Error.Code)

	status, _ = a.call("analyze_recording", "", map[string]any{"id": "nothing"})
	assert.Equal(t, http.StatusNotFound, status)

	a.worker.analyzeErr = errors.New(`open C:\synthetic\data\ghost.json.gz: missing`)
	status, env = a.call("analyze_recording", "", map[string]any{"id": f.ghost.ID})
	assert.Equal(t, http.StatusUnprocessableEntity, status)
	assert.Equal(t, "unreadable_recording", env.Error.Code)
	assert.NotContains(t, env.Error.Message, "synthetic", "server paths are not shown")

	a.worker.analyzeErr = context.Canceled
	status, env = a.call("analyze_recording", "", map[string]any{"id": f.bravo.ID})
	assert.Equal(t, http.StatusInternalServerError, status)
	assert.Equal(t, "internal_error", env.Error.Code)

	without := newAgentHarness(t, "public", WithRecordingWorker(nil))
	without.seedArchive()
	status, env = without.call("analyze_recording", "", map[string]any{"id": "alpha"})
	assert.Equal(t, http.StatusServiceUnavailable, status)
	assert.Equal(t, "unavailable", env.Error.Code)
}

func TestAnalysisCacheAndSlots(t *testing.T) {
	cache := newAnalysisCache()
	for i := range analysisCacheSize + 2 {
		cache.put(strconv.Itoa(i), &RecordingAnalysis{MissionName: strconv.Itoa(i)})
	}
	cache.put("5", &RecordingAnalysis{MissionName: "replaced"})
	get := func(key string) *RecordingAnalysis {
		v, ok := cache.get(key)
		assert.Equal(t, v != nil, ok, key)
		return v
	}
	assert.Nil(t, get("0"))
	assert.Nil(t, get("1"))
	assert.Equal(t, "replaced", get("5").MissionName)
	assert.Equal(t, strconv.Itoa(analysisCacheSize+1), get(strconv.Itoa(analysisCacheSize+1)).MissionName)

	h := &Handler{analyses: newAnalysisCache(), recordingWorker: &fakeRecordingWorker{analysis: &RecordingAnalysis{}}, repoOperation: newTestRepo(t)}
	for range cap(analysisSlots) {
		analysisSlots <- struct{}{}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, err := h.analyzeRecording(ctx, Operation{ID: 1})
	for range cap(analysisSlots) {
		<-analysisSlots
	}
	assert.ErrorIs(t, err, context.Canceled)
}

// A cached read is not served while the recording's upload waits to be
// rolled back, nor once the files it chose between have changed.
func TestCachedReadChecksRecoveryAndArtifacts(t *testing.T) {
	a := newAgentHarness(t, "public")
	a.worker.analysis = &RecordingAnalysis{Source: "json"}
	op := a.store(Operation{Filename: "mission", Date: "2026-01-01", ConversionStatus: ConversionStatusCompleted})
	a.write("mission.json.gz", "synthetic")
	first, err := a.h.analyzeRecording(t.Context(), op)
	require.NoError(t, err)
	assert.Equal(t, "json", first.Source)
	_, err = a.h.analyzeRecording(t.Context(), op)
	require.NoError(t, err)
	assert.Equal(t, 1, a.worker.analyzed, "the second read is cached")

	// A preferred copy that comes back is read, not the cached fallback.
	a.worker.analysis = &RecordingAnalysis{Source: "native"}
	a.write("mission/manifest.pb", "synthetic")
	again, err := a.h.analyzeRecording(t.Context(), op)
	require.NoError(t, err)
	assert.Equal(t, "native", again.Source)

	// A chunk restored on its own is read again by what reads the chunks,
	// not by the manifest cache.
	a.write("mission/chunks/0000.pb", "synthetic chunk")
	_, err = a.h.analyzeRecording(t.Context(), op)
	require.NoError(t, err)
	_, err = a.h.recordingManifest(t.Context(), op)
	require.NoError(t, err)
	analyzed, manifests := a.worker.analyzed, a.worker.manifests
	a.write("mission/chunks/0001.pb", "synthetic restored chunk")
	_, err = a.h.analyzeRecording(t.Context(), op)
	require.NoError(t, err)
	assert.Equal(t, analyzed+1, a.worker.analyzed, "the analysis reads the chunks again")
	_, err = a.h.recordingManifest(t.Context(), op)
	require.NoError(t, err)
	assert.Equal(t, manifests, a.worker.manifests, "the manifest is not read again")

	// A read that is not cached waits for an analysis slot until its caller
	// gives up.
	for range cap(analysisSlots) {
		analysisSlots <- struct{}{}
	}
	waiting, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	_, err = a.h.analyzeRecording(waiting, Operation{ID: 2, Filename: "other"})
	cancel()
	for range cap(analysisSlots) {
		<-analysisSlots
	}
	require.ErrorIs(t, err, context.DeadlineExceeded)

	_, err = a.repo.db.ExecContext(t.Context(), `INSERT INTO upload_swaps (filename, stage) VALUES (?, ?)`, "mission", "upload-synthetic")
	require.NoError(t, err)
	_, err = a.h.analyzeRecording(t.Context(), op)
	require.ErrorIs(t, err, ErrRecordingUnavailable, "the warm cache is not served")
	_, err = a.h.recordingManifest(t.Context(), op)
	require.ErrorIs(t, err, ErrRecordingUnavailable)

	breakQueries(t, a.repo, `DROP TABLE upload_swaps`)
	_, err = a.h.analyzeRecording(t.Context(), op)
	require.Error(t, err)
	assert.NotErrorIs(t, err, ErrRecordingUnavailable)
}

func TestAgentRecordingStatistics(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()
	require.NoError(t, a.repo.ReplaceOperationPlayers(t.Context(), f.alpha.ID, "Maker", PlayerIndexOptions{},
		IndexedMissionStatistics{
			Weapons: []IndexedWeapon{{Name: "MX", Kills: 2}, {Name: "AK", Kills: 1}},
			Assets:  []StatisticsAsset{{Name: "Truck", ClassName: "B_Truck", Count: 1}, {Name: "Car", ClassName: "C_Car", Count: 1}},
		},
		[]OperationPlayer{
			{UID: "76561190000000001", Name: "Alice", Side: "WEST", Kills: 2, Medical: &PlayerMedical{Samples: 3, Incapacitations: 1}},
			{UID: "76561190000000002", Name: "Bob", Side: "WEST", Deaths: 1},
		}))

	status, env := a.get("recording_statistics", "?id="+idOf(f.alpha), "")
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, `"Operation Alpha": 2 players, 2 weapons, 2 assets.`, env.Summary)
	all := data[struct {
		PlayerCount int                `json:"playerCount"`
		Players     []PlayerMission    `json:"players"`
		Weapons     []StatisticsWeapon `json:"weapons"`
		Assets      []StatisticsAsset  `json:"assets"`
		IndexReady  bool               `json:"indexReady"`
	}](t, env)
	assert.Equal(t, 2, all.PlayerCount)
	assert.Len(t, all.Weapons, 2)
	assert.Len(t, all.Assets, 2)
	assert.True(t, all.IndexReady)

	status, env = a.call("recording_statistics", "", map[string]any{"id": f.alpha.ID, "sections": "players,weapons", "player": "ali", "limit": 1})
	require.Equal(t, http.StatusOK, status)
	some := data[map[string]any](t, env)
	assert.EqualValues(t, 1, some["playerCount"])
	assert.Len(t, some["weapons"], 1)
	assert.NotContains(t, some, "assets")

	status, env = a.call("recording_statistics", "", map[string]any{"id": f.ghost.ID, "sections": []string{"assets"}})
	require.Equal(t, http.StatusOK, status)
	assert.Contains(t, env.Summary, "still being built")

	status, _ = a.call("recording_statistics", "", map[string]any{"id": "nothing"})
	assert.Equal(t, http.StatusNotFound, status)

	breakQueries(t, a.repo, `CREATE TEMP VIEW operation_players AS SELECT 1 AS unrelated`)
	status, _ = a.call("recording_statistics", "", map[string]any{"id": f.alpha.ID})
	assert.Equal(t, http.StatusInternalServerError, status)
}

func TestAgentDownloadRecording(t *testing.T) {
	a := newAgentHarness(t, "password")
	f := a.seedArchive()

	status, env := a.get("download_recording", "?id="+idOf(f.alpha), testViewerKey)
	require.Equal(t, http.StatusOK, status)
	stored := data[map[string]any](t, env)
	assert.Equal(t, true, stored["available"])
	assert.EqualValues(t, len("synthetic gzip bytes"), stored["sizeBytes"])
	assert.Equal(t, "http://example.com/ocap/data/alpha.json.gz?id="+idOf(f.alpha), stored["url"])
	assert.Equal(t, map[string]any{"Authorization": "Bearer <viewer or admin login token or unrestricted API key>"}, stored["headers"])
	assert.Equal(t, true, stored["requiresUnscopedRESTCredential"])
	assert.Equal(t, false, stored["requiresSeparateCredential"])
	assert.Equal(t, "Download \"Operation Alpha\" from http://example.com/ocap/data/alpha.json.gz?id="+idOf(f.alpha)+".", env.Summary)

	status, env = a.get("download_recording", "?id="+idOf(f.native), testViewerKey)
	require.Equal(t, http.StatusOK, status)
	native := data[map[string]any](t, env)
	assert.Equal(t, true, native["available"])
	assert.Contains(t, native["note"], "exported to OCAP JSON on request")

	status, env = a.get("download_recording", "?id="+idOf(f.ghost), testViewerKey)
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, false, data[map[string]any](t, env)["available"])
	assert.Equal(t, `"Ghost" has no downloadable OCAP JSON copy.`, env.Summary)

	status, _ = a.get("download_recording", "?id=nothing", testViewerKey)
	assert.Equal(t, http.StatusNotFound, status)

	public := newAgentHarness(t, "public")
	pf := public.seedArchive()
	status, env = public.get("download_recording", "?id="+idOf(pf.alpha), "")
	require.Equal(t, http.StatusOK, status)
	assert.NotContains(t, data[map[string]any](t, env), "headers")
}

// seedPlayers indexes two players in alpha and one, recorded without a Steam
// UID, in bravo.
func (a *agentHarness) seedPlayers(f archiveFixture) {
	a.t.Helper()
	players := make([]IndexedWeaponPlayer, 7)
	for i := range players {
		players[i] = IndexedWeaponPlayer{Name: "Shooter " + strconv.Itoa(i), Kills: 1}
	}
	require.NoError(a.t, a.repo.ReplaceOperationPlayers(a.t.Context(), f.alpha.ID, "Maker", PlayerIndexOptions{},
		IndexedMissionStatistics{Weapons: []IndexedWeapon{{Name: "MX", Kills: 7, Players: players}, {Name: "AK", Kills: 1}}},
		[]OperationPlayer{
			{UID: "76561190000000001", Name: "Alice", Side: "WEST", Kills: 5, Deaths: 1},
			{UID: "76561190000000002", Name: "Bob", Side: "EAST", Kills: 1, Deaths: 2},
		}))
	require.NoError(a.t, a.repo.UpdateConversionStatus(a.t.Context(), f.bravo.ID, ConversionStatusCompleted))
	require.NoError(a.t, a.repo.ReplaceOperationPlayers(a.t.Context(), f.bravo.ID, "", PlayerIndexOptions{}, IndexedMissionStatistics{},
		[]OperationPlayer{{Name: "Nameless", Side: "GUER", Kills: 9}}))
}

func TestAgentPlayerTools(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()
	a.seedPlayers(f)

	status, env := a.get("search_players", "?query=ali", "")
	require.Equal(t, http.StatusOK, status)
	found := data[struct {
		Players []struct {
			Name  string            `json:"name"`
			UID   string            `json:"uid"`
			Links map[string]string `json:"links"`
		} `json:"players"`
	}](t, env)
	require.Len(t, found.Players, 1)
	assert.Equal(t, "http://example.com/ocap/players?uid=76561190000000001", found.Players[0].Links["profile"])
	assert.Equal(t, map[string]any{"uid": "76561190000000001"}, env.Next[0].Arguments)

	status, env = a.get("search_players", "?query=nameless", "")
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, map[string]any{"name": "Nameless"}, env.Next[0].Arguments)
	assert.Contains(t, string(env.Data), "players?name=Nameless")

	status, env = a.get("search_players", "?query=nobody", "")
	require.Equal(t, http.StatusOK, status)
	assert.Empty(t, env.Next)

	status, env = a.call("player_profile", "", map[string]any{"uid": "76561190000000001", "limit": 1})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, "Alice: 1 missions, 5 kills, 1 deaths, last played 2026-01-10.", env.Summary)
	profile := data[struct {
		Profile PlayerProfile     `json:"profile"`
		Total   int               `json:"recordingsTotal"`
		Links   map[string]string `json:"links"`
	}](t, env)
	assert.Len(t, profile.Profile.Recordings, 1)
	assert.Equal(t, 1, profile.Total)
	assert.Equal(t, idOf(f.alpha), env.Next[0].Arguments["id"])

	status, env = a.call("player_profile", "", map[string]any{"name": "nameless"})
	require.Equal(t, http.StatusOK, status)
	assert.Contains(t, env.Summary, "Nameless")

	status, env = a.call("player_profile", "", nil)
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "missing_argument", env.Error.Code)

	status, env = a.call("player_profile", "", map[string]any{"name": "nobody"})
	assert.Equal(t, http.StatusNotFound, status)
	assert.Equal(t, "not_found", env.Error.Code)

	status, env = a.call("player_leaderboard", "", map[string]any{"sort": "kills", "limit": 1})
	require.Equal(t, http.StatusOK, status)
	board := data[PlayerLeaderboardPage](t, env)
	require.Len(t, board.Players, 1)
	assert.Equal(t, "Nameless", board.Players[0].Name)
	assert.Equal(t, 3, board.Total)
	require.Len(t, env.Next, 1)
	assert.Equal(t, board.NextCursor, env.Next[0].Arguments["cursor"])
	status, env = a.call(env.Next[0].Tool, "", env.Next[0].Arguments)
	require.Equal(t, http.StatusOK, status, env.Error)
	assert.NotEqual(t, "Nameless", data[PlayerLeaderboardPage](t, env).Players[0].Name)
	status, env = a.call("player_leaderboard", "", map[string]any{"sort": "deaths", "cursor": board.NextCursor})
	assert.Equal(t, http.StatusBadRequest, status, "a cursor belongs to one order")
	assert.Equal(t, "invalid_argument", env.Error.Code)

	status, env = a.call("player_leaderboard", "", map[string]any{"tags": []string{"coop"}, "limit": 10})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, 2, data[PlayerLeaderboardPage](t, env).Total)
	assert.Empty(t, env.Next)

	status, env = a.call("archive_statistics", "", map[string]any{"top": 1})
	require.Equal(t, http.StatusOK, status)
	archive := data[ArchiveStatistics](t, env)
	assert.Len(t, archive.Maps, 1)
	require.Len(t, archive.Weapons, 1)
	assert.LessOrEqual(t, len(archive.Weapons[0].Players), 5)

	for tool, args := range map[string]map[string]any{
		"search_players":     nil,
		"player_profile":     {"uid": "76561190000000001"},
		"player_leaderboard": nil,
		"archive_statistics": nil,
	} {
		t.Run(tool, func(t *testing.T) {
			b := newAgentHarness(t, "public")
			b.seedPlayers(b.seedArchive())
			breakQueries(t, b.repo, `CREATE TEMP VIEW operation_players AS SELECT 1 AS unrelated`)
			status, _ := b.call(tool, "", args)
			assert.Equal(t, http.StatusInternalServerError, status)
		})
	}
}

func TestAgentListWorlds(t *testing.T) {
	a := newAgentHarness(t, "public")
	require.NoError(t, os.MkdirAll(filepath.Join(a.maps, "altis"), 0o755))
	status, env := a.get("list_worlds", "", "")
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, "1 worlds installed.", env.Summary)

	broken := newAgentHarness(t, "public", func(h *Handler) { h.setting.Maps = "invalid\x00path" })
	status, _ = broken.get("list_worlds", "", "")
	assert.Equal(t, http.StatusInternalServerError, status)
}

func TestLookupLegacyStorageKeys(t *testing.T) {
	a := newAgentHarness(t, "public")
	a.store(Operation{Filename: "debrief.json", Date: "2026-01-01", WorldName: "altis", MissionName: "Legacy", StorageFormat: "json", ConversionStatus: ConversionStatusCompleted})
	a.store(Operation{Filename: "missing.json", Date: "2026-01-01", WorldName: "altis", MissionName: "Legacy", StorageFormat: "json", ConversionStatus: ConversionStatusCompleted})
	a.write("debrief.json.json.gz", "sample")
	a.write("missing.json.gz", "unrelated")
	status, env := a.call("lookup_recordings", "", map[string]any{"filenames": []string{"debrief.json", "missing.json"}})
	require.Equal(t, http.StatusOK, status)
	got := data[struct{ Results []lookupResult }](t, env).Results
	require.Len(t, got, 2)
	assert.Equal(t, "published", got[0].State)
	assert.Equal(t, int64(6), got[0].Files.JSONGzipBytes)
	assert.Equal(t, "missing_files", got[1].State)
}
