package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/OCAP2/web/internal/storage"
	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Synthetic credentials of the agent API harness.
const (
	testAdminKey  = "synthetic-admin-key-0001"
	testViewerKey = "synthetic-viewer-key-001"
	testSecret    = "synthetic-test-secret"
	// testSessionSecret signs the harness's login tokens; testSecret is the
	// producer secret and signs none.
	testSessionSecret = "synthetic-session-secret"
)

// wait blocks until every job started so far has finished.
func (j *agentJobs) wait() { j.wg.Wait() }

// fakeRecordingWorker stands in for the conversion worker. block, when set,
// holds ConvertPending and ComputeStatsFor until it is closed.
type fakeRecordingWorker struct {
	mu         sync.Mutex
	analysis   *RecordingAnalysis
	analyzeErr error
	analyzed   int
	convertErr error
	converted  []int64
	onConvert  func(id int64)
	// notPending makes ConvertPending report that another converter took the row.
	notPending bool
	statsErr   error
	reindexed  []int64
	block      chan struct{}

	manifest    *storage.Manifest
	manifestErr error
	manifests   int
	frames      map[uint32][]storage.FrameState
	framesErr   error
	frameCalls  []uint32
	onFrame     func(reads int) // runs while a frame is read

	resolution *EventResolution
	// unsampled makes the position samples unreadable.
	unsampled bool
}

func (f *fakeRecordingWorker) RecordingManifest(ctx context.Context, op Operation) (*storage.Manifest, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.manifests++
	return f.manifest, f.manifestErr
}

func (f *fakeRecordingWorker) NativeManifestAvailable(context.Context, Operation) bool {
	return (f.manifest != nil && f.manifest.Version >= 2) || (f.analysis != nil && f.analysis.Source == "native")
}

func (f *fakeRecordingWorker) FrameStates(ctx context.Context, op Operation, pick func(*storage.Manifest) uint32) (*RecordingFrame, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := errors.Join(f.manifestErr, f.framesErr); err != nil {
		return nil, err
	}
	frame := pick(f.manifest)
	f.frameCalls = append(f.frameCalls, frame)
	if f.onFrame != nil {
		f.onFrame(len(f.frameCalls))
	}
	return &RecordingFrame{Manifest: f.manifest, Frame: frame, States: f.frames[frame]}, nil
}

func (f *fakeRecordingWorker) RecordingTimeline(ctx context.Context, op Operation) (*RecordingTimeline, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.manifests++
	if f.manifestErr != nil {
		return nil, f.manifestErr
	}
	timeline := &RecordingTimeline{Manifest: f.manifest, Resolution: f.resolution}
	if timeline.Resolution == nil && !f.unsampled {
		timeline.Resolution = &EventResolution{}
	}
	return timeline, nil
}

func (f *fakeRecordingWorker) AnalyzeRecording(ctx context.Context, op Operation) (*RecordingAnalysis, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.analyzed++
	return f.analysis, f.analyzeErr
}

