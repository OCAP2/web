package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/spf13/viper"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// API keys open the existing REST routes with the role they grant, through
// the registered mux under a prefix, as a browser login token does.
func TestAPIKeysOpenRESTRoutesByRole(t *testing.T) {
	a := newAgentHarness(t, "password")
	f := a.seedArchive()
	list := "/ocap/api/v1/operations"
	remove := "/ocap/api/v1/operations/" + idOf(f.ghost)

	for _, test := range []struct {
		name, method, path, key, header string
		status                          int
	}{
		{"anonymous cannot list", http.MethodGet, list, "", "", http.StatusUnauthorized},
		{"unknown key cannot list", http.MethodGet, list, "synthetic-unknown-key-000", "", http.StatusUnauthorized},
		{"viewer key lists", http.MethodGet, list, testViewerKey, "", http.StatusOK},
		{"viewer key in X-API-Key lists", http.MethodGet, list, testViewerKey, apiKeyHeader, http.StatusOK},
		{"admin key lists", http.MethodGet, list, testAdminKey, "", http.StatusOK},
		{"producer secret is not a key", http.MethodGet, list, testSecret, "", http.StatusUnauthorized},
		{"viewer key cannot delete", http.MethodDelete, remove, testViewerKey, "", http.StatusUnauthorized},
		{"admin key deletes", http.MethodDelete, remove, testAdminKey, apiKeyHeader, http.StatusNoContent},
	} {
		t.Run(test.name, func(t *testing.T) {
			req := httptest.NewRequest(test.method, test.path, nil)
			if test.key != "" {
				if test.header != "" {
					req.Header.Set(test.header, test.key)
				} else {
					req.Header.Set("Authorization", "Bearer "+test.key)
				}
			}
			rec := httptest.NewRecorder()
			a.srv.Mux.ServeHTTP(rec, req)
			assert.Equal(t, test.status, rec.Code)
			assert.Equal(t, "private, no-store", rec.Header().Get("Cache-Control"))
		})
	}
	_, err := a.repo.GetByID(t.Context(), idOf(f.ghost))
	assert.Error(t, err, "only the admin key's request deleted the recording")
	_, err = a.repo.GetByID(t.Context(), idOf(f.alpha))
	assert.NoError(t, err)
}

func TestProtectedRESTCacheControl(t *testing.T) {
	for _, mode := range []string{"password", "public"} {
		t.Run(mode, func(t *testing.T) {
			a := newAgentHarness(t, mode)
			for _, credential := range []struct {
				name, header, viewer, admin string
			}{
				{"api-key", apiKeyHeader, testViewerKey, testAdminKey},
				{"bearer", "Authorization", "Bearer " + testViewerKey, "Bearer " + testAdminKey},
			} {
				t.Run(credential.name, func(t *testing.T) {
					request := func(method, path, key, body string) *httptest.ResponseRecorder {
						req := httptest.NewRequest(method, "/ocap/api/v1/"+path, strings.NewReader(body))
						req.Header.Set("Content-Type", "application/json")
						if key != "" {
							req.Header.Set(credential.header, key)
						}
						rec := httptest.NewRecorder()
						a.srv.Mux.ServeHTTP(rec, req)
						return rec
					}

					list := request(http.MethodGet, "operations", credential.viewer, "")
					require.Equal(t, http.StatusOK, list.Code)
					if mode == "public" {
						assert.Empty(t, list.Header().Get("Cache-Control"))
					} else {
						assert.Equal(t, "private, no-store", list.Header().Get("Cache-Control"))
					}

					for _, path := range []string{"admin/api-keys", "admin/audit"} {
						authorized := request(http.MethodGet, path, credential.admin, "")
						require.Equal(t, http.StatusOK, authorized.Code)
						assert.Equal(t, "private, no-store", authorized.Header().Get("Cache-Control"))
						denied := request(http.MethodGet, path, credential.viewer, "")
						require.Equal(t, http.StatusUnauthorized, denied.Code)
						assert.Equal(t, "private, no-store", denied.Header().Get("Cache-Control"))
					}

					created := request(http.MethodPost, "admin/api-keys", credential.admin,
						`{"name":"new-`+credential.name+`","role":"viewer"}`)
					require.Equal(t, http.StatusCreated, created.Code, created.Body.String())
					assert.Equal(t, "private, no-store", created.Header().Get("Cache-Control"))
				})
			}
		})
	}
}

