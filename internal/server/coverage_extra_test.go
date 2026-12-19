package server

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"io"
	"io/fs"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/extension/v5/pkg/streaming"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/maptool"
	"github.com/OCAP2/web/internal/testfs"
	"github.com/go-fuego/fuego"
	"github.com/gorilla/websocket"
	"github.com/spf13/viper"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type mockHijacker struct {
	*httptest.ResponseRecorder
	err error
}

func (m *mockHijacker) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return nil, nil, m.err
}

func TestAccessLogWriter_HijackAndUnwrap(t *testing.T) {
	// Non-hijacker
	rec := httptest.NewRecorder()
	w1 := &accessLogWriter{ResponseWriter: rec}
	_, _, err := w1.Hijack()
	assert.ErrorIs(t, err, http.ErrNotSupported)
	assert.Equal(t, rec, w1.Unwrap())

	// Hijacker succeeds -> statusCode returns 101 Switching Protocols
	w2 := &accessLogWriter{ResponseWriter: &mockHijacker{ResponseRecorder: httptest.NewRecorder()}}
	_, _, err = w2.Hijack()
	assert.NoError(t, err)
	assert.True(t, w2.hijacked)
	assert.Equal(t, http.StatusSwitchingProtocols, w2.statusCode())

	// Hijacker fails -> hijacked remains false
	w3 := &accessLogWriter{ResponseWriter: &mockHijacker{ResponseRecorder: httptest.NewRecorder(), err: errors.New("hijack fail")}}
	_, _, err = w3.Hijack()
	assert.Error(t, err)
	assert.False(t, w3.hijacked)
}

func TestBlacklist_ScanError(t *testing.T) {
	repo, err := NewRepoOperation(filepath.Join(t.TempDir(), "test.db"))
	require.NoError(t, err)
	defer repo.Close()

	// Insert non-integer string into player_entity_id (SQLite dynamic typing allows it)
	_, err = repo.db.Exec(`INSERT INTO marker_blacklist (operation_id, player_entity_id) VALUES (1, 'not_an_int')`)
	require.NoError(t, err)
	_, err = repo.GetBlacklist(context.Background(), 1)
	assert.Error(t, err)
}

func TestEncoding_ExtraBranches(t *testing.T) {
	got := acceptedEncodings(", ;q=1, zstd")
	assert.Equal(t, map[string]float64{"zstd": 1}, got)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Accept-Encoding", "zstd")
	assert.False(t, databaseFiles(nil).servePrecompressed(rec, req, filepath.Join(t.TempDir(), "missing.pb"), "application/octet-stream"))
}

func TestRealIP_RemoteAddrWithoutPort(t *testing.T) {
	res, err := ParseTrustedProxies([]string{"10.0.0.0/8"})
	require.NoError(t, err)
	r := clientIPResolver{trusted: res, headers: []string{"X-Forwarded-For"}}
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "10.0.0.5"
	req.Header.Set("X-Forwarded-For", "198.51.100.42")
	ip, ok := r.clientIP(req)
	assert.True(t, ok)
	assert.Equal(t, "198.51.100.42", ip)
}

func TestMarker_ScanColorVirtual(t *testing.T) {
	c, err := (&RepoMarker{}).scanColor("virtual")
	require.NoError(t, err)
	assert.Equal(t, color.RGBA{201, 162, 39, 255}, c)
}

func TestSetting_ErrorBranches(t *testing.T) {
	t.Cleanup(viper.Reset)

	// 1. Corrupt setting.json -> viper.ReadInConfig error
	dir1 := t.TempDir()
	t.Chdir(dir1)
	require.NoError(t, os.WriteFile(filepath.Join(dir1, "setting.json"), []byte("{not-json"), 0644))
	viper.Reset()
	_, err := NewSetting()
	assert.Error(t, err)

	// 2. OCAP_DATA is an existing file -> MkdirAll(Data) error
	dir2 := t.TempDir()
	t.Chdir(dir2)
	viper.Reset()
	fileA := filepath.Join(dir2, "fileA")
	require.NoError(t, os.WriteFile(fileA, []byte("x"), 0644))
	t.Setenv("OCAP_SECRET", "my-secret")
	t.Setenv("OCAP_DATA", fileA)
	_, err = NewSetting()
	assert.ErrorContains(t, err, "create data directory")

	// 3. OCAP_DB parent is an existing file -> MkdirAll(filepath.Dir(DB)) error
	t.Setenv("OCAP_DATA", filepath.Join(dir2, "data"))
	t.Setenv("OCAP_DB", filepath.Join(fileA, "data.db"))
	_, err = NewSetting()
	assert.ErrorContains(t, err, "create database directory")

	// 4. OCAP_MAPS is an existing file -> MkdirAll(Maps) error
	t.Setenv("OCAP_DB", filepath.Join(dir2, "data.db"))
	t.Setenv("OCAP_MAPS", fileA)
	_, err = NewSetting()
	assert.ErrorContains(t, err, "create maps directory")

	// 5. OCAP_TMP is an existing file -> MkdirAll(Tmp) error
	t.Setenv("OCAP_MAPS", filepath.Join(dir2, "maps"))
	t.Setenv("OCAP_TMP", fileA)
	_, err = NewSetting()
	assert.ErrorContains(t, err, "create tmp directory")
}

func TestHandlerAdmin_RetryV2AndDeleteLocked(t *testing.T) {
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	require.NoError(t, os.MkdirAll(dataDir, 0755))

	repoOp, err := NewRepoOperationWithDataDir(filepath.Join(dir, "test.db"), dataDir)
	require.NoError(t, err)
	defer repoOp.Close()

	markersDir := filepath.Join(dir, "markers")
	ammoDir := filepath.Join(dir, "ammo")
	require.NoError(t, os.MkdirAll(markersDir, 0755))
	require.NoError(t, os.MkdirAll(ammoDir, 0755))
	repoMarker, err := NewRepoMarker(markersDir)
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(ammoDir)
	require.NoError(t, err)

	setting := Setting{Secret: "test-secret", Data: dataDir, Auth: Auth{Mode: "public", SessionTTL: time.Hour, SessionSecret: testSessionSecret}}
	s := fuego.NewServer(fuego.WithSecurity(OpenAPISecuritySchemes))
	NewHandler(s, repoOp, repoMarker, repoAmmo, setting)

	// Store failed v2 operation
	op := &Operation{
		WorldName:        "altis",
		MissionName:      "V2Fail",
		Filename:         "v2fail",
		Date:             "2026-01-01",
		ConversionStatus: ConversionStatusFailed,
	}
	require.NoError(t, repoOp.Store(context.Background(), op))
	require.NoError(t, os.MkdirAll(filepath.Join(dataDir, "v2fail"), 0755))
	require.NoError(t, os.WriteFile(filepath.Join(dataDir, "v2fail", "manifest.pb"), []byte{0x08, 0x02}, 0644))

	jwtMgr := NewJWTManager(setting.Auth.SessionSecret, time.Hour)
	token, err := jwtMgr.Create("76561198000000000", WithRole("admin"))
	require.NoError(t, err)

	req := httptest.NewRequest(http.MethodPost, "/api/v1/operations/1/retry", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	s.Mux.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusConflict, rec.Code)

	assert.NotPanics(t, func() {
		removeRecordingArtifacts(testfs.InvalidPath(t), "recording")
	})
}