func (f *fakeRecordingWorker) ConvertPending(ctx context.Context, id int64, filename string, allowCompletedJSON bool) (bool, error) {
	if f.block != nil {
		<-f.block
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.notPending {
		return false, nil
	}
	f.converted = append(f.converted, id)
	if f.onConvert != nil {
		f.onConvert(id)
	}
	return true, f.convertErr
}

func (f *fakeRecordingWorker) ComputeStatsFor(ctx context.Context, op Operation) error {
	if f.block != nil {
		<-f.block
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reindexed = append(f.reindexed, op.ID)
	return f.statsErr
}

// newTestRepo opens a migrated database in a temporary directory.
func newTestRepo(t *testing.T) *RepoOperation {
	t.Helper()
	repo, err := NewRepoOperation(filepath.Join(t.TempDir(), "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = repo.Close() })
	return repo
}

type agentHarness struct {
	t      *testing.T
	h      *Handler
	srv    *fuego.Server
	repo   *RepoOperation
	data   string
	maps   string
	worker *fakeRecordingWorker
}

// newAgentHarness registers the routes under /ocap in the given auth mode
// with the synthetic API keys and a fake recording worker.
func newAgentHarness(t *testing.T, mode string, opts ...HandlerOption) *agentHarness {
	t.Helper()
	dir := t.TempDir()
	data, maps := filepath.Join(dir, "data"), filepath.Join(dir, "maps")
	for _, d := range []string{data, maps, filepath.Join(dir, "markers"), filepath.Join(dir, "ammo")} {
		require.NoError(t, os.MkdirAll(d, 0o755))
	}
	repo, err := NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = repo.Close() })
	repoMarker, err := NewRepoMarker(filepath.Join(dir, "markers"))
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(filepath.Join(dir, "ammo"))
	require.NoError(t, err)

	setting := Setting{
		PrefixURL: "/ocap", Secret: testSecret, Data: data, Maps: maps,
		Auth: Auth{Mode: mode, SessionTTL: time.Hour, Password: "synthetic-password", SessionSecret: testSessionSecret},
		API:  APIConfig{Enabled: true, AdminKeys: []string{testAdminKey}, ViewerKeys: []string{testViewerKey}},
	}
	worker := &fakeRecordingWorker{}
	srv := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(OpenAPISecuritySchemes))
	h := newHandler(srv, repo, repoMarker, repoAmmo, setting, append([]HandlerOption{WithRecordingWorker(worker)}, opts...)...)
	a := &agentHarness{t: t, h: h, srv: srv, repo: repo, data: data, maps: maps, worker: worker}
	t.Cleanup(func() {
		if h.agentJobs != nil {
			h.agentJobs.wait()
		}
	})
	return a
}

// store saves op and returns it with its id.
func (a *agentHarness) store(op Operation) Operation {
	a.t.Helper()
	require.NoError(a.t, a.repo.Store(a.t.Context(), &op))
	return op
}

func (a *agentHarness) write(name, content string) {
	a.t.Helper()
	path := filepath.Join(a.data, name)
	require.NoError(a.t, os.MkdirAll(filepath.Dir(path), 0o755))
	require.NoError(a.t, os.WriteFile(path, []byte(content), 0o644))
}

func (a *agentHarness) serve(method, path, key, body string) *httptest.ResponseRecorder {
	a.t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	rec := httptest.NewRecorder()
	a.srv.Mux.ServeHTTP(rec, req)
	return rec
}

// envelope is an agent API answer as a client decodes it.
type envelope struct {
	Tool    string          `json:"tool"`
	OK      bool            `json:"ok"`
	Summary string          `json:"summary"`
	Data    json.RawMessage `json:"data"`
	Next    []agentNext     `json:"next"`
	Error   *agentError     `json:"error"`
}

func decodeEnvelope(t *testing.T, rec *httptest.ResponseRecorder) envelope {
	t.Helper()
	var env envelope
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &env), rec.Body.String())
	return env
}

// call POSTs args to a tool and returns the status and envelope.
func (a *agentHarness) call(tool, key string, args map[string]any) (int, envelope) {
	a.t.Helper()
	body, err := json.Marshal(args)
	require.NoError(a.t, err)
	rec := a.serve(http.MethodPost, "/ocap"+agentBasePath+"/tools/"+tool, key, string(body))
	return rec.Code, decodeEnvelope(a.t, rec)
}

// get calls a tool with GET and a query string.
func (a *agentHarness) get(tool, query, key string) (int, envelope) {
	a.t.Helper()
	rec := a.serve(http.MethodGet, "/ocap"+agentBasePath+"/tools/"+tool+query, key, "")
	return rec.Code, decodeEnvelope(a.t, rec)
}

// data decodes an envelope's data into v.
func data[T any](t *testing.T, env envelope) T {
	t.Helper()
	var v T
	require.NoError(t, json.Unmarshal(env.Data, &v), string(env.Data))
	return v
}

// breakQueries runs statements, such as temporary views shadowing a table,
// on the repository's only connection, so later queries fail as a damaged
// database makes them.
func breakQueries(t *testing.T, repo *RepoOperation, statements ...string) {
	t.Helper()
	repo.db.SetMaxOpenConns(1)
	conn, err := repo.db.Conn(t.Context())
	require.NoError(t, err)
	defer conn.Close()
	for _, statement := range statements {
		_, err := conn.ExecContext(t.Context(), statement)
		require.NoError(t, err)
	}
}

