package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/require"
)

func TestRunApp_RecoversInterruptedConversionBeforeServingWithTheLoop(t *testing.T) {
	dir := t.TempDir()
	setting := baseTestSetting(t, dir)
	setting.PrefixURL = "/ocap"
	setting.Auth.Mode = "public"
	setting.Conversion.BatchSize = 1
	setting.API = server.APIConfig{Enabled: true, AdminKeys: []string{"synthetic-startup-admin-key"}}
	ctx := t.Context()
	repo, err := server.NewRepoOperationWithDataDir(setting.DB, setting.Data)
	require.NoError(t, err)
	// Give the first background batch its own work so the request observes
	// the startup recovery status before any attempt to retry this row.
	require.NoError(t, repo.Store(ctx, &server.Operation{Filename: "older", MissionName: "Older", WorldName: "altis", ConversionStatus: server.ConversionStatusPending}))
	op := &server.Operation{Filename: "interrupted", MissionName: "Synthetic", WorldName: "altis", ConversionStatus: server.ConversionStatusConverting, StorageFormat: "protobuf"}
	require.NoError(t, repo.Store(ctx, op))
	require.NoError(t, repo.Close())
	source := filepath.Join(dir, "source.json")
	require.NoError(t, os.WriteFile(source, []byte(`{"worldName":"altis","missionName":"Synthetic","endFrame":4}`), 0o644))
	require.NoError(t, storage.NewConverter(300).Convert(ctx, source, filepath.Join(setting.Data, op.Filename)))
	artifacts := make(map[string][]byte)
	for _, artifact := range []string{"manifest.pb", "chunks/0000.pb"} {
		data, err := os.ReadFile(filepath.Join(setting.Data, op.Filename, filepath.FromSlash(artifact)))
		require.NoError(t, err)
		artifacts[artifact] = data
	}

	deps := testAppDeps(t, dir, setting)
	deps.notifySignal = func(chan<- os.Signal, ...os.Signal) {}
	deps.runServer = func(s *fuego.Server) error {
		req := httptest.NewRequest(http.MethodPost, "/ocap/api/v1/agent/tools/get_recording", strings.NewReader(fmt.Sprintf(`{"id":%d}`, op.ID)))
		req.Header.Set("Authorization", "Bearer "+setting.API.AdminKeys[0])
		res := httptest.NewRecorder()
		s.Mux.ServeHTTP(res, req)
		require.Equal(t, http.StatusOK, res.Code, res.Body.String())
		var answer struct {
			Data struct {
				Recording struct {
					ID     int64  `json:"id"`
					Status string `json:"status"`
				} `json:"recording"`
			} `json:"data"`
		}
		require.NoError(t, json.Unmarshal(res.Body.Bytes(), &answer))
		require.Equal(t, op.ID, answer.Data.Recording.ID)
		require.Equal(t, server.ConversionStatusPending, answer.Data.Recording.Status)
		for artifact, want := range artifacts {
			res := httptest.NewRecorder()
			s.Mux.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/ocap/data/"+op.Filename+"/"+artifact, nil))
			require.Equal(t, http.StatusOK, res.Code, res.Body.String())
			require.True(t, bytes.Equal(want, res.Body.Bytes()), "%s was changed", artifact)
		}
		return nil
	}
	require.NoError(t, runApp(deps))
}
