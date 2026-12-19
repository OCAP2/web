package server

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/maptool"
	"github.com/OCAP2/web/internal/storage"
	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestReview635_DeleteByExactFilenameAndAmbiguousAlias(t *testing.T) {
	a := newAgentHarness(t, "public")
	first := a.store(Operation{Filename: "debrief", MissionName: "First", Date: "2026-12-01"})
	second := a.store(Operation{Filename: "debrief.json", MissionName: "Second", Date: "2026-12-01"})
	a.write("debrief.json.gz", "first-bytes")
	a.write("debrief.json", "second-bytes")
	a.write("debrief.json.json.gz", "second-replay")

	// Asking for an extension variant that matches neither exact key must fail
	// with 409 ambiguous_filename rather than deleting both recordings.
	status, env := a.call("delete_recordings", testAdminKey, map[string]any{"filenames": []string{"debrief.json.gz"}, "dryRun": true})
	assert.Equal(t, http.StatusConflict, status)
	assert.Equal(t, "ambiguous_filename", env.Error.Code)

	// Exact stored filename "debrief" previews and deletes ONLY row 1.
	status, env = a.call("delete_recordings", testAdminKey, map[string]any{"filenames": []string{"debrief"}, "dryRun": true})
	require.Equal(t, http.StatusOK, status)
	preview := roundTrip(t, env.Data).(map[string]any)["recordings"].([]any)
	require.Len(t, preview, 1)
	assert.Equal(t, float64(first.ID), preview[0].(map[string]any)["recording"].(map[string]any)["id"])

	status, _ = a.call("delete_recordings", testAdminKey, map[string]any{"filenames": []string{"debrief"}, "dryRun": false})
	require.Equal(t, http.StatusOK, status)

	_, err := a.repo.GetByID(t.Context(), itoa(first.ID))
	assert.Error(t, err)
	kept, err := a.repo.GetByID(t.Context(), itoa(second.ID))
	require.NoError(t, err)
	assert.Equal(t, "debrief.json", kept.Filename)
	data, err := os.ReadFile(filepath.Join(a.data, "debrief.json"))
	require.NoError(t, err)
	assert.Equal(t, "second-bytes", string(data))
	assert.NoFileExists(t, filepath.Join(a.data, "debrief.json.gz"))
	data, err = os.ReadFile(filepath.Join(a.data, "debrief.json.json.gz"))
	require.NoError(t, err)
	assert.Equal(t, "second-replay", string(data))
}

func TestReview635_DeletePreservesArtifactsWhenOwnershipCannotBeChecked(t *testing.T) {
	a := newAgentHarness(t, "public")
	a.write("debrief.json.gz", "preserve-on-error")
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	removeRecordingArtifactsExcept(ctx, a.repo, a.data, "debrief")
	assert.FileExists(t, filepath.Join(a.data, "debrief.json.gz"))
}

func TestReview635_PrecompressRejectsProtectedSourceAndDeliveryChecksSource(t *testing.T) {
	a := newAgentHarness(t, "public", WithPrecompress(func(context.Context, string, bool, bool) (PrecompressResult, error) {
		t.Fatal("precompress must not be invoked when an artifact aliases a protected database file")
		return PrecompressResult{}, nil
	}))
	a.store(Operation{Filename: "aliased", ConversionStatus: ConversionStatusCompleted})
	dbFile := filepath.Join(t.TempDir(), "secret.db")
	payload := bytes.Repeat([]byte("signing-key-material "), 120)
	require.NoError(t, os.WriteFile(dbFile, payload, 0o600))
	a.h.databaseFiles = protectedDatabaseFiles(dbFile)

	chunk := filepath.Join(a.data, "aliased", "chunks", "0000.pb")
	require.NoError(t, os.MkdirAll(filepath.Dir(chunk), 0o755))
	require.NoError(t, os.Link(dbFile, chunk))

	status, env := a.call("precompress", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status)
	job := a.finishedJob(startedJob(t, env).ID)
	assert.Equal(t, jobFailed, job.Status)
	assert.Contains(t, job.Error, "1 artifacts failed")
	assert.NoFileExists(t, chunk+".gz")

	// Delivery must also refuse to serve a sidecar whose source file aliases a
	// protected database file.
	require.NoError(t, storage.WriteSidecars(chunk, payload))
	for _, suffix := range []string{"", ".gz", ".zst"} {
		req := httptest.NewRequest(http.MethodGet, "/ocap/data/aliased/chunks/0000.pb"+suffix, nil)
		req.Header.Set("Accept-Encoding", "gzip")
		rec := httptest.NewRecorder()
		a.srv.Mux.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusNotFound, rec.Code, suffix)
	}
}