func TestAgentIndexDescribesToolsAndAuthentication(t *testing.T) {
	a := newAgentHarness(t, "password")

	rec := a.serve(http.MethodGet, "/ocap"+agentBasePath, "", "")
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, "application/json; charset=utf-8", rec.Header().Get("Content-Type"))
	assert.Equal(t, "no-store", rec.Header().Get("Cache-Control"))
	var index agentIndex
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &index))
	assert.Equal(t, agentAPIVersion, index.Version)
	assert.Equal(t, "password", index.Authentication.Mode)
	assert.Equal(t, "none", index.Authentication.YourRole)
	assert.Contains(t, index.Authentication.HowTo, "Viewer tools need a viewer or admin API key")
	assert.Equal(t, "http://example.com/ocap/api/v1/agent", index.Endpoints.Index)
	assert.Equal(t, "http://example.com/ocap/api/v1/agent/call", index.Endpoints.Call)
	assert.Equal(t, "http://example.com/ocap/llms.txt", index.Endpoints.LLMsTxt)
	assert.Equal(t, "http://example.com/swagger/openapi.json", index.Endpoints.OpenAPI)
	assert.Equal(t, agentConventions, index.Conventions)

	byName := map[string]agentToolInfo{}
	for _, tool := range index.Tools {
		byName[tool.Name] = tool
	}
	assert.Len(t, byName, len(index.Tools), "tool names are unique")
	for _, name := range []string{"server_overview", "whoami", "search_recordings", "get_recording", "lookup_recordings",
		"analyze_recording", "recording_statistics", "download_recording", "search_players", "player_profile",
		"player_leaderboard", "archive_statistics", "list_worlds", "server_status", "conversion_status",
		"convert_recording", "convert_pending", "set_storage_format", "reindex_recording", "edit_recording",
		"delete_recordings", "precompress", "maptool_status", "list_jobs"} {
		assert.Contains(t, byName, name)
	}
	search := byName["search_recordings"]
	assert.Equal(t, []string{http.MethodGet, http.MethodPost}, search.Methods)
	assert.Equal(t, "http://example.com/ocap/api/v1/agent/tools/search_recordings", search.URL)
	assert.Equal(t, roleViewer, search.Access)
	assert.NotEmpty(t, search.Example)
	properties := search.InputSchema["properties"].(map[string]any)
	limit := properties["limit"].(map[string]any)
	assert.Equal(t, "integer", limit["type"])
	assert.EqualValues(t, 1, limit["minimum"])
	assert.EqualValues(t, maxAgentRecordings, limit["maximum"])
	assert.EqualValues(t, defaultAgentRecordings, limit["default"])
	assert.Equal(t, []any{"date", "name", "duration", "id"}, properties["sort"].(map[string]any)["enum"])
	assert.Equal(t, map[string]any{"type": "string"}, properties["world"].(map[string]any)["items"])
	assert.Equal(t, false, search.InputSchema["additionalProperties"])

	analyze := byName["analyze_recording"]
	assert.Equal(t, []any{"id"}, analyze.InputSchema["required"])
	sections := analyze.InputSchema["properties"].(map[string]any)["sections"].(map[string]any)
	assert.Equal(t, "array", sections["type"])
	assert.Len(t, sections["items"].(map[string]any)["enum"], len(analysisSections))

	convert := byName["convert_recording"]
	assert.Equal(t, []string{http.MethodPost}, convert.Methods)
	assert.True(t, convert.Mutates)
	assert.Equal(t, roleAdmin, convert.Access)

	rec = a.serve(http.MethodGet, "/ocap"+agentBasePath, testAdminKey, "")
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &index))
	assert.Equal(t, roleAdmin, index.Authentication.YourRole)

	rec = a.serve(http.MethodGet, "/ocap"+agentBasePath+"/tools", "", "")
	require.Equal(t, http.StatusOK, rec.Code)
	var list struct {
		Tools []agentToolInfo `json:"tools"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &list))
	assert.Len(t, list.Tools, len(index.Tools))

	public := newAgentHarness(t, "public")
	rec = public.serve(http.MethodGet, "/ocap"+agentBasePath, "", "")
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &index))
	assert.Equal(t, roleViewer, index.Authentication.YourRole)
	assert.Contains(t, index.Authentication.HowTo, "open to everyone in the public auth mode")
}

func TestAgentGuideIsGeneratedFromTheCatalog(t *testing.T) {
	a := newAgentHarness(t, "password")
	for _, path := range []string{"/ocap/llms.txt", "/ocap" + agentBasePath + "/guide"} {
		rec := a.serve(http.MethodGet, path, "", "")
		require.Equal(t, http.StatusOK, rec.Code, path)
		assert.Equal(t, "text/markdown; charset=utf-8", rec.Header().Get("Content-Type"))
		guide := rec.Body.String()
		assert.True(t, strings.HasPrefix(guide, "# OCAP2 Web agent API\n"))
		for _, want := range []string{
			"This server's auth mode is `password`.",
			"## Viewer tools", "## Admin tools",
			"### server_overview\n\n",
			"GET or POST `http://example.com/ocap/api/v1/agent/tools/search_recordings`",
			"POST `http://example.com/ocap/api/v1/agent/tools/convert_recording`",
			"- `id` (string; required): Recording id",
			"- `limit` (integer; default 20; 1 to 100): Recordings per page",
			"- `world` (list): Recorded on one of these worlds",
			"- `format` (string; required; one of json, protobuf): Storage format",
			"POST /api/v1/operations/add",
		} {
			assert.Contains(t, guide, want, path)
		}
	}
}