func TestHandlerMapTool_ExtraBranches(t *testing.T) {
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	mapsDir := filepath.Join(dir, "maps")
	markersDir := filepath.Join(dir, "markers")
	ammoDir := filepath.Join(dir, "ammo")
	for _, p := range []string{dataDir, mapsDir, markersDir, ammoDir} {
		require.NoError(t, os.MkdirAll(p, 0755))
	}
	repoOp, err := NewRepoOperationWithDataDir(filepath.Join(dir, "test.db"), dataDir)
	require.NoError(t, err)
	defer repoOp.Close()
	repoMarker, err := NewRepoMarker(markersDir)
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(ammoDir)
	require.NoError(t, err)

	jm := maptool.NewJobManager(mapsDir, func() *maptool.Pipeline { return &maptool.Pipeline{} })
	setting := Setting{
		Secret: "test-secret",
		Data:   dataDir,
		Maps:   mapsDir,
		Auth:   Auth{Mode: "steam", SessionTTL: time.Hour, SessionSecret: testSessionSecret},
	}
	s := fuego.NewServer(fuego.WithSecurity(OpenAPISecuritySchemes))
	NewHandler(s, repoOp, repoMarker, repoAmmo, setting, WithMapTool(jm, nil, mapsDir))

	jwtMgr := NewJWTManager(setting.Auth.SessionSecret, time.Hour)
	token, err := jwtMgr.Create("76561198000000000", WithRole("admin"))
	require.NoError(t, err)

	// 1. ParseMultipartForm error (not multipart)
	req1 := httptest.NewRequest(http.MethodPost, "/api/v1/maptool/maps/import", bytes.NewBufferString("not-multipart"))
	req1.Header.Set("Authorization", "Bearer "+token)
	rec1 := httptest.NewRecorder()
	s.Mux.ServeHTTP(rec1, req1)
	assert.Equal(t, http.StatusBadRequest, rec1.Code)

	// 2. Invalid grad_meh meta.json in zip
	var zipBuf bytes.Buffer
	zw := zip.NewWriter(&zipBuf)
	for _, entry := range []struct{ name, body string }{
		{"altis/meta.json", "{bad"},
		{"altis/sat/0.png", "png"},
	} {
		w, err := zw.Create(entry.name)
		require.NoError(t, err)
		_, err = w.Write([]byte(entry.body))
		require.NoError(t, err)
	}
	require.NoError(t, zw.Close())

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, err := mw.CreateFormFile("file", "altis.zip")
	require.NoError(t, err)
	_, err = io.Copy(fw, &zipBuf)
	require.NoError(t, err)
	require.NoError(t, mw.Close())

	req2 := httptest.NewRequest(http.MethodPost, "/api/v1/maptool/maps/import", &body)
	req2.Header.Set("Authorization", "Bearer "+token)
	req2.Header.Set("Content-Type", mw.FormDataContentType())
	rec2 := httptest.NewRecorder()
	s.Mux.ServeHTTP(rec2, req2)
	assert.Equal(t, http.StatusBadRequest, rec2.Code)
}

type failingStatsComputer struct {
	err error
}

func (f *failingStatsComputer) ComputeStatsFor(context.Context, Operation) error {
	return f.err
}

type badReadFS struct {
	fstest.MapFS
}

func (b badReadFS) Open(name string) (fs.File, error) {
	if name == "bad.txt" {
		return nil, errors.New("open error")
	}
	return b.MapFS.Open(name)
}

func (b badReadFS) ReadFile(name string) ([]byte, error) {
	if name == "bad.txt" {
		return nil, errors.New("read error")
	}
	return b.MapFS.ReadFile(name)
}

func TestHandler_ExtraBranches(t *testing.T) {
	assert.True(t, isValidOperationDate("2026-01-02"))
	assert.False(t, isValidOperationDate("not-a-date"))

	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	markersDir := filepath.Join(dir, "markers")
	ammoDir := filepath.Join(dir, "ammo")
	for _, p := range []string{dataDir, markersDir, ammoDir} {
		require.NoError(t, os.MkdirAll(p, 0755))
	}
	repoOp, err := NewRepoOperationWithDataDir(filepath.Join(dir, "test.db"), dataDir)
	require.NoError(t, err)
	defer repoOp.Close()

	// Invalid PNG marker -> GetMarker returns 500
	require.NoError(t, os.WriteFile(filepath.Join(markersDir, "corrupt.png"), []byte("not-a-png"), 0644))
	repoMarker, err := NewRepoMarker(markersDir)
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(ammoDir)
	require.NoError(t, err)

	setting := Setting{Secret: "test-secret", Data: dataDir, Auth: Auth{Mode: "public", SessionTTL: time.Hour}}
	s := fuego.NewServer(fuego.WithSecurity(OpenAPISecuritySchemes))
	doneStats := make(chan struct{}, 1)
	statsComp := &struct{ StatsComputer }{
		StatsComputer: &failingStatsComputer{err: errors.New("stats boom")},
	}
	_ = statsComp
	_ = doneStats

	badFS := badReadFS{MapFS: fstest.MapFS{
		"index.html": {Data: []byte("<html></html>")},
		"bad.txt":    {Data: []byte("x")},
	}}
	NewHandler(s, repoOp, repoMarker, repoAmmo, setting,
		WithStatsComputer(&failingStatsComputer{err: errors.New("stats boom")}),
		WithStaticFS(badFS),
	)

	// Marker 500 on corrupt PNG
	reqM := httptest.NewRequest(http.MethodGet, "/images/markers/corrupt/blufor", nil)
	recM := httptest.NewRecorder()
	s.Mux.ServeHTTP(recM, reqM)
	assert.Equal(t, http.StatusInternalServerError, recM.Code)

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	_ = mw.WriteField("secret", "test-secret")
	_ = mw.WriteField("worldName", "altis")
	_ = mw.WriteField("missionName", "Upload Test")
	_ = mw.WriteField("missionDuration", "60")
	_ = mw.WriteField("filename", "upload_test")
	fw, err := mw.CreateFormFile("file", "upload_test.json")
	require.NoError(t, err)
	_, err = fw.Write([]byte(`{"worldName":"altis","missionName":"Upload Test","endFrame":1,"captureDelay":1,"entities":[],"events":[]}`))
	require.NoError(t, err)
	require.NoError(t, mw.Close())

	reqU := httptest.NewRequest(http.MethodPost, "/api/v1/operations/add", &body)
	reqU.Header.Set("Content-Type", mw.FormDataContentType())
	recU := httptest.NewRecorder()
	s.Mux.ServeHTTP(recU, reqU)
	assert.Equal(t, http.StatusOK, recU.Code)
}

func TestHandlerStream_ExtraBranches(t *testing.T) {
	dir := t.TempDir()
	repoOp, err := NewRepoOperationWithDataDir(filepath.Join(dir, "test.db"), dir)
	require.NoError(t, err)

	//Nil repoOperation branches
	hNil := &Handler{setting: Setting{Data: dir}}
	assert.NoError(t, hNil.removeUnendedSegments(context.Background(), "m1", 0))
	assert.False(t, hNil.streamEnded("m1"))

	// Closed repoOperation branches
	repoOp.Close()
	hClosed := &Handler{setting: Setting{Data: dir}, repoOperation: repoOp}
	hClosed.replaceStreamSegments(context.Background(), &streamSession{missionID: "m1", opID: 1})
	assert.Error(t, hClosed.removeUnendedSegments(context.Background(), "m1", 0))
	assert.False(t, hClosed.streamEnded("m1"))

	// expireStream when done or mismatched gen
	ss := &streamSession{done: true}
	hNil.expireStream(ss, 1)

	ss2 := &streamSession{detachGen: 2}
	hNil.expireStream(ss2, 1)

	// detachStream with ResumeGrace <= 0
	conn := &streamConn{}
	ss3 := &streamSession{owner: conn, missionID: "m1"}
	hNil.detachStream(ss3, conn)
	if ss3.grace != nil {
		ss3.grace.Stop()
	}
}

