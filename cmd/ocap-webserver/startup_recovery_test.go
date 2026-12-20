package main

import (
	"bytes"
	"encoding/json"
	"errors"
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

func TestRunApp_StartsFromAnSQLiteURI(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	paths := baseTestSetting(t, dir)
	for name, value := range map[string]string{
		"OCAP_DB":        "file:///" + strings.TrimPrefix(filepath.ToSlash(paths.DB), "/") + "?_busy_timeout=1000",
		"OCAP_DATA":      paths.Data,
		"OCAP_MARKERS":   paths.Markers,
		"OCAP_AMMO":      paths.Ammo,
		"OCAP_MAPS":      paths.Maps,
		"OCAP_PREFIXURL": "/ocap",
		"OCAP_SECRET":    "synthetic-upload-secret",
		"OCAP_LOGGER":    "false",
	} {
		t.Setenv(name, value)
	}
	served := 0
	deps := testAppDeps(t, dir, paths)
	deps.newSetting = server.NewSetting
	deps.notifySignal = func(chan<- os.Signal, ...os.Signal) {}
	deps.runServer = func(s *fuego.Server) error {
		res := httptest.NewRecorder()
		s.Mux.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/ocap/api/healthcheck", nil))
		require.Equal(t, http.StatusOK, res.Code, res.Body.String())
		served++
		return nil
	}
	require.NoError(t, runApp(deps))
	require.FileExists(t, paths.DB)

	// Another process names the database by its path and is converting.
	repo, err := server.NewRepoOperation(paths.DB)
	require.NoError(t, err)
	defer repo.Close()
	op := &server.Operation{Filename: "active", MissionName: "Synthetic", WorldName: "altis", ConversionStatus: server.ConversionStatusConverting, StorageFormat: "json"}
	require.NoError(t, repo.Store(t.Context(), op))
	stopped := errors.New("stop before the swap")
	require.ErrorIs(t, repo.PublishConversion(t.Context(), paths.Data, op.ID, op.Filename, func(string) error {
		require.ErrorContains(t, runApp(deps), "recovery is active")
		return stopped
	}), stopped)
	require.Equal(t, 1, served)
	require.NoError(t, runApp(deps))
	require.Equal(t, 2, served)
}