func TestAgentAPIDisabledRegistersNoRoutes(t *testing.T) {
	a := newAgentHarness(t, "public", func(h *Handler) { h.setting.API.Enabled = false })
	assert.Nil(t, a.h.agentToolSet)
	for _, path := range []string{"/ocap" + agentBasePath, "/ocap/llms.txt", "/ocap" + agentBasePath + "/tools/whoami"} {
		assert.Equal(t, http.StatusNotFound, a.serve(http.MethodGet, path, "", "").Code, path)
	}
}

func TestAgentRoutingErrors(t *testing.T) {
	a := newAgentHarness(t, "public")

	for _, method := range []string{http.MethodGet, http.MethodPost} {
		rec := a.serve(method, "/ocap"+agentBasePath+"/tools/no_such_tool", "", "")
		require.Equal(t, http.StatusNotFound, rec.Code)
		env := decodeEnvelope(t, rec)
		assert.False(t, env.OK)
		assert.Equal(t, "no_such_tool", env.Tool)
		assert.Equal(t, "unknown_tool", env.Error.Code)
		assert.Contains(t, env.Error.Hint, "server_overview")
	}

	status, env := a.get("convert_recording", "?id=1", testAdminKey)
	assert.Equal(t, http.StatusMethodNotAllowed, status)
	assert.Equal(t, "method_not_allowed", env.Error.Code)

	callPath := "/ocap" + agentBasePath + "/call"
	rec := a.serve(http.MethodPost, callPath, "", "{not json")
	assert.Equal(t, http.StatusBadRequest, rec.Code)
	assert.Equal(t, "invalid_json", decodeEnvelope(t, rec).Error.Code)

	rec = a.serve(http.MethodPost, callPath, "", `{"tool": "no_such_tool"}`)
	assert.Equal(t, http.StatusNotFound, rec.Code)
	assert.Equal(t, "unknown_tool", decodeEnvelope(t, rec).Error.Code)

	rec = a.serve(http.MethodPost, callPath, "", `{"tool": "whoami"}`)
	require.Equal(t, http.StatusOK, rec.Code)
	env = decodeEnvelope(t, rec)
	assert.True(t, env.OK)
	assert.Equal(t, "whoami", env.Tool)

	rec = a.serve(http.MethodPost, callPath, "", `{"tool": "get_recording", "arguments": {"id": "missing"}}`)
	assert.Equal(t, http.StatusNotFound, rec.Code)
	assert.Equal(t, "not_found", decodeEnvelope(t, rec).Error.Code)

	toolPath := "/ocap" + agentBasePath + "/tools/whoami"
	for _, body := range []string{"{not json", "[1]"} {
		rec = a.serve(http.MethodPost, toolPath, "", body)
		assert.Equal(t, http.StatusBadRequest, rec.Code, body)
		assert.Equal(t, "invalid_json", decodeEnvelope(t, rec).Error.Code)
	}
	for _, body := range []string{"", "  ", "null"} {
		rec = a.serve(http.MethodPost, toolPath, "", body)
		assert.Equal(t, http.StatusOK, rec.Code, body)
	}
	rec = a.serve(http.MethodPost, toolPath, "", `{"pad": "`+strings.Repeat("x", maxAgentBody)+`"}`)
	assert.Equal(t, http.StatusRequestEntityTooLarge, rec.Code)
	assert.Equal(t, "body_too_large", decodeEnvelope(t, rec).Error.Code)

	status, env = a.call("whoami", "", map[string]any{"unexpected": 1})
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "unknown_argument", env.Error.Code)
	assert.Equal(t, "whoami takes no parameters", env.Error.Hint)
}