func TestRepoOperation_ErrorBranches(t *testing.T) {
	// NewRepoOperationWithDataDir with invalid DB path (parent is a regular file)
	dir := t.TempDir()
	f := filepath.Join(dir, "file")
	require.NoError(t, os.WriteFile(f, []byte("x"), 0644))
	_, err := NewRepoOperationWithDataDir(filepath.Join(f, "test.db"), dir)
	assert.Error(t, err)

	// Closed DB errors
	repo, err := NewRepoOperation(filepath.Join(dir, "ok.db"))
	require.NoError(t, err)
	ctx := context.Background()
	require.NoError(t, repo.Store(ctx, &Operation{WorldName: "altis", MissionName: "M1", Filename: "m1", Date: "2026-01-01"}))
	repo.Close()

	_, err = repo.StreamEnded(ctx, "m1")
	assert.Error(t, err)
	_, err = repo.StreamSegments(ctx, "m1", 0)
	assert.Error(t, err)
	_, err = repo.UnendedStreamSegments(ctx, "m1", 0)
	assert.Error(t, err)
	_, err = repo.GetTypes(ctx)
	assert.Error(t, err)
	assert.Error(t, repo.StoreReplacingByFilename(ctx, &Operation{Filename: "m1"}))
	assert.Error(t, repo.Delete(ctx, 1))
	_, err = repo.Select(ctx, Filter{})
	assert.Error(t, err)
}

type failUploadFile struct {
	name     string
	writeErr error
	closeErr error
}

func (f failUploadFile) Write(p []byte) (int, error) {
	if f.writeErr != nil {
		return 0, f.writeErr
	}
	return len(p), nil
}
func (f failUploadFile) Close() error { return f.closeErr }
func (f failUploadFile) Name() string { return f.name }

type failMTTemp struct {
	name     string
	closeErr error
}

func (f failMTTemp) Read([]byte) (int, error)    { return 0, io.EOF }
func (f failMTTemp) Write(p []byte) (int, error) { return len(p), nil }
func (f failMTTemp) Close() error                { return f.closeErr }
func (f failMTTemp) Name() string                { return f.name }

type errResult struct{}

func (errResult) LastInsertId() (int64, error) { return 0, errors.New("lastid fail") }
func (errResult) RowsAffected() (int64, error) { return 0, nil }

type errExecer struct{}

func (errExecer) ExecContext(context.Context, string, ...any) (sql.Result, error) {
	return errResult{}, nil
}

func TestServer_SmallHelpers100(t *testing.T) {
	// 1. allowlist.go:18 (rows.Scan error on NULL steam_id)
	dbPath := filepath.Join(t.TempDir(), "allow.db")
	repo, err := NewRepoOperation(dbPath)
	require.NoError(t, err)
	defer repo.Close()
	_, err = repo.db.Exec(`DROP TABLE steam_allowlist; CREATE TABLE steam_allowlist (steam_id TEXT); INSERT INTO steam_allowlist VALUES (NULL);`)
	require.NoError(t, err)
	_, err = repo.GetAllowlist(context.Background())
	assert.Error(t, err)

	// 2. marker.go:108 (markerPNGEncode error)
	origMarkerPNG := markerPNGEncode
	defer func() { markerPNGEncode = origMarkerPNG }()
	pngFile := filepath.Join(t.TempDir(), "m.png")
	require.NoError(t, os.WriteFile(pngFile, func() []byte {
		var b bytes.Buffer
		_ = origMarkerPNG(&b, image.NewNRGBA(image.Rect(0, 0, 2, 2)))
		return b.Bytes()
	}(), 0644))
	markerPNGEncode = func(io.Writer, image.Image) error { return errors.New("png encode fail") }
	_, err = paintPNG(pngFile, color.RGBA{R: 255, A: 255})
	assert.ErrorContains(t, err, "png encode fail")
	markerPNGEncode = origMarkerPNG

	// 3. setting.go:168 (viper.Unmarshal fail) & 211 (settingAbs fail)
	t.Setenv("OCAP_HTTPSERVER_READTIMEOUT", "not-a-duration")
	_, err = NewSetting()
	assert.Error(t, err)
	t.Setenv("OCAP_HTTPSERVER_READTIMEOUT", "120s")

	origAbs := settingAbs
	defer func() { settingAbs = origAbs }()
	settingAbs = func(path string) (string, error) {
		if path == "reltmp" {
			return "", errors.New("abs fail")
		}
		return origAbs(path)
	}
	t.Setenv("OCAP_SECRET", "s")
	t.Setenv("OCAP_DATA", t.TempDir())
	t.Setenv("OCAP_DB", filepath.Join(t.TempDir(), "x.db"))
	t.Setenv("OCAP_MAPS", t.TempDir())
	t.Setenv("OCAP_TMP", "reltmp")
	_, err = NewSetting()
	assert.ErrorContains(t, err, "resolve tmp directory")
	settingAbs = origAbs
}