func TestRequestRole(t *testing.T) {
	h := Handler{
		setting: Setting{Auth: Auth{Mode: "password"}, API: APIConfig{AdminKeys: []string{testAdminKey}, ViewerKeys: []string{testViewerKey}}},
		jwt:     NewJWTManager(testSecret, 0),
	}
	role := func(header, value string) string {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		if header != "" {
			req.Header.Set(header, value)
		}
		return h.requestRole(req)
	}
	assert.Equal(t, roleNone, role("", ""))
	assert.Equal(t, roleAdmin, role(apiKeyHeader, testAdminKey))
	assert.Equal(t, roleViewer, role("Authorization", "Bearer "+testViewerKey))
	assert.Equal(t, roleNone, role("Authorization", "Bearer "+testAdminKey[:len(testAdminKey)-1]))
	assert.Equal(t, roleNone, role(apiKeyHeader, "wrong"), "a wrong X-API-Key is not retried as a token")

	h.setting.Auth.Mode = "public"
	assert.Equal(t, roleViewer, role("", ""))
	assert.Equal(t, roleViewer, role("Authorization", "Bearer not-a-token"))

	assert.Equal(t, 1, keyIndex("b", []string{"a", "b"}))
	assert.Equal(t, -1, keyIndex("c", []string{"a", "b"}))
	assert.Equal(t, -1, keyIndex("a", nil))
	assert.True(t, roleAllows(roleAdmin, roleAdmin))
	assert.False(t, roleAllows(roleViewer, roleAdmin))
	assert.True(t, roleAllows(roleViewer, roleViewer))
	assert.False(t, roleAllows(roleNone, roleViewer))
}

func TestValidateAPIConfig(t *testing.T) {
	long := strings.Repeat("k", minAPIKeyLength)
	for _, test := range []struct {
		name    string
		api     APIConfig
		wantErr string
	}{
		{"no keys", APIConfig{}, ""},
		{"valid keys", APIConfig{AdminKeys: []string{long + "a"}, ViewerKeys: []string{long + "v"}}, ""},
		{"short", APIConfig{AdminKeys: []string{"short"}}, "api.adminKeys[0] must be at least 16 characters"},
		{"whitespace", APIConfig{ViewerKeys: []string{long + " x"}}, "api.viewerKeys[0] must not contain whitespace"},
		{"secret", APIConfig{ViewerKeys: []string{long + "secret"}}, "must differ from secret"},
		{"admin key matches viewer password", APIConfig{AdminKeys: []string{long + "viewerpw"}}, "api.adminKeys[0] must differ from auth.password"},
		{"reused across roles", APIConfig{AdminKeys: []string{long}, ViewerKeys: []string{long}}, "api.viewerKeys[0] repeats a key already listed in api.adminKeys"},
		{"repeated", APIConfig{AdminKeys: []string{long, long}}, "api.adminKeys[1] repeats"},
		{"negative rate limit", APIConfig{RateLimit: APIRateLimit{ExpensivePerMinute: -1}}, "api.rateLimit values must not be negative"},
		{"short event interval", APIConfig{EventInterval: time.Millisecond}, "api.eventInterval must be at least 1s"},
		{"event interval", APIConfig{EventInterval: time.Minute, AuditRetention: time.Hour}, ""},
		{"negative retention", APIConfig{AuditRetention: -time.Hour}, "api.auditRetention must not be negative"},
		{"public url", APIConfig{PublicURL: "https://ocap.example.test/ocap"}, ""},
		{"public URL credentials", APIConfig{PublicURL: "https://user:example@host.test"}, "api.publicURL"},
		{"public URL query", APIConfig{PublicURL: "https://host.test/base?token=sample"}, "api.publicURL"},
		{"public URL fragment", APIConfig{PublicURL: "https://host.test/#sample"}, "api.publicURL"},
		{"relative public url", APIConfig{PublicURL: "/ocap"}, "api.publicURL must be an absolute http or https URL"},
		{"public url scheme", APIConfig{PublicURL: "ftp://ocap.example.test"}, "api.publicURL"},
		{"unparsable public url", APIConfig{PublicURL: "http://[::1"}, "api.publicURL"},
		{"webhook", APIConfig{Webhooks: []APIWebhook{{URL: "https://hooks.example.test/ocap", Events: []string{eventRecordingSaved}}}}, ""},
		{"webhook url", APIConfig{Webhooks: []APIWebhook{{URL: "hooks.example.test"}}}, "api.webhooks[0].url must be an absolute http or https URL"},
		{"webhook event", APIConfig{Webhooks: []APIWebhook{{URL: "http://hooks.example.test", Events: []string{"recording.renamed"}}}}, `api.webhooks[0].events: unknown event "recording.renamed"`},
	} {
		t.Run(test.name, func(t *testing.T) {
			err := validateAPIConfig(test.api, long+"secret", long+"viewerpw")
			if test.wantErr == "" {
				assert.NoError(t, err)
				return
			}
			assert.ErrorContains(t, err, test.wantErr)
		})
	}
}