// The producer secret uploads and streams recordings and nothing else: a
// login token it signs, or the secret itself as a key, authorizes no admin
// route, so it can neither issue a managed key nor call an admin tool.
func TestProducerSecretAuthorizesNoAdminOperation(t *testing.T) {
	a := newAgentHarness(t, "password")
	forged, err := NewJWTManager(testSecret, time.Hour).Create("producer", WithRole(roleAdmin))
	require.NoError(t, err)
	for _, credential := range []string{forged, testSecret} {
		rec := a.serve(http.MethodPost, "/ocap/api/v1/admin/api-keys", credential, `{"name":"durable","role":"admin"}`)
		assert.Equal(t, http.StatusUnauthorized, rec.Code, rec.Body.String())
		status, env := a.call("server_status", credential, nil)
		assert.Equal(t, http.StatusUnauthorized, status, env.Error)
	}
	keys, err := a.h.apiKeys.list(t.Context())
	require.NoError(t, err)
	assert.Empty(t, keys, "no key was issued")

	// Without a configured session secret the server signs with a key it
	// generates and keeps: sessions survive a restart, and it is not the
	// producer secret.
	key, err := a.repo.SessionKey(t.Context())
	require.NoError(t, err)
	assert.Len(t, key, 32)
	again, err := a.repo.SessionKey(t.Context())
	require.NoError(t, err)
	assert.Equal(t, key, again)
	assert.Equal(t, key, sessionSigningKey(a.repo, ""))
	assert.Equal(t, []byte("configured"), sessionSigningKey(a.repo, "configured"))
	assert.Len(t, sessionSigningKey(nil, ""), 32, "without a database, a key for this process")
	broken := newTestRepo(t)
	breakQueries(t, broken, `DROP TABLE server_secrets`)
	assert.Len(t, sessionSigningKey(broken, ""), 32, "an unreadable key falls back to one for this process")
}

func TestAgentToolsCheckTheRole(t *testing.T) {
	a := newAgentHarness(t, "password")
	jwt := NewJWTManager(testSessionSecret, time.Hour)
	viewerToken, err := jwt.Create("synthetic-viewer", WithRole(roleViewer))
	require.NoError(t, err)
	adminToken, err := jwt.Create("synthetic-admin", WithRole(roleAdmin))
	require.NoError(t, err)

	status, env := a.call("whoami", "", nil)
	assert.Equal(t, http.StatusUnauthorized, status)
	assert.Equal(t, "unauthorized", env.Error.Code)
	assert.Contains(t, env.Error.Hint, "API key")

	status, _ = a.call("whoami", "not-a-configured-key", nil)
	assert.Equal(t, http.StatusUnauthorized, status)

	for _, key := range []string{testViewerKey, viewerToken} {
		status, env = a.call("whoami", key, nil)
		require.Equal(t, http.StatusOK, status)
		who := data[map[string]any](t, env)
		assert.Equal(t, roleViewer, who["role"])
		assert.NotContains(t, who["tools"], "server_status")
		assert.Contains(t, who["tools"], "search_recordings")

		status, env = a.call("server_status", key, nil)
		assert.Equal(t, http.StatusForbidden, status)
		assert.Equal(t, "forbidden", env.Error.Code)
		assert.Contains(t, env.Error.Message, "acts as viewer")
	}

	for _, key := range []string{testAdminKey, adminToken} {
		status, env = a.call("whoami", key, nil)
		require.Equal(t, http.StatusOK, status)
		assert.Contains(t, data[map[string]any](t, env)["tools"], "server_status")
		status, _ = a.call("server_status", key, nil)
		assert.Equal(t, http.StatusOK, status)
	}

	req := httptest.NewRequest(http.MethodGet, "/ocap"+agentBasePath+"/tools/server_status", nil)
	req.Header.Set(apiKeyHeader, testAdminKey)
	rec := httptest.NewRecorder()
	a.srv.Mux.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusOK, rec.Code)
}