func TestHandlerAndAuthAndMaptool_100(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	dbPath := filepath.Join(t.TempDir(), "h.db")
	repoOp, err := NewRepoOperation(dbPath)
	require.NoError(t, err)
	defer repoOp.Close()

	repoMarker, err := NewRepoMarker(t.TempDir())
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(t.TempDir())
	require.NoError(t, err)

	setting := Setting{
		Secret: "test-secret",
		Data:   dataDir,
		Maps:   t.TempDir(),
		Auth:   Auth{Mode: "password", Password: "pw", SessionTTL: time.Hour, SessionSecret: testSessionSecret},
	}
	s := fuego.NewServer(fuego.WithSecurity(OpenAPISecuritySchemes))
	NewHandler(s, repoOp, repoMarker, repoAmmo, setting)
	h := &Handler{
		repoOperation:  repoOp,
		repoMarker:     repoMarker,
		repoAmmo:       repoAmmo,
		setting:        setting,
		jwt:            NewJWTManager(setting.Auth.SessionSecret, setting.Auth.SessionTTL),
		openIDVerifier: defaultOpenIDVerifier{},
	}

	// handler.go:489-503, 524-526
	origCreateUp, origRenameUp := createUploadFile, renameUploadFile
	defer func() {
		createUploadFile = origCreateUp
		renameUploadFile = origRenameUp
	}()

	makeUploadReq := func(fname string) *http.Request {
		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		_ = mw.WriteField("secret", "test-secret")
		_ = mw.WriteField("worldName", "altis")
		_ = mw.WriteField("missionName", "M1")
		_ = mw.WriteField("missionDuration", "10")
		_ = mw.WriteField("filename", fname)
		fw, _ := mw.CreateFormFile("file", fname+".json")
		_, _ = fw.Write([]byte(`{"worldName":"altis","missionName":"M1","endFrame":1,"captureDelay":1,"entities":[],"events":[]}`))
		_ = mw.Close()
		req := httptest.NewRequest(http.MethodPost, "/api/v1/operations/add", &body)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		return req
	}

	// Write failure inside gzip writer
	createUploadFile = func(p string) (uploadTempFile, error) {
		return failUploadFile{name: p, writeErr: errors.New("write err")}, nil
	}
	rec := httptest.NewRecorder()
	s.Mux.ServeHTTP(rec, makeUploadReq("u_werr"))
	assert.Equal(t, http.StatusInternalServerError, rec.Code)

	// Close failure inside gzip close
	createUploadFile = func(p string) (uploadTempFile, error) {
		return failUploadFile{name: p, closeErr: errors.New("close err")}, nil
	}
	rec = httptest.NewRecorder()
	s.Mux.ServeHTTP(rec, makeUploadReq("u_cerr"))
	assert.Equal(t, http.StatusInternalServerError, rec.Code)
	createUploadFile = origCreateUp

	// Rename failure
	renameUploadFile = func(string, string) error { return errors.New("rename err") }
	rec = httptest.NewRecorder()
	s.Mux.ServeHTTP(rec, makeUploadReq("u_rerr"))
	assert.Equal(t, http.StatusInternalServerError, rec.Code)
	renameUploadFile = origRenameUp

	// An upload with conversion disabled is completed in its publication transaction.
	_, err = repoOp.db.Exec(`CREATE TRIGGER abort_op_upd BEFORE UPDATE ON operations BEGIN SELECT RAISE(ABORT, 'upd fail'); END;`)
	require.NoError(t, err)
	rec = httptest.NewRecorder()
	s.Mux.ServeHTTP(rec, makeUploadReq("u_upd_err"))
	require.Equal(t, http.StatusOK, rec.Code)
	op, err := repoOp.GetByFilename(t.Context(), "u_upd_err")
	require.NoError(t, err)
	assert.Equal(t, ConversionStatusCompleted, op.ConversionStatus)
	_, _ = repoOp.db.Exec(`DROP TRIGGER abort_op_upd;`)

	// handler_auth.go: 34, 50, 70, 152, 195, 374
	_, err = (defaultOpenIDVerifier{}).Verify("http://127.0.0.1:0/invalid", nil, nil)
	assert.Error(t, err)

	origRand, origRedir, origJWT := authRandRead, openIDRedirectURL, jwtCreateToken
	defer func() {
		authRandRead = origRand
		openIDRedirectURL = origRedir
		jwtCreateToken = origJWT
	}()

	authRandRead = func([]byte) (int, error) { return 0, errors.New("rand fail") }
	rec = httptest.NewRecorder()
	h.SteamLogin(rec, httptest.NewRequest(http.MethodGet, "/api/v1/auth/steam", nil))
	assert.Equal(t, http.StatusInternalServerError, rec.Code)
	authRandRead = origRand

	openIDRedirectURL = func(string, string, string) (string, error) { return "", errors.New("redir fail") }
	rec = httptest.NewRecorder()
	h.SteamLogin(rec, httptest.NewRequest(http.MethodGet, "/api/v1/auth/steam", nil))
	assert.Equal(t, http.StatusInternalServerError, rec.Code)
	openIDRedirectURL = origRedir

	// PasswordLogin jwt error
	jwtCreateToken = func(*JWTManager, string, ...ClaimOption) (string, error) { return "", errors.New("jwt fail") }
	rec = httptest.NewRecorder()
	reqPW := httptest.NewRequest(http.MethodPost, "/api/v1/auth/password", strings.NewReader(`{"password":"pw"}`))
	h.PasswordLogin(rec, reqPW)
	assert.Equal(t, http.StatusInternalServerError, rec.Code)

	// SteamCallback jwt error
	h2 := &Handler{
		repoOperation:  repoOp,
		setting:        setting,
		jwt:            NewJWTManager(setting.Auth.SessionSecret, setting.Auth.SessionTTL),
		openIDVerifier: mockVerifier{claimedID: "https://steamcommunity.com/openid/id/76561198000000001"},
	}
	require.NoError(t, repoOp.AddToAllowlist(ctx, "76561198000000001"))
	reqCB := httptest.NewRequest(http.MethodGet, "/api/v1/auth/steam/callback?nonce=abc", nil)
	reqCB.AddCookie(&http.Cookie{Name: cookieNonce, Value: "abc"})
	rec = httptest.NewRecorder()
	h2.SteamCallback(rec, reqCB)
	assert.Equal(t, http.StatusInternalServerError, rec.Code)
	jwtCreateToken = origJWT

	// handler_maptool.go: 121, 127, 131, 136, 157, 196, 262, 266
	origMTTemp, origMTMk, origMTCopy, origMTHB := mtCreateTemp, mtMkdirTemp, mtCopy, mtSSEHeartbeat
	defer func() {
		mtCreateTemp = origMTTemp
		mtMkdirTemp = origMTMk
		mtCopy = origMTCopy
		mtSSEHeartbeat = origMTHB
	}()

	makeZipUploadReq := func(zipData []byte) *http.Request {
		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		fw, _ := mw.CreateFormFile("file", "map.zip")
		_, _ = fw.Write(zipData)
		_ = mw.Close()
		req := httptest.NewRequest(http.MethodPost, "/api/v1/maptool/maps/import", &body)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		return req
	}

	mapsDir := t.TempDir()
	mtSrv := fuego.NewServer(fuego.WithSecurity(OpenAPISecuritySchemes))
	jmBlock := maptool.NewJobManager(mapsDir, nil)
	blockCh := make(chan struct{})
	jmBlock = maptool.NewJobManager(mapsDir, func() *maptool.Pipeline {
		return maptool.NewPipeline([]maptool.Stage{{Name: "wait", Run: func(c context.Context, _ *maptool.Job) error {
			select {
			case <-blockCh:
			case <-c.Done():
			}
			return nil
		}}})
	})
	_ = jmBlock
	mtCtx, mtCancel := context.WithCancel(context.Background())
	defer mtCancel()
	go jmBlock.Start(mtCtx)

	mtSet := Setting{
		Secret: "s",
		Data:   dataDir,
		Maps:   mapsDir,
		Auth:   Auth{Mode: "steam", SessionTTL: time.Hour, AdminSteamIDs: []string{"76561198000000001"}, SessionSecret: testSessionSecret},
	}
	jwtMT := NewJWTManager(mtSet.Auth.SessionSecret, time.Hour)
	adminTok, err := jwtMT.Create("76561198000000001", WithRole("admin"))
	require.NoError(t, err)
	NewHandler(mtSrv, repoOp, repoMarker, repoAmmo, mtSet, WithMapTool(jmBlock, maptool.ToolSet{}, mapsDir))
	hMT := &Handler{
		repoOperation: repoOp,
		setting:       mtSet,
		jwt:           jwtMT,
		maptoolMgr:    jmBlock,
		maptoolCfg:    &maptoolConfig{mapsDir: mapsDir},
	}

	callImport := func(req *http.Request) *httptest.ResponseRecorder {
		req.Header.Set("Authorization", "Bearer "+adminTok)
		rec := httptest.NewRecorder()
		mtSrv.Mux.ServeHTTP(rec, req)
		return rec
	}

	// Valid minimal gradmeh zip in memory
	var validZipBuf bytes.Buffer
	zw := zip.NewWriter(&validZipBuf)
	w1, _ := zw.Create("meta.json")
	_, _ = w1.Write([]byte(`{"worldName":"altis","worldSize":100}`))
	w2, _ := zw.Create("sat/0/0.png")
	_, _ = w2.Write([]byte{0x89, 0x50})
	_ = zw.Close()

	mtCreateTemp = func(string, string) (mtTempFile, error) { return nil, errors.New("ct fail") }
	assert.Equal(t, http.StatusInternalServerError, callImport(makeZipUploadReq(validZipBuf.Bytes())).Code)

	mtCreateTemp = func(dir, pat string) (mtTempFile, error) {
		return failMTTemp{name: filepath.Join(t.TempDir(), "t.zip")}, nil
	}
	mtCopy = func(io.Writer, io.Reader) (int64, error) { return 0, errors.New("copy fail") }
	assert.Equal(t, http.StatusInternalServerError, callImport(makeZipUploadReq(validZipBuf.Bytes())).Code)
	mtCopy = origMTCopy

	mtCreateTemp = func(dir, pat string) (mtTempFile, error) {
		return failMTTemp{name: filepath.Join(t.TempDir(), "t2.zip"), closeErr: errors.New("close fail")}, nil
	}
	assert.Equal(t, http.StatusInternalServerError, callImport(makeZipUploadReq(validZipBuf.Bytes())).Code)
	mtCreateTemp = origMTTemp

	mtMkdirTemp = func(string, string) (string, error) { return "", errors.New("mk fail") }
	assert.Equal(t, http.StatusInternalServerError, callImport(makeZipUploadReq(validZipBuf.Bytes())).Code)
	mtMkdirTemp = origMTMk

	// SSE heartbeat (267-268) & closed subscriber channel (271)
	mtSSEHeartbeat = 5 * time.Millisecond
	sseCtx, sseCancel := context.WithCancel(context.Background())
	sseRec := httptest.NewRecorder()
	sseReq := httptest.NewRequest(http.MethodGet, "/api/v1/maptool/events?token="+adminTok, nil).WithContext(sseCtx)
	doneSSE := make(chan struct{})
	go func() {
		hMT.mapToolEventStream(sseRec, sseReq)
		close(doneSSE)
	}()
	time.Sleep(25 * time.Millisecond)
	for id := uint64(0); id < 10; id++ {
		hMT.maptoolMgr.Unsubscribe(id) // closes subscriber channel -> hits line 271
	}
	select {
	case <-doneSSE:
	case <-time.After(time.Second):
		sseCancel()
		<-doneSSE
	}
	sseCancel()
	close(blockCh)
	jmBlock.Stop()

	// handler_maptool.go:188 (ctx.Err() inside restyleMapToolAll loop)
	restyleMapsDir := t.TempDir()
	for i := 0; i < 40; i++ {
		d := filepath.Join(restyleMapsDir, fmt.Sprintf("w%02d", i))
		require.NoError(t, os.MkdirAll(filepath.Join(d, "tiles"), 0755))
		require.NoError(t, os.WriteFile(filepath.Join(d, "meta.json"), []byte(fmt.Sprintf(`{"worldName":"w%02d","featureLayers":["roads"]}`, i)), 0644))
	}
	jmRS := maptool.NewJobManager(restyleMapsDir, nil)
	rsCtx, rsCancel := context.WithCancel(context.Background())
	go jmRS.Start(rsCtx)
	defer jmRS.Stop()
	hRS := &Handler{setting: Setting{Maps: restyleMapsDir}, maptoolMgr: jmRS, maptoolCfg: &maptoolConfig{mapsDir: restyleMapsDir}}
	snapRS, err := hRS.restyleMapToolAll(fuego.NewMockContextNoBody())
	require.NoError(t, err)
	time.Sleep(2 * time.Millisecond)
	_ = jmRS.CancelJob(snapRS.ID)
	rsCancel()
}

