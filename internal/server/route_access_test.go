package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRecordingRouteAccess(t *testing.T) {
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	require.NoError(t, os.MkdirAll(dataDir, 0o755))

	repo, err := NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.db.Close()) })

	op := &Operation{
		WorldName: "altis", MissionName: "Synthetic recording", Filename: "synthetic",
		Date: "2026-01-01", Tag: "coop",
	}
	require.NoError(t, repo.Store(t.Context(), op))
	recordingPath := filepath.Join(dataDir, "synthetic.json.gz")
	writeTestGzippedJSON(t, recordingPath, map[string]string{"missionName": "Synthetic recording"})

	require.NoError(t, os.MkdirAll(filepath.Join(dir, "markers"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "ammo"), 0o755))
	repoMarker, err := NewRepoMarker(filepath.Join(dir, "markers"))
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(filepath.Join(dir, "ammo"))
	require.NoError(t, err)

	setting := Setting{
		PrefixURL: "/ocap", Secret: "synthetic-test-secret", Data: dataDir,
		Auth: Auth{Mode: "password", SessionTTL: time.Hour},
	}
	server := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(OpenAPISecuritySchemes))
	NewHandler(server, repo, repoMarker, repoAmmo, setting)

	jwt := NewJWTManager(setting.Secret, setting.Auth.SessionTTL)
	viewerToken, err := jwt.Create("synthetic-viewer", WithRole("viewer"))
	require.NoError(t, err)
	dataRoute := "/ocap/data/synthetic.json.gz"
	operationID := strconv.FormatInt(op.ID, 10)
	for _, tc := range []struct {
		name, method, path, token string
		status                    int
	}{
		{"anonymous cannot read", http.MethodGet, dataRoute, "", http.StatusUnauthorized},
		{"viewer can read", http.MethodGet, dataRoute, viewerToken, http.StatusOK},
		{"viewer cannot delete", http.MethodDelete, "/ocap/api/v1/operations/" + operationID, viewerToken, http.StatusUnauthorized},
	} {
		t.Run(tc.name, func(t *testing.T) {
			request := httptest.NewRequest(tc.method, tc.path, nil)
			if tc.token != "" {
				request.Header.Set("Authorization", "Bearer "+tc.token)
			}
			response := httptest.NewRecorder()
			server.Mux.ServeHTTP(response, request)
			assert.Equal(t, tc.status, response.Code)
			if tc.status == http.StatusOK {
				recording, err := os.ReadFile(recordingPath)
				require.NoError(t, err)
				assert.Equal(t, recording, response.Body.Bytes())
			}
		})
	}

	_, err = repo.GetByID(t.Context(), operationID)
	assert.NoError(t, err, "viewer request must preserve the recording row")
	assert.FileExists(t, recordingPath, "viewer request must preserve the recording file")
}