func TestAgentInternalErrorsHideTheCause(t *testing.T) {
	a := newAgentHarness(t, "public")
	require.NoError(t, a.repo.Close())
	status, env := a.call("server_overview", "", nil)
	assert.Equal(t, http.StatusInternalServerError, status)
	assert.Equal(t, "internal_error", env.Error.Code)
	assert.NotContains(t, env.Error.Message, "sql")
}

func TestNormalizeArguments(t *testing.T) {
	tool := &agentTool{Name: "sample", Params: []agentParam{
		{Name: "s", Type: paramString, Enum: []string{"a", "b"}},
		{Name: "n", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(5), Default: 2},
		{Name: "b", Type: paramBoolean},
		{Name: "l", Type: paramArray, Enum: []string{"x", "y", "1"}},
		{Name: "r", Type: paramString, Required: true},
	}}
	ok := func(raw map[string]any) map[string]any {
		t.Helper()
		args, err := normalizeArguments(tool, raw)
		require.Nil(t, err)
		return args
	}
	fails := func(raw map[string]any, code, message string) {
		t.Helper()
		_, err := normalizeArguments(tool, raw)
		require.NotNil(t, err, raw)
		assert.Equal(t, http.StatusBadRequest, err.Status)
		assert.Equal(t, code, err.Code)
		assert.Contains(t, err.Message, message)
	}

	assert.Equal(t, map[string]any{"n": 2, "r": "value"}, ok(map[string]any{"r": " value ", "s": ""}))
	assert.Equal(t, map[string]any{"n": 3, "r": "3", "s": "a", "b": true, "l": []string{"x", "y"}},
		ok(map[string]any{"r": 3.0, "n": "3", "s": "a", "b": "yes", "l": "x, y,"}))
	assert.Equal(t, []string{"x", "y", "x"}, ok(map[string]any{"r": "v", "l": []string{"x,y", "x"}})["l"])
	assert.Equal(t, []string{"x", "1"}, ok(map[string]any{"r": "v", "l": []any{"x", 1.0}})["l"])
	assert.Equal(t, []string{"1"}, ok(map[string]any{"r": "v", "l": 1.0})["l"])
	assert.Equal(t, 4, ok(map[string]any{"r": "v", "n": 4.0})["n"])
	for raw, want := range map[string]bool{"true": true, "1": true, "YES": true, "false": false, "0": false, "no": false} {
		assert.Equal(t, want, ok(map[string]any{"r": "v", "b": raw})["b"], raw)
	}
	assert.Equal(t, false, ok(map[string]any{"r": "v", "b": false})["b"])

	fails(map[string]any{"r": "v", "extra": 1}, "unknown_argument", `"extra"`)
	fails(map[string]any{}, "missing_argument", `"r" is required`)
	fails(map[string]any{"r": nil}, "missing_argument", `"r" is required`)
	fails(map[string]any{"r": "v", "s": "c"}, "invalid_argument", "must be one of a, b")
	fails(map[string]any{"r": true}, "invalid_argument", "must be a string")
	fails(map[string]any{"r": "v", "n": "three"}, "invalid_argument", "whole number")
	fails(map[string]any{"r": "v", "n": "99999999999"}, "invalid_argument", "whole number")
	fails(map[string]any{"r": "v", "n": 1.5}, "invalid_argument", "whole number")
	fails(map[string]any{"r": "v", "n": 1e12}, "invalid_argument", "whole number")
	fails(map[string]any{"r": "v", "n": true}, "invalid_argument", "whole number")
	fails(map[string]any{"r": "v", "n": 0.0}, "invalid_argument", "at least 1")
	fails(map[string]any{"r": "v", "n": 6.0}, "invalid_argument", "at most 5")
	fails(map[string]any{"r": "v", "b": "maybe"}, "invalid_argument", "true or false")
	fails(map[string]any{"r": "v", "b": 1.0}, "invalid_argument", "true or false")
	fails(map[string]any{"r": "v", "l": "z"}, "invalid_argument", "must be one of")
	fails(map[string]any{"r": "v", "l": []any{true}}, "invalid_argument", "list of strings")
	fails(map[string]any{"r": "v", "l": map[string]any{}}, "invalid_argument", "list of strings")
}