func TestReview635_MapToolSSERequiresAdminRole(t *testing.T) {
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	mapsDir := filepath.Join(dir, "maps")
	require.NoError(t, os.MkdirAll(dataDir, 0o755))
	require.NoError(t, os.MkdirAll(mapsDir, 0o755))

	repo, err := NewRepoOperation(filepath.Join(dir, "data.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = repo.db.Close() })
	repoMarker, err := NewRepoMarker(dir)
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(dir)
	require.NoError(t, err)

	jm := maptool.NewJobManager(mapsDir, nil)
	s := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(OpenAPISecuritySchemes))
	setting := Setting{PrefixURL: "/ocap", Secret: "synthetic-sse-secret", Data: dataDir, Auth: Auth{Mode: "password", Password: "synthetic-viewer-password", SessionTTL: time.Hour}}
	h := NewHandler(s, repo, repoMarker, repoAmmo, setting, WithMapTool(jm, maptool.ToolSet{}, mapsDir))

	viewerTok, err := h.jwt.Create("viewer-user", WithRole(roleViewer))
	require.NoError(t, err)
	adminTok, err := h.jwt.Create("admin-user", WithRole(roleAdmin))
	require.NoError(t, err)

	// Missing token -> 401
	rec := httptest.NewRecorder()
	s.Mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ocap/api/v1/maptool/events", nil))
	assert.Equal(t, http.StatusUnauthorized, rec.Code)

	// Valid viewer JWT via header -> 403
	req := httptest.NewRequest(http.MethodGet, "/ocap/api/v1/maptool/events", nil)
	req.Header.Set("Authorization", "Bearer "+viewerTok)
	rec = httptest.NewRecorder()
	s.Mux.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusForbidden, rec.Code)

	// Valid viewer JWT via query param -> 403
	rec = httptest.NewRecorder()
	s.Mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ocap/api/v1/maptool/events?token="+viewerTok, nil))
	assert.Equal(t, http.StatusForbidden, rec.Code)

	// Valid admin JWT via query param -> 200 SSE snapshot
	ctx, cancel := context.WithCancel(t.Context())
	req = httptest.NewRequest(http.MethodGet, "/ocap/api/v1/maptool/events?token="+adminTok, nil).WithContext(ctx)
	rec = httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		s.Mux.ServeHTTP(rec, req)
	}()
	time.Sleep(25 * time.Millisecond)
	cancel()
	<-done
	assert.Equal(t, http.StatusOK, rec.Code)
	line, _ := bufio.NewReader(rec.Body).ReadString('\n')
	assert.Equal(t, "event: snapshot\n", line)
}

func TestReview635_StartupCleansUnjournaledConversionStage(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "ops.db")
	dataDir := filepath.Join(dir, "data")
	repo, err := NewRepoOperationWithDataDir(dbPath, dataDir)
	require.NoError(t, err)
	op := Operation{Filename: "interrupted", ConversionStatus: ConversionStatusPending}
	require.NoError(t, repo.Store(t.Context(), &op))
	require.NoError(t, repo.db.Close())

	abandoned := filepath.Join(dataDir, uploadStagingDir, conversionStagePrefix+"abandoned")
	require.NoError(t, os.MkdirAll(filepath.Join(abandoned, stagedConversion), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(abandoned, stagedConversion, "manifest.pb"), []byte("partial"), 0o644))

	repo, err = NewRepoOperationWithDataDir(dbPath, dataDir)
	require.NoError(t, err)
	t.Cleanup(func() { _ = repo.db.Close() })
	assert.NoDirExists(t, abandoned)
	recovered, err := repo.GetByID(t.Context(), itoa(op.ID))
	require.NoError(t, err)
	assert.Equal(t, ConversionStatusPending, recovered.ConversionStatus)
}