func TestNewSettingReadsAPIConfig(t *testing.T) {
	defer viper.Reset()
	t.Run("defaults", func(t *testing.T) {
		viper.Reset()
		dir := t.TempDir()
		t.Chdir(dir)
		require.NoError(t, os.WriteFile(filepath.Join(dir, "setting.json"), []byte(`{"secret": "synthetic-test-secret"}`), 0o644))
		viper.AddConfigPath(dir)
		setting, err := NewSetting()
		require.NoError(t, err)
		assert.True(t, setting.API.Enabled)
		assert.Empty(t, setting.API.AdminKeys)
		assert.Empty(t, setting.API.ViewerKeys)
		assert.Equal(t, APIRateLimit{PerMinute: 120, ExpensivePerMinute: 20}, setting.API.RateLimit)
		assert.Equal(t, 10*time.Second, setting.API.EventInterval)
		assert.Equal(t, 90*24*time.Hour, setting.API.AuditRetention)
		assert.Empty(t, setting.API.Webhooks)
		assert.Empty(t, setting.API.PublicURL)
	})
	t.Run("file", func(t *testing.T) {
		viper.Reset()
		dir := t.TempDir()
		t.Chdir(dir)
		require.NoError(t, os.WriteFile(filepath.Join(dir, "setting.json"), []byte(`{
			"secret": "synthetic-test-secret",
			"api": {"enabled": false, "adminKeys": ["`+testAdminKey+`"], "viewerKeys": ["`+testViewerKey+`"],
				"publicURL": "https://ocap.example.test", "rateLimit": {"perMinute": 30, "expensivePerMinute": 3},
				"webhooks": [{"url": "https://hooks.example.test/a", "secret": "synthetic-hook-secret", "events": ["recording.saved"]}],
				"eventInterval": "30s", "auditRetention": "720h"}
		}`), 0o644))
		viper.AddConfigPath(dir)
		setting, err := NewSetting()
		require.NoError(t, err)
		assert.False(t, setting.API.Enabled)
		assert.Equal(t, []string{testAdminKey}, setting.API.AdminKeys)
		assert.Equal(t, []string{testViewerKey}, setting.API.ViewerKeys)
		assert.Equal(t, "https://ocap.example.test", setting.API.PublicURL)
		assert.Equal(t, APIRateLimit{PerMinute: 30, ExpensivePerMinute: 3}, setting.API.RateLimit)
		assert.Equal(t, []APIWebhook{{URL: "https://hooks.example.test/a", Secret: "synthetic-hook-secret", Events: []string{eventRecordingSaved}}}, setting.API.Webhooks)
		assert.Equal(t, 30*time.Second, setting.API.EventInterval)
		assert.Equal(t, 720*time.Hour, setting.API.AuditRetention)
	})
	t.Run("environment", func(t *testing.T) {
		viper.Reset()
		dir := t.TempDir()
		t.Chdir(dir)
		t.Setenv("OCAP_SECRET", "synthetic-test-secret")
		t.Setenv("OCAP_API_ADMINKEYS", testAdminKey+",synthetic-admin-key-0002")
		setting, err := NewSetting()
		require.NoError(t, err)
		assert.Equal(t, []string{testAdminKey, "synthetic-admin-key-0002"}, setting.API.AdminKeys)
	})
	t.Run("webhooks environment", func(t *testing.T) {
		viper.Reset()
		dir := t.TempDir()
		t.Chdir(dir)
		t.Setenv("OCAP_SECRET", "synthetic-test-secret")
		t.Setenv("OCAP_API_WEBHOOKS", `[{"url":"http://hooks.example.test/b","events":["recording.deleted"]}]`)
		setting, err := NewSetting()
		require.NoError(t, err)
		assert.Equal(t, []APIWebhook{{URL: "http://hooks.example.test/b", Events: []string{eventRecordingDeleted}}}, setting.API.Webhooks)
	})
	t.Run("webhooks environment not JSON", func(t *testing.T) {
		viper.Reset()
		dir := t.TempDir()
		t.Chdir(dir)
		t.Setenv("OCAP_SECRET", "synthetic-test-secret")
		t.Setenv("OCAP_API_WEBHOOKS", `not json`)
		_, err := NewSetting()
		assert.ErrorContains(t, err, "parse OCAP_API_WEBHOOKS")
	})
	t.Run("invalid key", func(t *testing.T) {
		viper.Reset()
		dir := t.TempDir()
		t.Chdir(dir)
		t.Setenv("OCAP_SECRET", "synthetic-test-secret")
		t.Setenv("OCAP_API_VIEWERKEYS", "short")
		_, err := NewSetting()
		assert.ErrorContains(t, err, "api.viewerKeys[0] must be at least 16 characters")
	})
}