func TestQueryOptionDocumentsEachType(t *testing.T) {
	for _, p := range []agentParam{
		{Name: "s", Type: paramString, Required: true},
		{Name: "n", Type: paramInteger},
		{Name: "b", Type: paramBoolean},
		{Name: "l", Type: paramArray},
	} {
		assert.NotNil(t, queryOption(p), p.Type)
	}
}

func TestAgentHelpers(t *testing.T) {
	assert.Equal(t, "none", roleName(roleNone))
	assert.Equal(t, roleAdmin, roleName(roleAdmin))
	assert.Equal(t, "45s", formatDuration(44.6))
	assert.Equal(t, "12m 03s", formatDuration(723))
	assert.Equal(t, "1h 05m", formatDuration(3900))
	assert.Equal(t, "0s", formatDuration(0))
	assert.Equal(t, map[string]any{"uid": "u"}, playerRef("u", "name"))
	assert.Equal(t, map[string]any{"name": "name"}, playerRef("", "name"))

	var h Handler
	assert.Equal(t, recordingFiles{}, h.recordingFiles(".."))
	h.setting.Data = t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(h.setting.Data, "plain.json"), []byte("{}"), 0o644))
	assert.Equal(t, recordingFiles{JSON: true}, h.recordingFiles("plain"))

	assert.Equal(t, "no such tool", agentErrorf(http.StatusNotFound, "unknown_tool", "", "no such %s", "tool").Error())
	assert.Equal(t, map[string]any{"id": "1", "sections": []string{"summary", "fps"}},
		queryArguments(url.Values{"id": {"1"}, "sections": {"summary", "fps"}}))
}

func TestAgentFromFuegoKeepsStatusAndDetail(t *testing.T) {
	for _, test := range []struct {
		err          error
		status       int
		code, detail string
	}{
		{fuego.BadRequestError{Detail: "bad id"}, http.StatusBadRequest, "invalid_argument", "bad id"},
		{fuego.NotFoundError{Detail: "recording not found"}, http.StatusNotFound, "not_found", "recording not found"},
		{fuego.ConflictError{Detail: "pending upload"}, http.StatusConflict, "conflict", "pending upload"},
	} {
		var aerr *agentError
		require.ErrorAs(t, agentFromFuego(test.err), &aerr)
		assert.Equal(t, test.status, aerr.Status)
		assert.Equal(t, test.code, aerr.Code)
		assert.Equal(t, test.detail, aerr.Message)
	}
	var aerr *agentError
	require.ErrorAs(t, agentFromFuego(fuego.ConflictError{Title: "Conflict"}), &aerr)
	assert.NotEmpty(t, aerr.Message, "without a detail the error text is kept")

	internal := fuego.InternalServerError{Detail: "boom"}
	assert.Equal(t, error(internal), agentFromFuego(internal))
	plain := os.ErrPermission
	assert.Equal(t, plain, agentFromFuego(plain))
}

func TestCompleteMutationBodyRequired(t *testing.T) {
	a := newAgentHarness(t, "public")
	op := a.store(Operation{Filename: "mission", MissionName: "Synthetic", Date: "2026-01-01"})
	a.write("mission.json", "original")
	call := `{"tool":"delete_recordings","arguments":{"ids":["` + idOf(op) + `"],"dryRun":false}}`
	for _, suffix := range []string{"{}", "!", strings.Repeat(" ", maxAgentBody)} {
		rec := a.serve(http.MethodPost, "/ocap"+agentBasePath+"/call", testAdminKey, call+suffix)
		if len(suffix) >= maxAgentBody {
			assert.Equal(t, 413, rec.Code)
			assert.Contains(t, rec.Body.String(), "body_too_large")
		} else {
			assert.Equal(t, 400, rec.Code)
		}
		_, err := a.repo.GetByID(t.Context(), idOf(op))
		require.NoError(t, err)
		assert.FileExists(t, filepath.Join(a.data, "mission.json"))
		rec = a.serve(http.MethodPost, "/ocap/api/v1/admin/api-keys", testAdminKey, `{"name":"synthetic","role":"viewer"}`+suffix)
		assert.Equal(t, 400, rec.Code)
		keys, err := a.h.apiKeys.list(t.Context())
		require.NoError(t, err)
		assert.Empty(t, keys)
	}
}