func TestReview635_AdminJWTUploadWritesAuditEntry(t *testing.T) {
	a := newAgentHarness(t, "password")
	a.store(Operation{Filename: "replaced_op", MissionName: "Old", Date: "2026-12-01"})
	adminTok, err := a.h.jwt.Create("ops-admin", WithRole(roleAdmin))
	require.NoError(t, err)

	upload := func(authHeader, secret string) *httptest.ResponseRecorder {
		body := &bytes.Buffer{}
		w := multipart.NewWriter(body)
		if secret != "" {
			require.NoError(t, w.WriteField("secret", secret))
		}
		require.NoError(t, w.WriteField("filename", "replaced_op.json"))
		require.NoError(t, w.WriteField("worldName", "altis"))
		require.NoError(t, w.WriteField("missionName", "New Title"))
		require.NoError(t, w.WriteField("missionDuration", "60"))
		part, err := w.CreateFormFile("file", "replaced_op.json")
		require.NoError(t, err)
		_, err = part.Write([]byte(`{"worldName":"altis","missionName":"New Title","endFrame":1,"captureDelay":1,"entities":[],"events":[]}`))
		require.NoError(t, err)
		require.NoError(t, w.Close())
		req := httptest.NewRequest(http.MethodPost, "/ocap/api/v1/operations/add", body)
		req.Header.Set("Content-Type", w.FormDataContentType())
		if authHeader != "" {
			req.Header.Set("Authorization", authHeader)
		}
		rec := httptest.NewRecorder()
		a.srv.Mux.ServeHTTP(rec, req)
		return rec
	}

	// Admin JWT upload is audited without secret or multipart bytes.
	require.Equal(t, http.StatusOK, upload("Bearer "+adminTok, "").Code)
	entries, total, err := a.repo.ListAudit(t.Context(), auditFilter{Action: "operations/add", Limit: 10})
	require.NoError(t, err)
	require.Equal(t, 1, total)
	assert.Equal(t, "login:ops-admin", entries[0].Subject)
	assert.Equal(t, "POST /api/v1/operations/add", entries[0].Action)
	assert.Equal(t, http.StatusOK, entries[0].Status)
	assert.Equal(t, "replaced_op.json", entries[0].Arguments["filename"])
	assert.NotContains(t, entries[0].Arguments, "secret")
	assert.NotContains(t, entries[0].Arguments, "file")

	// Producer-secret upload is not an admin audit entry.
	require.Equal(t, http.StatusOK, upload("", a.h.setting.Secret).Code)
	_, total, err = a.repo.ListAudit(t.Context(), auditFilter{Action: "operations/add", Limit: 10})
	require.NoError(t, err)
	assert.Equal(t, 1, total)
}

func TestReview635_ConvertPendingSkipsRollbackBlockedRows(t *testing.T) {
	a := newAgentHarness(t, "public")
	blocked := a.store(Operation{Filename: "blocked_op", ConversionStatus: ConversionStatusPending})
	eligible := a.store(Operation{Filename: "eligible_op", ConversionStatus: ConversionStatusPending})
	_, err := a.repo.db.ExecContext(t.Context(), `INSERT INTO upload_swaps (filename, stage) VALUES (?, ?)`, blocked.Filename, "upload-stuck")
	require.NoError(t, err)

	status, env := a.call("convert_pending", testAdminKey, map[string]any{"limit": 1})
	require.Equal(t, http.StatusOK, status)
	job := a.finishedJob(startedJob(t, env).ID)
	assert.Equal(t, jobSucceeded, job.Status)
	assert.Equal(t, []int64{eligible.ID}, a.worker.converted)
}

