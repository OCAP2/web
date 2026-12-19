package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/OCAP2/web/internal/server"
	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRunApp_DrainsCompletingAgentJob(t *testing.T) {
	dir := t.TempDir()
	setting := baseTestSetting(t, dir)
	setting.Conversion.Enabled = false
	setting.PrefixURL = "/ocap"
	setting.API = server.APIConfig{Enabled: true, AdminKeys: []string{"synthetic-shutdown-admin-key"}}
	ctx := t.Context()
	repo, err := server.NewRepoOperationWithDataDir(setting.DB, setting.Data)
	require.NoError(t, err)
	op := &server.Operation{WorldName: "altis", MissionName: "Synthetic", Filename: "complete", ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(ctx, op))
	require.NoError(t, repo.Close())
	sidecar := filepath.Join(setting.Data, op.Filename, "fixture.pb.gz")
	require.NoError(t, os.MkdirAll(filepath.Dir(sidecar), 0o755))

	jobCommitted, finishJob, stopping := make(chan struct{}), make(chan struct{}), make(chan struct{})
	t.Cleanup(func() {
		select {
		case <-finishJob:
		default:
			close(finishJob)
		}
	})
	deps := testAppDeps(t, dir, setting)
	deps.precompress = func(ctx context.Context, root string, dryRun, force bool) (server.PrecompressResult, error) {
		err := os.WriteFile(sidecar, []byte("completed work"), 0o644)
		close(jobCommitted)
		<-ctx.Done()
		<-finishJob
		return server.PrecompressResult{Stats: server.PrecompressStats{Written: 1}}, err
	}
	var quit chan<- os.Signal
	deps.notifySignal = func(c chan<- os.Signal, _ ...os.Signal) { quit = c }
	deps.runServer = func(s *fuego.Server) error {
		start := func() *httptest.ResponseRecorder {
			req := httptest.NewRequest(http.MethodPost, "/ocap/api/v1/agent/tools/precompress", strings.NewReader("{}"))
			req.Header.Set("Authorization", "Bearer "+setting.API.AdminKeys[0])
			res := httptest.NewRecorder()
			s.Mux.ServeHTTP(res, req)
			return res
		}
		if res := start(); res.Code != http.StatusOK {
			return fmt.Errorf("start job: %s", res.Body.String())
		}
		<-jobCommitted
		quit <- syscall.SIGTERM
		<-s.Server.BaseContext(nil).Done()
		if res := start(); res.Code != http.StatusServiceUnavailable {
			return fmt.Errorf("second admission returned %d: %s", res.Code, res.Body.String())
		}
		close(stopping)
		return nil
	}
	returned := make(chan error, 1)
	go func() { returned <- runApp(deps) }()
	select {
	case <-stopping:
	case err := <-returned:
		t.Fatalf("server returned before draining the job: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("server did not stop admitting jobs")
	}
	bytes, err := os.ReadFile(sidecar)
	require.NoError(t, err)
	assert.Equal(t, "completed work", string(bytes))
	close(finishJob)
	require.NoError(t, <-returned)

	reopened, err := server.NewRepoOperationWithDataDir(setting.DB, setting.Data)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, reopened.Close()) })
	interrupted, err := reopened.InterruptAgentJobs(ctx, time.Now())
	require.NoError(t, err)
	assert.Zero(t, interrupted)
	jobs, err := reopened.ListAgentJobs(ctx, 10)
	require.NoError(t, err)
	require.Len(t, jobs, 1)
	assert.Equal(t, "succeeded", jobs[0].Status)
	assert.NotNil(t, jobs[0].FinishedAt)
	assert.Contains(t, fmt.Sprintf("%s", jobs[0].Result), `"written":1`)
}
