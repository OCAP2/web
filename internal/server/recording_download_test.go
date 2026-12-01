package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/OCAP2/web/internal/storage"
	"github.com/stretchr/testify/require"
)

func TestServeV2AsV1DownloadStopsWaitingWhenClientLeaves(t *testing.T) {
	h, _, dir := newTestStreamHandlerWithRepo(t)
	op := &Operation{
		WorldName: "altis", MissionName: "Queued export", Filename: "queued", Date: "2026-01-02",
		StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: ConversionStatusCompleted,
	}
	require.NoError(t, h.repoOperation.Store(t.Context(), op))
	require.NoError(t, os.MkdirAll(filepath.Join(dir, op.Filename), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(dir, op.Filename, "manifest.pb"), nil, 0o644))

	// Another export holds the only slot.
	v2DownloadSlots <- struct{}{}
	defer func() { <-v2DownloadSlots }()

	// The client leaves once its request is queued, after the recording lookup.
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	v2DownloadTestHooks.beforeWait = cancel
	defer func() { v2DownloadTestHooks.beforeWait = nil }()
	rec := httptest.NewRecorder()
	req := httptest.NewRequestWithContext(ctx, http.MethodGet, "/data/queued.json.gz", nil)
	require.True(t, h.serveV2AsV1Download(rec, req, "/queued.json.gz"))
	require.Empty(t, rec.Body.Bytes(), "nothing is exported for a client that left")
	require.Empty(t, rec.Header().Get("Content-Encoding"))
}