func TestReview635_ManualV1FinalizationCommitsCompletedAtomically(t *testing.T) {
	a := newAgentHarness(t, "public")
	a.h.conversionTrigger = nil
	op := a.store(Operation{Filename: "manual_v1", ConversionStatus: ConversionStatusStreaming})

	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: "Manual V1", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	require.NoError(t, a.h.finalizeSession(session, "COOP", filepath.Join(a.data, "manual_v1"), op.ID))

	stored, err := a.repo.GetByID(t.Context(), itoa(op.ID))
	require.NoError(t, err)
	assert.Equal(t, ConversionStatusCompleted, stored.ConversionStatus)
	assert.Equal(t, "json", stored.StorageFormat)
}

func TestReview635_EqualMtimeChunkRepairFallsBackToRaw(t *testing.T) {
	a := newAgentHarness(t, "public")
	a.store(Operation{Filename: "repaired", ConversionStatus: ConversionStatusCompleted})
	chunk := filepath.Join(a.data, "repaired", "chunks", "0000.pb")
	require.NoError(t, os.MkdirAll(filepath.Dir(chunk), 0o755))

	stamp := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	oldBytes := bytes.Repeat([]byte("OLD!"), 512)
	newBytes := bytes.Repeat([]byte("NEW!"), 512)
	require.Equal(t, len(oldBytes), len(newBytes))

	require.NoError(t, os.WriteFile(chunk, oldBytes, 0o644))
	require.NoError(t, os.Chtimes(chunk, stamp, stamp))
	require.NoError(t, storage.WriteSidecarsAsOf(chunk, oldBytes, stamp))

	// Replace with same size and exact same mtime.
	require.NoError(t, os.WriteFile(chunk, newBytes, 0o644))
	require.NoError(t, os.Chtimes(chunk, stamp, stamp))

	req := httptest.NewRequest(http.MethodGet, "/ocap/data/repaired/chunks/0000.pb", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec := httptest.NewRecorder()
	a.srv.Mux.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Empty(t, rec.Header().Get("Content-Encoding"), "stale equal-mtime sidecar must not be served")
	served, err := io.ReadAll(rec.Body)
	require.NoError(t, err)
	assert.Equal(t, newBytes, served)
}

func TestReview635_PositionsAtPreservesOmittedControlFlag(t *testing.T) {
	a := newAgentHarness(t, "public")
	op := a.store(Operation{Filename: "legacy_ctrl", ConversionStatus: ConversionStatusCompleted})
	a.worker.manifest = &storage.Manifest{
		Version: 1, EndFrame: 0, CaptureDelayMs: 1000,
		Entities: []storage.EntityDef{
			{ID: 1, Type: "unit", Name: "KnownPlayerNoFlag", Side: "WEST", IsPlayer: true},
			{ID: 2, Type: "unit", Name: "ExplicitAI", Side: "WEST", IsPlayer: true},
		},
	}
	a.worker.frames = map[uint32][]storage.FrameState{
		0: {
			{EntityID: 1, Name: "KnownPlayerNoFlag", Side: "WEST", Alive: true, HasPlayerFlag: false, IsPlayer: false},
			{EntityID: 2, Name: "ExplicitAI", Side: "WEST", Alive: true, HasPlayerFlag: true, IsPlayer: false},
		},
	}

	status, env := a.call("positions_at", "", map[string]any{"id": itoa(op.ID), "frame": 0, "includeAI": false})
	require.Equal(t, http.StatusOK, status)
	units := roundTrip(t, env.Data).(map[string]any)["units"].([]any)
	require.Len(t, units, 1)
	assert.Equal(t, "KnownPlayerNoFlag", units[0].(map[string]any)["name"])
}

func TestReview635_TimelineCombatParityWithStatistics(t *testing.T) {
	a := newAgentHarness(t, "public")
	op := a.store(Operation{Filename: "combat_parity", ConversionStatus: ConversionStatusCompleted})
	control := storage.PlayerControl{
		1: {{Start: 0, End: 4, Player: false}, {Start: 5, End: 20, Player: true}},
		2: {{Start: 10, End: 20, Player: true}},
	}

	a.worker.resolution = &EventResolution{Control: control}
	a.worker.manifest = &storage.Manifest{
		Version: 2, CaptureDelayMs: 1000, EndFrame: 20,
		Entities: []storage.EntityDef{
			{ID: 1, Type: "unit", Name: "Viper", PlayerUID: "76561198000000001", Side: "WEST", IsPlayer: true,
				FramesFired: []storage.FiredFrame{{FrameNum: 2}, {FrameNum: 6}}, HasFramesFired: true},
			{ID: 2, Type: "unit", Name: "Viper", PlayerUID: "76561198000000001", Side: "WEST", IsPlayer: true},
		},
		Events: []storage.Event{
			{FrameNum: 7, Type: "projectile", SourceID: 1, ProjectileHasFireLine: false},
			{FrameNum: 8, Type: "projectile", SourceID: 1, ProjectileHasFireLine: true},
			// Kill between two distinct units owned by the same player (not a self-kill).
			{FrameNum: 12, Type: "killed", SourceID: 2, TargetID: 1, Weapon: "Rifle"},
			// Exact entity self-kill.
			{FrameNum: 15, Type: "killed", SourceID: 2, TargetID: 2, Weapon: "Grenade"},
		},
	}

	status, env := a.call("player_timeline", "", map[string]any{"id": itoa(op.ID), "uid": "76561198000000001"})
	require.Equal(t, http.StatusOK, status)
	totals := roundTrip(t, env.Data).(map[string]any)["totals"].(map[string]any)
	assert.Equal(t, 2.0, totals["shots"], "AI shot excluded, unmatched projectile counted")
	assert.Equal(t, 1.0, totals["kills"], "cross-unit kill credited")
	assert.Equal(t, 1.0, totals["teamKills"], "same-side cross-unit kill")
	assert.Equal(t, 2.0, totals["deaths"], "both cross-unit death and self-kill")
}

func TestReview635_MissionHistoryUsesConsistentDenominatorAndAttribution(t *testing.T) {
	a := newAgentHarness(t, "public")
	a.store(Operation{Filename: "fresh_upload", MissionName: "Fresh Op", Date: "2026-12-01", KillCount: 0, PlayerCount: 0, ConversionStatus: ConversionStatusCompleted})
	sameSide := 1
	a.worker.analysis = &RecordingAnalysis{
		DurationSeconds: 120,
		Combat:          AnalysisCombat{Attribution: AttributionEstimate, Kills: 4, KillsByPlayers: 3, SameSideKills: sameSide},
	}

	status, env := a.call("mission_history", "", map[string]any{"missionName": "Fresh Op"})
	require.Equal(t, http.StatusOK, status)
	data := roundTrip(t, env.Data).(map[string]any)
	run := data["runs"].([]any)[0].(map[string]any)
	assert.Equal(t, 4.0, run["kills"])
	assert.Equal(t, 0.0, run["playerKills"])
	assert.Equal(t, 3.0, run["killsByPlayers"])
	assert.Equal(t, AttributionEstimate, run["attribution"])
	summary := data["summary"].(map[string]any)
	assert.Equal(t, 0.25, summary["friendlyFireRate"])
	assert.Equal(t, AttributionEstimate, summary["attribution"])
}

func TestReview635_AdditionalEdgeCoverage(t *testing.T) {
	// maptoolSubmitError maps ErrShuttingDown to HTTP 503.
	jm := maptool.NewJobManager(t.TempDir(), nil)
	jm.Stop()
	_, err := maptoolSubmitError(jm.Submit("in", "world"))
	var httpErr fuego.HTTPError
	require.ErrorAs(t, err, &httpErr)
	assert.Equal(t, http.StatusServiceUnavailable, httpErr.Status)

	// checkPrecompressArtifacts handles manifest.pb, missing files, and symlinks.
	dir := t.TempDir()
	dbFile := filepath.Join(t.TempDir(), "protected.db")
	require.NoError(t, os.WriteFile(dbFile, []byte("db"), 0o600))
	manifest := filepath.Join(dir, "manifest.pb")
	require.NoError(t, os.WriteFile(manifest, []byte("ok"), 0o644))
	protected := protectedDatabaseFiles(dbFile)
	require.NoError(t, checkPrecompressArtifacts(dir, protected))
	require.NoError(t, os.Remove(manifest))
	if symlinkErr := os.Symlink(dbFile, manifest); symlinkErr == nil {
		assert.Error(t, checkPrecompressArtifacts(dir, protected))
		require.NoError(t, os.Remove(manifest))
		other := filepath.Join(t.TempDir(), "other.pb")
		require.NoError(t, os.WriteFile(other, []byte("ok"), 0o644))
		require.NoError(t, os.Symlink(other, manifest))
		assert.NoError(t, checkPrecompressArtifacts(dir, protected))
	}

	// toolDeleteRecordings reports an invalid filename as not found.
	a := newAgentHarness(t, "public")
	status, env := a.call("delete_recordings", testAdminKey, map[string]any{"filenames": []string{"../escape"}, "dryRun": true})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, []any{"../escape"}, roundTrip(t, env.Data).(map[string]any)["notFound"])

	// An alias that matches nothing is not found either.
	status, env = a.call("delete_recordings", testAdminKey, map[string]any{"filenames": []string{"nothing.json.gz"}, "dryRun": true})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, []any{"nothing.json.gz"}, roundTrip(t, env.Data).(map[string]any)["notFound"])

	// A single alias match resolves to that row.
	only := a.store(Operation{Filename: "solo", Date: "2026-12-01"})
	status, env = a.call("delete_recordings", testAdminKey, map[string]any{"filenames": []string{"solo.json.gz"}, "dryRun": true})
	require.Equal(t, http.StatusOK, status)
	preview := roundTrip(t, env.Data).(map[string]any)["recordings"].([]any)
	require.Len(t, preview, 1)
	assert.Equal(t, float64(only.ID), preview[0].(map[string]any)["recording"].(map[string]any)["id"])

	// cachedRead returns ErrRecordingUnavailable when the row no longer exists.
	_, err = cachedRead(t.Context(), a.h, newRecentCache[string](1), Operation{ID: 9999, Filename: "gone"}, chunksUnread, func(context.Context, Operation) (string, error) {
		return "should-not-run", nil
	})
	assert.ErrorIs(t, err, ErrRecordingUnavailable)

	// recordingGeneration ignores unused .json.gz fallback for protobuf recordings,
	// and hashes JSON fallback for non-protobuf recordings when manifest.pb exists.
	a.write("pb_with_fallback/manifest.pb", "pb-manifest")
	a.write("pb_with_fallback.json.gz", "json-fallback")
	g1, err := recordingGeneration(t.Context(), os.DirFS(a.data), "pb_with_fallback", true, chunksUnread)
	require.NoError(t, err)
	g2, err := recordingGeneration(t.Context(), os.DirFS(a.data), "pb_with_fallback", false, chunksUnread)
	require.NoError(t, err)
	assert.NotEqual(t, g1, g2)

	// toolConvertPending propagates uploadSwapPending errors cleanly.
	a.store(Operation{Filename: "swap_err", ConversionStatus: ConversionStatusPending})
	_, err = a.repo.db.ExecContext(t.Context(), `DROP TABLE upload_swaps`)
	require.NoError(t, err)
	status, _ = a.call("convert_pending", testAdminKey, map[string]any{"limit": 1})
	assert.Equal(t, http.StatusInternalServerError, status)
}