func TestHandlerStream_100PercentCoverage(t *testing.T) {
	// 1. Pong handling, ping writes, double start, resume while active, and ackBatch.
	h, mux, dir := newTestStreamHandlerWithRepo(t)
	h.setting.Streaming.PingInterval = 10 * time.Millisecond
	h.setting.Streaming.PingTimeout = 100 * time.Millisecond
	h.setting.Streaming.AckInterval = 10 * time.Second
	srv := httptest.NewServer(mux)
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/stream?secret=test-secret"

	c, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	require.NoError(t, err)
	// Send Pong control frame -> hits 66-67
	require.NoError(t, c.WriteControl(websocket.PongMessage, []byte("ok"), time.Now().Add(time.Second)))
	// Resumable start_mission
	startPayload, _ := json.Marshal(streaming.StartMissionPayload{
		Mission:         &core.Mission{MissionName: "StreamCov", Tag: "PvE", CaptureDelay: 1},
		World:           &core.World{WorldName: "altis"},
		MissionID:       "m-cov-1",
		ProducerID:      "p-1",
		ProtocolVersion: streaming.ProtocolVersionDiscard,
	})
	require.NoError(t, c.WriteJSON(streaming.Envelope{Type: streaming.TypeStartMission, Seq: 1, Payload: startPayload}))
	var ack streaming.AckMessage
	require.NoError(t, c.ReadJSON(&ack))

	// Send ackBatch (500) small soldier states -> hits 250-251
	for i := 2; i <= ackBatch+5; i++ {
		st, _ := json.Marshal(core.SoldierState{SoldierID: 1, CaptureFrame: core.Frame(i)})
		_ = c.WriteJSON(streaming.Envelope{Type: streaming.TypeSoldierState, Seq: uint64(i), Payload: st})
	}
	time.Sleep(25 * time.Millisecond) // let the ping ticker run
	// Second start_mission on active session -> hits 166-168
	require.NoError(t, c.WriteJSON(streaming.Envelope{Type: streaming.TypeStartMission, Seq: 9999, Payload: startPayload}))
	_, _, _ = c.ReadMessage()
	c.Close()

	// Resume on active session -> hits 184-186
	c2, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	require.NoError(t, err)
	require.NoError(t, c2.WriteJSON(streaming.Envelope{Type: streaming.TypeStartMission, Seq: 1, Payload: json.RawMessage(func() []byte {
		b, _ := json.Marshal(streaming.StartMissionPayload{
			Mission: &core.Mission{MissionName: "StreamCov2", CaptureDelay: 1},
			World:   &core.World{WorldName: "altis"},
		})
		return b
	}())}))
	_, _, _ = c2.ReadMessage()
	resPayload, _ := json.Marshal(streaming.ResumePayload{MissionID: "m-cov-1"})
	require.NoError(t, c2.WriteJSON(streaming.Envelope{Type: streaming.TypeResume, Payload: resPayload}))
	_, _, _ = c2.ReadMessage()
	c2.Close()

	// 2. Direct unit tests for handler_stream error branches:
	// startStream: invalid frameBase (269)
	badFB, _ := json.Marshal(map[string]any{"mission": map[string]any{"MissionName": "M", "CaptureDelay": 1}, "world": map[string]any{"WorldName": "altis"}, "frameBase": 2})
	_, reason := h.startStream(streaming.Envelope{Type: streaming.TypeStartMission, Payload: badFB}, &streamConn{})
	assert.Equal(t, "invalid frame base", reason)

	// startStream: Data == "" (322-328)
	hEmpty := &Handler{setting: Setting{}}
	validStart := streaming.Envelope{Type: streaming.TypeStartMission, Payload: startPayload}
	_, reason = hEmpty.startStream(validStart, &streamConn{})
	assert.Equal(t, "streaming storage unavailable", reason)

	// startStream: MkdirAll fails (330)
	fileAsDir := filepath.Join(t.TempDir(), "f")
	require.NoError(t, os.WriteFile(fileAsDir, []byte("x"), 0644))
	hFileData := &Handler{setting: Setting{Data: fileAsDir}, repoOperation: h.repoOperation}
	_, reason = hFileData.startStream(streaming.Envelope{Type: streaming.TypeStartMission, Payload: json.RawMessage(func() []byte {
		b, _ := json.Marshal(streaming.StartMissionPayload{Mission: &core.Mission{MissionName: "F1", CaptureDelay: 1}, World: &core.World{WorldName: "altis"}})
		return b
	}())}, &streamConn{})
	assert.Equal(t, "streaming storage unavailable", reason)

	// startStream: streamMkdirTemp fails (335) & NewChunkFlusher fails (339)
	origStreamMk := streamMkdirTemp
	defer func() { streamMkdirTemp = origStreamMk }()
	streamMkdirTemp = func(string, string) (string, error) { return "", errors.New("mk fail") }
	_, reason = h.startStream(streaming.Envelope{Type: streaming.TypeStartMission, Payload: json.RawMessage(func() []byte {
		b, _ := json.Marshal(streaming.StartMissionPayload{Mission: &core.Mission{MissionName: "F2", CaptureDelay: 1}, World: &core.World{WorldName: "altis"}})
		return b
	}())}, &streamConn{})
	assert.Equal(t, "streaming storage unavailable", reason)

	streamMkdirTemp = func(string, string) (string, error) { return fileAsDir, nil }
	_, reason = h.startStream(streaming.Envelope{Type: streaming.TypeStartMission, Payload: json.RawMessage(func() []byte {
		b, _ := json.Marshal(streaming.StartMissionPayload{Mission: &core.Mission{MissionName: "F3", CaptureDelay: 1}, World: &core.World{WorldName: "altis"}})
		return b
	}())}, &streamConn{})
	assert.Equal(t, "streaming storage unavailable", reason)
	streamMkdirTemp = origStreamMk

	// startStream: Store fails (343) & SetStreamMission fails (357)
	_, _ = h.repoOperation.db.Exec(`CREATE TRIGGER abort_ins BEFORE INSERT ON operations BEGIN SELECT RAISE(ABORT, 'ins fail'); END;`)
	_, reason = h.startStream(streaming.Envelope{Type: streaming.TypeStartMission, Payload: json.RawMessage(func() []byte {
		b, _ := json.Marshal(streaming.StartMissionPayload{Mission: &core.Mission{MissionName: "F4", CaptureDelay: 1}, World: &core.World{WorldName: "altis"}})
		return b
	}())}, &streamConn{})
	assert.Equal(t, "cannot register mission", reason)
	_, _ = h.repoOperation.db.Exec(`DROP TRIGGER abort_ins;`)

	_, _ = h.repoOperation.db.Exec(`CREATE TRIGGER abort_upd_stream BEFORE UPDATE ON operations BEGIN SELECT RAISE(ABORT, 'upd fail'); END;`)
	ssSetErr, _ := h.startStream(streaming.Envelope{Type: streaming.TypeStartMission, Payload: json.RawMessage(func() []byte {
		b, _ := json.Marshal(streaming.StartMissionPayload{
			Mission: &core.Mission{MissionName: "F5", CaptureDelay: 1}, World: &core.World{WorldName: "altis"},
			MissionID: "m-set-err", ProducerID: "p-set", ProtocolVersion: streaming.ProtocolVersionResume,
		})
		return b
	}())}, nil)
	require.NotNil(t, ssSetErr)

	// ingestStream: UpdateStreamingMeta error (467) while trigger active
	ssSetErr.metaWritten = time.Now().Add(-time.Hour)
	telPay := json.RawMessage(`{"CaptureFrame":10}`)
	assert.True(t, h.ingestStream(ssSetErr, nil, streaming.Envelope{Type: streaming.TypeTelemetry, Seq: 2, Payload: telPay}))
	_, _ = h.repoOperation.db.Exec(`DROP TRIGGER abort_upd_stream;`)

	// takeOver when done (375), ingestStream when done (450), endStream when done (486), repeated start when done (288)
	ssSetErr.done = true
	assert.False(t, h.takeOver(ssSetErr, nil, false))
	assert.False(t, h.ingestStream(ssSetErr, nil, streaming.Envelope{}))
	assert.Equal(t, endTakenOver, h.endStream(ssSetErr, nil, streaming.Envelope{}))
	_, reason = h.startStream(streaming.Envelope{Type: streaming.TypeStartMission, Payload: json.RawMessage(func() []byte {
		b, _ := json.Marshal(streaming.StartMissionPayload{
			Mission: &core.Mission{MissionName: "F5", CaptureDelay: 1}, World: &core.World{WorldName: "altis"},
			MissionID: "m-set-err", ProducerID: "p-set", ProtocolVersion: streaming.ProtocolVersionResume,
		})
		return b
	}())}, nil)
	assert.Equal(t, "mission already saved", reason)

	// endStream invalid payload (504)
	sessDone := ingestion.NewSession()
	sessDone.SetMission(&core.Mission{MissionName: "EndBad", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	ownerC := &streamConn{}
	ssEnd := &streamSession{session: sessDone, owner: ownerC, outputDir: filepath.Join(dir, "endbad"), counts: map[string]int{"x": 1}}
	flusher, err := ingestion.NewChunkFlusher(ssEnd.outputDir, 300)
	require.NoError(t, err)
	sessDone.SetChunkFlusher(flusher)
	assert.Equal(t, endSaved, h.endStream(ssEnd, ownerC, streaming.Envelope{Type: streaming.TypeEndMission, Payload: json.RawMessage(`{bad`)}))

	// startStream reserve timeout (280) & discardStreamed reserve timeout (693) & discardStreamed retry exhaustion (713)
	origResWait := streamReserveWait
	streamReserveWait = 5 * time.Millisecond
	defer func() { streamReserveWait = origResWait }()

	reg := h.streamRegistry()
	_, _ = reg.reserve("m-hold", time.Second)
	holdStartPay, _ := json.Marshal(streaming.StartMissionPayload{
		Mission: &core.Mission{MissionName: "Hold", CaptureDelay: 1}, World: &core.World{WorldName: "altis"},
		MissionID: "m-hold", ProducerID: "p-hold", ProtocolVersion: streaming.ProtocolVersionDiscard,
	})
	_, holdReason := h.startStream(streaming.Envelope{Type: streaming.TypeStartMission, Payload: holdStartPay}, nil)
	assert.Equal(t, "mission start in progress", holdReason)
	assert.False(t, h.discardStreamed(json.RawMessage(`{"missionId":"m-hold"}`)))
	reg.settle("m-hold", nil)
	streamReserveWait = origResWait

	// Retry exhaustion in discardStreamed using beforeDiscardSession
	ssRetry := &streamSession{missionID: "m-retry", producer: "p-r", done: true}
	_, _ = reg.reserve("m-retry", time.Second)
	reg.settle("m-retry", ssRetry)
	streamTestHooks.beforeDiscardSession = func() { ssRetry.done = true }
	assert.False(t, h.discardStreamed(json.RawMessage(`{"missionId":"m-retry","producerId":"p-r"}`)))
	streamTestHooks.beforeDiscardSession = nil

	// replaceStreamSegments with beforeRemove fail (584) + removeStreamOperation DB delete fail (778)
	_, err = h.repoOperation.db.Exec(`INSERT INTO operations (world_name, mission_name, mission_duration, filename, date, stream_mission_id, stream_ended) VALUES ('altis', 'Seg', 1, 'seg_f', '2026-01-01', 'm-seg', 0);`)
	require.NoError(t, err)
	streamTestHooks.beforeRemove = func() error { return errors.New("rm hook fail") }
	h.replaceStreamSegments(context.Background(), &streamSession{missionID: "m-seg", opID: 999999})
	streamTestHooks.beforeRemove = nil

	_, err = h.repoOperation.db.Exec(`CREATE TRIGGER abort_del BEFORE DELETE ON operations BEGIN SELECT RAISE(ABORT, 'del fail'); END;`)
	require.NoError(t, err)
	segment, err := h.repoOperation.GetByFilename(t.Context(), "seg_f")
	require.NoError(t, err)
	assert.ErrorContains(t, h.removeStreamOperation(t.Context(), segment.ID, segment.Filename), "del fail")
	_, _ = h.repoOperation.db.Exec(`DROP TRIGGER abort_del;`)

	// Use a fresh handler with normal keepalive timing for the ownership cases.
	takeoverHandler, takeoverMux, _ := newTestStreamHandlerWithRepo(t)
	takeoverRegistry := takeoverHandler.streamRegistry()
	wsSrv := httptest.NewServer(takeoverMux)
	defer wsSrv.Close()
	wsURL2 := "ws" + strings.TrimPrefix(wsSrv.URL, "http") + "/api/v1/stream?secret=test-secret"

	for _, msgType := range []string{streaming.TypeEndMission, streaming.TypeDiscardMission, streaming.TypeTimeState} {
		wsA, _, err := websocket.DefaultDialer.Dial(wsURL2, nil)
		require.NoError(t, err)
		t.Cleanup(func() { _ = wsA.Close() })
		require.NoError(t, wsA.SetReadDeadline(time.Now().Add(5*time.Second)))
		mID := "take-" + msgType
		sp, _ := json.Marshal(streaming.StartMissionPayload{
			Mission: &core.Mission{MissionName: "Take", CaptureDelay: 1}, World: &core.World{WorldName: "altis"},
			MissionID: mID, ProducerID: "p-t-" + msgType, ProtocolVersion: streaming.ProtocolVersionDiscard,
		})
		require.NoError(t, wsA.WriteJSON(streaming.Envelope{Type: streaming.TypeStartMission, Seq: 1, Payload: sp}))
		var a1 streaming.AckMessage
		require.NoError(t, wsA.ReadJSON(&a1))

		require.Equal(t, streaming.TypeStartMission, a1.For)

		// Keep the old socket open while changing its session owner.
		ssTarget := takeoverRegistry.get(mID)
		require.NotNil(t, ssTarget)
		ssTarget.mu.Lock()
		ssTarget.owner = &streamConn{} // simulate another connection took over
		ssTarget.mu.Unlock()

		require.NoError(t, wsA.WriteJSON(streaming.Envelope{Type: msgType, Seq: 2, Payload: json.RawMessage(`{}`)}))
		_, _, err = wsA.ReadMessage()
		require.True(t, websocket.IsCloseError(err, websocket.CloseAbnormalClosure), "old owner must be disconnected after %s: %v", msgType, err)
		require.NoError(t, wsA.Close())
	}

	// finalizeSession branches: 900, 925, 967-970, 977, 980-982, 994, 1010, 1013
	hEmptyData := &Handler{}
	assert.NoError(t, hEmptyData.finalizeSession(sessDone, "", "", 0))

	sessV1 := ingestion.NewSession()
	sessV1.SetMission(&core.Mission{MissionName: "V1Only", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	require.NoError(t, sessV1.HandleMessage(streaming.Envelope{Type: streaming.TypeMissionFocusStart, Payload: json.RawMessage(`{"frame":1}`)}))
	require.NoError(t, sessV1.HandleMessage(streaming.Envelope{Type: streaming.TypeMissionFocusEnd, Payload: json.RawMessage(`{"frame":5}`)}))
	hV1 := &Handler{
		setting:           Setting{Data: t.TempDir()},
		repoOperation:     h.repoOperation,
		conversionTrigger: &mockConvTrigger{},
	}
	missingData := &Handler{setting: Setting{Data: filepath.Join(t.TempDir(), "missing")}}
	assert.ErrorContains(t, missingData.finalizeSession(sessV1, "", "", 0), "write JSON.gz")
	// v2OutputDir == "" + FocusRanges non-empty + conversionTrigger != nil -> hits 925, 967-970, 1010!
	assert.NoError(t, hV1.finalizeSession(sessV1, "", "", 0))

	// Update error (977) & Store error (980-982) & UpdateOperationStats error (994) & UpdateConversionStatus error (1013)
	hNoTrig := &Handler{setting: Setting{Data: t.TempDir()}, repoOperation: h.repoOperation}
	_, _ = h.repoOperation.db.Exec(`CREATE TRIGGER abort_ins_fin BEFORE INSERT ON operations BEGIN SELECT RAISE(ABORT, 'ins'); END;`)
	assert.ErrorContains(t, hNoTrig.finalizeSession(sessV1, "", "", 0), "save finalized operation")
	_, _ = h.repoOperation.db.Exec(`DROP TRIGGER abort_ins_fin;`)

	sessV1b := ingestion.NewSession()
	sessV1b.SetMission(&core.Mission{MissionName: "V1Only2", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	op1, err := h.repoOperation.GetByID(context.Background(), "1")
	require.NoError(t, err)
	_, _ = h.repoOperation.db.Exec(`CREATE TRIGGER abort_upd_fin BEFORE UPDATE ON operations BEGIN SELECT RAISE(ABORT, 'upd'); END;`)
	assert.ErrorContains(t, hNoTrig.finalizeSession(sessV1b, "", filepath.Join(hNoTrig.setting.Data, op1.Filename), 1), "save finalized operation")
	// A new recording's final metadata and counters are stored in one insert.
	assert.NoError(t, hNoTrig.finalizeSession(sessV1b, "", "", 0))
	_, _ = h.repoOperation.db.Exec(`DROP TRIGGER abort_upd_fin;`)
}

type mockConvTrigger struct{}

func (mockConvTrigger) TriggerConversion(int64, string) {}

func TestRepoOperation_100PercentCoverage(t *testing.T) {
	// sqlOpen error (89)
	origSQLOpen := sqlOpen
	defer func() { sqlOpen = origSQLOpen }()
	sqlOpen = func(string, string) (*sql.DB, error) { return nil, errors.New("open fail") }
	_, err := NewRepoOperation("ignored.db")
	assert.ErrorContains(t, err, "open fail")
	sqlOpen = origSQLOpen

	// runMigration: Begin fail (116), Exec stmt fail (122), version insert fail (127), Commit FK fail (131)
	r, err := NewRepoOperation(filepath.Join(t.TempDir(), "m.db"))
	require.NoError(t, err)
	assert.Error(t, r.runMigration(99, `INVALID SQL STATEMENT`))
	_, err = r.db.Exec(`CREATE TRIGGER abort_ver BEFORE INSERT ON version BEGIN SELECT RAISE(ABORT, 'ver fail'); END;`)
	require.NoError(t, err)
	assert.Error(t, r.runMigration(99, `SELECT 1`))
	_, _ = r.db.Exec(`DROP TRIGGER abort_ver;`)

	r.db.SetMaxOpenConns(1)
	_, err = r.db.Exec(`PRAGMA foreign_keys = ON; CREATE TABLE fk_p(id INT PRIMARY KEY); CREATE TABLE fk_c(pid INT REFERENCES fk_p(id) DEFERRABLE INITIALLY DEFERRED);`)
	require.NoError(t, err)
	assert.Error(t, r.runMigration(98, `INSERT INTO fk_c VALUES (999)`))

	// Simple helpers: 344, 373, 385, 615
	ctx := context.Background()
	b, err := r.StreamEnded(ctx, "")
	assert.NoError(t, err)
	assert.False(t, b)
	segs, err := r.streamSegments(ctx, "1=1", "", 0)
	assert.NoError(t, err)
	assert.Nil(t, segs)
	assert.ErrorContains(t, r.insertOperation(ctx, errExecer{}, &Operation{WorldName: "w", Filename: "f"}), "lastid fail")

	// Cancelled ctx for GetTags -> 552? First test StoreReplacingByFilename errors (644, 647, 650) & scan null (720) & streamSegments scan null (385)
	require.NoError(t, r.Store(ctx, &Operation{WorldName: "w", MissionName: "M", Filename: "x", Date: "2026-01-01"}))
	_, _ = r.db.Exec(`CREATE TRIGGER abort_op_del BEFORE DELETE ON operations BEGIN SELECT RAISE(ABORT, 'del fail'); END;`)
	assert.Error(t, r.StoreReplacingByFilename(ctx, &Operation{Filename: "x"}))
	_, _ = r.db.Exec(`DROP TRIGGER abort_op_del;`)

	_, _ = r.db.Exec(`CREATE TRIGGER abort_op_ins BEFORE INSERT ON operations BEGIN SELECT RAISE(ABORT, 'ins fail'); END;`)
	assert.Error(t, r.StoreReplacingByFilename(ctx, &Operation{Filename: "x"}))
	_, _ = r.db.Exec(`DROP TRIGGER abort_op_ins;`)

	_, _ = r.db.Exec(`DROP TABLE marker_blacklist;`)
	assert.Error(t, r.StoreReplacingByFilename(ctx, &Operation{Filename: "x"}))

	// scan & streamSegments Scan error on NULL
	_, _ = r.db.Exec(`DROP TABLE operations; CREATE TABLE operations (id INTEGER, world_name TEXT, mission_name TEXT, mission_duration INTEGER, filename TEXT, date TEXT, tag TEXT, storage_format TEXT, conversion_status TEXT, schema_version INTEGER, chunk_count INTEGER, player_count INTEGER, kill_count INTEGER, side_composition TEXT, player_kill_count INTEGER, focus_start INTEGER, focus_end INTEGER, stream_mission_id TEXT, stream_ended INTEGER);
		INSERT INTO operations (id, world_name, filename, stream_mission_id, stream_ended) VALUES (1, NULL, NULL, 'ms', 0);`)
	_, err = r.SelectAll(ctx)
	assert.Error(t, err)
	_, err = r.StreamSegments(ctx, "ms", 99)
	assert.Error(t, err)
	r.Close()
	assert.Error(t, r.runMigration(99, `SELECT 1`)) // Begin() on closed DB -> line 118

	// migrateDecodeFilenames: Begin error (427), collision check scan error (440), Commit FK error (459)
	dbMig1 := filepath.Join(t.TempDir(), "mig1.db")
	rawM1, err := sql.Open("sqlite3", dbMig1)
	require.NoError(t, err)
	_, err = rawM1.Exec(`CREATE TABLE version (id INTEGER PRIMARY KEY, db INT); INSERT INTO version VALUES (1, 10);
		CREATE TABLE operations (id TEXT, filename TEXT);
		INSERT INTO operations VALUES ('1', 'a%20b'), ('badint', 'a b');`)
	require.NoError(t, err)
	rawM1.Close()

	origBegin := dbBegin
	dbBegin = func(*sql.DB) (*sql.Tx, error) { return nil, errors.New("begin fail") }
	_, err = NewRepoOperation(dbMig1)
	assert.ErrorContains(t, err, "begin fail")
	dbBegin = origBegin

	_, err = NewRepoOperation(dbMig1)
	assert.ErrorContains(t, err, "collision check")

	dbMig2 := filepath.Join(t.TempDir(), "mig2.db")
	rawM2, err := sql.Open("sqlite3", dbMig2)
	require.NoError(t, err)
	_, err = rawM2.Exec(`PRAGMA foreign_keys = ON;
		CREATE TABLE fk_p(id INT PRIMARY KEY);
		CREATE TABLE version (id INTEGER PRIMARY KEY, db INT REFERENCES fk_p(id) DEFERRABLE INITIALLY DEFERRED);
		INSERT INTO fk_p VALUES (10);
		INSERT INTO version VALUES (1, 10);
		CREATE TABLE operations (id INTEGER PRIMARY KEY, filename TEXT);`)
	require.NoError(t, err)
	rawM2.Close()
	rFK, err := NewRepoOperationWithDataDir(dbMig2, "")
	// Reopen manually to ensure PRAGMA foreign_keys=ON on same conn and call migrateDecodeFilenames directly
	if rFK != nil {
		rFK.Close()
	}
	rawM3, err := sql.Open("sqlite3", dbMig2)
	require.NoError(t, err)
	rawM3.SetMaxOpenConns(1)
	_, err = rawM3.Exec(`PRAGMA foreign_keys = ON;`)
	require.NoError(t, err)
	rFKManual := &RepoOperation{db: rawM3}
	assert.Error(t, rFKManual.migrateDecodeFilenames(11))
	rawM3.Close()

	// migration() error paths:
	// 155 (operations is a view), 163 (version.db NULL scan), applyMigrations fail (172+), 260 (v11 fail), v12-13 fail, v14 fail, v15 fail
	dbView := filepath.Join(t.TempDir(), "notadb.db")
	require.NoError(t, os.WriteFile(dbView, []byte("not a sqlite db"), 0644))
	_, err = NewRepoOperation(dbView)
	assert.ErrorContains(t, err, "could be create table operation")

	dbVerNull := filepath.Join(t.TempDir(), "vernull.db")
	rawDB, err := sql.Open("sqlite3", dbVerNull)
	require.NoError(t, err)
	_, err = rawDB.Exec(`CREATE TABLE version (id INTEGER PRIMARY KEY, db INTEGER); INSERT INTO version VALUES (1, NULL);`)
	require.NoError(t, err)
	rawDB.Close()
	_, err = NewRepoOperation(dbVerNull)
	assert.Error(t, err)

	// preDecodeMigrations error (version = 0 + trigger on operations UPDATE)
	dbPre := filepath.Join(t.TempDir(), "pre.db")
	rawDB, err = sql.Open("sqlite3", dbPre)
	require.NoError(t, err)
	_, err = rawDB.Exec(`CREATE TABLE operations (id INTEGER PRIMARY KEY AUTOINCREMENT, world_name TEXT, mission_name TEXT, mission_duration INT, filename TEXT, date TEXT, type TEXT);
		INSERT INTO operations VALUES (1,'a','m',1,'f','d','pve');
		CREATE TRIGGER abort_pre BEFORE UPDATE ON operations BEGIN SELECT RAISE(ABORT, 'pre fail'); END;`)
	require.NoError(t, err)
	rawDB.Close()
	_, err = NewRepoOperation(dbPre)
	assert.ErrorContains(t, err, "v1 migration failed")

	// v11 failure (version = 10 + non-int id causes scan error in migrateDecodeFilenames) + postDecode (v12) + v14 + v15 trigger fails
	for _, tc := range []struct {
		ver int
		sql string
	}{
		{10, `CREATE TABLE operations (id TEXT, world_name TEXT, mission_name TEXT, mission_duration INT, filename TEXT, date TEXT, tag TEXT); INSERT INTO operations VALUES ('bad','a','m',1,'a%20b','d','');`},
		{11, `CREATE TABLE operations (id INTEGER PRIMARY KEY, filename TEXT); CREATE TRIGGER t12 BEFORE INSERT ON version WHEN NEW.db = 12 BEGIN SELECT RAISE(ABORT, 'v12'); END;`},
		{13, `CREATE TABLE operations (id INTEGER PRIMARY KEY, filename TEXT); CREATE TRIGGER t14 BEFORE INSERT ON version WHEN NEW.db = 14 BEGIN SELECT RAISE(ABORT, 'v14'); END;`},
		{14, `CREATE TABLE operations (id INTEGER PRIMARY KEY, filename TEXT); CREATE TRIGGER t15 BEFORE INSERT ON version WHEN NEW.db = 15 BEGIN SELECT RAISE(ABORT, 'v15'); END;`},
	} {
		p := filepath.Join(t.TempDir(), "mig.db")
		d, err := sql.Open("sqlite3", p)
		require.NoError(t, err)
		_, err = d.Exec(fmt.Sprintf(`CREATE TABLE version (id INTEGER PRIMARY KEY, db INT); INSERT INTO version VALUES (1, %d); %s`, tc.ver, tc.sql))
		require.NoError(t, err)
		d.Close()
		_, err = NewRepoOperation(p)
		assert.Error(t, err)
	}
}
