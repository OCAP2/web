package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// createdKey decodes the create_api_key answer.
type createdKey struct {
	Key    apiKeyRecord `json:"key"`
	Secret string       `json:"secret"`
}

func TestAPIKeyStoreLifecycle(t *testing.T) {
	repo := newTestRepo(t)
	store := newAPIKeyStore(repo)
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	store.now = func() time.Time { return now }

	_, ok := store.lookup(t.Context(), "not-a-managed-key")
	assert.False(t, ok, "a key without the prefix is not looked up")

	later := now.Add(48 * time.Hour)
	record, key, err := store.create(t.Context(), newAPIKeyRequest{
		Name: "  ci-bot  ", Role: roleViewer, ExpiresAt: &later, CreatedBy: "config:admin#1",
	})
	require.NoError(t, err)
	assert.True(t, strings.HasPrefix(key, apiKeyPrefix))
	assert.Len(t, key, len(apiKeyPrefix)+43)
	assert.Equal(t, key[:len(apiKeyPrefix)+6], record.Prefix)
	assert.Equal(t, "ci-bot", record.Name)
	assert.Equal(t, []string{}, record.Tools)
	assert.Equal(t, keyActive, record.Status)

	found, ok := store.lookup(t.Context(), key)
	require.True(t, ok)
	assert.Equal(t, record.ID, found.ID)
	keys, err := store.list(t.Context())
	require.NoError(t, err)
	require.Len(t, keys, 1)
	require.NotNil(t, keys[0].LastUsedAt)
	assert.Equal(t, now, *keys[0].LastUsedAt)
	assert.Equal(t, "config:admin#1", keys[0].CreatedBy)

	// A second use within a minute is not written.
	now = now.Add(30 * time.Second)
	_, ok = store.lookup(t.Context(), key)
	require.True(t, ok)
	keys, _ = store.list(t.Context())
	assert.Equal(t, now.Add(-30*time.Second), *keys[0].LastUsedAt)
	now = now.Add(time.Minute)
	_, ok = store.lookup(t.Context(), key)
	require.True(t, ok)
	keys, _ = store.list(t.Context())
	assert.Equal(t, now, *keys[0].LastUsedAt)

	_, ok = store.lookup(t.Context(), key+"x")
	assert.False(t, ok)

	now = later
	_, ok = store.lookup(t.Context(), key)
	assert.False(t, ok, "an expired key stops working")
	keys, _ = store.list(t.Context())
	assert.Equal(t, keyExpired, keys[0].Status)

	revoked, err := store.revoke(t.Context(), record.ID)
	require.NoError(t, err)
	assert.True(t, revoked)
	revoked, err = store.revoke(t.Context(), record.ID)
	require.NoError(t, err)
	assert.False(t, revoked, "a key is revoked once")
	keys, _ = store.list(t.Context())
	assert.Equal(t, keyRevoked, keys[0].Status)
	require.NotNil(t, keys[0].RevokedAt)
}

func TestAPIKeyStoreRefusesInvalidKeys(t *testing.T) {
	repo := newTestRepo(t)
	store := newAPIKeyStore(repo)
	past := time.Now().Add(-time.Hour)
	for _, test := range []struct {
		req  newAPIKeyRequest
		want string
	}{
		{newAPIKeyRequest{Name: " ", Role: roleViewer}, "a name takes 1 to 64 characters"},
		{newAPIKeyRequest{Name: strings.Repeat("n", maxAPIKeyNameLen+1), Role: roleViewer}, "a name takes"},
		{newAPIKeyRequest{Name: "bot", Role: "owner"}, "role must be viewer or admin"},
		{newAPIKeyRequest{Name: "bot", Role: roleAdmin, ExpiresAt: &past}, "expiry must be in the future"},
	} {
		_, _, err := store.create(t.Context(), test.req)
		var invalid *apiKeyInvalid
		require.ErrorAs(t, err, &invalid)
		assert.Equal(t, test.want, invalid.Error()[:len(test.want)])
		assert.False(t, invalid.conflict)
	}

	_, _, err := store.create(t.Context(), newAPIKeyRequest{Name: "bot", Role: roleViewer})
	require.NoError(t, err)
	_, _, err = store.create(t.Context(), newAPIKeyRequest{Name: "bot", Role: roleAdmin})
	var invalid *apiKeyInvalid
	require.ErrorAs(t, err, &invalid)
	assert.True(t, invalid.conflict)
	assert.Equal(t, `a key named "bot" exists`, invalid.Error())

	store.random = func([]byte) (int, error) { return 0, errors.New("no entropy") }
	_, _, err = store.create(t.Context(), newAPIKeyRequest{Name: "other", Role: roleViewer})
	require.ErrorContains(t, err, "generate key: no entropy")
}

func TestAPIKeyStoreDatabaseFailures(t *testing.T) {
	repo := newTestRepo(t)
	store := newAPIKeyStore(repo)
	_, key, err := store.create(t.Context(), newAPIKeyRequest{Name: "bot", Role: roleViewer})
	require.NoError(t, err)

	// The last-used write fails while the key still works.
	breakQueries(t, repo, `CREATE TRIGGER no_touch BEFORE UPDATE ON api_keys BEGIN SELECT RAISE(ABORT, 'read only'); END`)
	_, ok := store.lookup(t.Context(), key)
	assert.True(t, ok)
	_, err = store.revoke(t.Context(), 1)
	require.ErrorContains(t, err, "read only")

	breakQueries(t, repo, `CREATE TEMP VIEW api_keys AS SELECT 'x' AS id, '' AS name, '' AS role, '' AS key_hash, '' AS key_prefix,
		'[]' AS tools, '' AS created_at, '' AS created_by, NULL AS expires_at, NULL AS last_used_at, NULL AS revoked_at`)
	_, err = repo.ListAPIKeys(t.Context())
	require.Error(t, err, "a row that does not scan fails the list")

	breakQueries(t, repo, `DROP VIEW temp.api_keys`, `CREATE TEMP VIEW api_keys AS SELECT 1 AS id, '' AS name, '' AS role, '' AS key_hash, '' AS key_prefix,
		'not json' AS tools, '' AS created_at, '' AS created_by, NULL AS expires_at, NULL AS last_used_at, NULL AS revoked_at`)
	_, err = repo.ListAPIKeys(t.Context())
	require.ErrorContains(t, err, "key 1 tools")

	require.NoError(t, repo.Close())
	fresh := newAPIKeyStore(repo)
	_, ok = fresh.lookup(t.Context(), key)
	assert.False(t, ok, "keys that cannot be loaded match nothing")
	_, err = fresh.list(t.Context())
	require.Error(t, err)
	_, _, err = fresh.create(t.Context(), newAPIKeyRequest{Name: "late", Role: roleViewer})
	require.Error(t, err)
	var invalid *apiKeyInvalid
	assert.False(t, errors.As(err, &invalid))
	_, err = fresh.revoke(t.Context(), 1)
	require.Error(t, err)
}

func TestManagedKeysThroughTheAgentAPI(t *testing.T) {
	a := newAgentHarness(t, "password")
	a.seedArchive()

	status, env := a.call("create_api_key", testAdminKey, map[string]any{
		"name": "events-bot", "role": "viewer", "tools": []string{"recent_events", "whoami", "whoami"}, "expiresInDays": 30,
	})
	require.Equal(t, http.StatusOK, status, env.Error)
	created := data[createdKey](t, env)
	assert.Equal(t, []string{"recent_events", "whoami"}, created.Key.Tools)
	assert.Equal(t, "config:admin#1", created.Key.CreatedBy)
	require.NotNil(t, created.Key.ExpiresAt)
	assert.Contains(t, env.Summary, "it is not shown again")

	// The scoped key calls its tools and nothing else.
	status, env = a.call("whoami", created.Secret, nil)
	require.Equal(t, http.StatusOK, status)
	who := data[map[string]any](t, env)
	assert.Equal(t, "key:events-bot", who["subject"])
	assert.Equal(t, true, who["scoped"])
	assert.Equal(t, []any{"whoami", "recent_events"}, who["tools"], "in catalog order")
	assert.Equal(t, "This request acts as viewer, limited to 2 tools.", env.Summary)
	status, env = a.call("search_recordings", created.Secret, nil)
	assert.Equal(t, http.StatusForbidden, status)
	assert.Equal(t, "the key events-bot is not allowed to call search_recordings", env.Error.Message)
	assert.Equal(t, "this key may call: recent_events, whoami", env.Error.Hint)
	rec := a.serve(http.MethodGet, "/ocap/api/v1/operations", created.Secret, "")
	assert.Equal(t, http.StatusUnauthorized, rec.Code, "a scoped key opens no REST route")

	// An unscoped viewer key works on REST and on every viewer tool.
	status, env = a.call("create_api_key", testAdminKey, map[string]any{"name": "reader", "role": "viewer"})
	require.Equal(t, http.StatusOK, status)
	reader := data[createdKey](t, env)
	status, _ = a.call("search_recordings", reader.Secret, nil)
	assert.Equal(t, http.StatusOK, status)
	rec = a.serve(http.MethodGet, "/ocap/api/v1/operations", reader.Secret, "")
	assert.Equal(t, http.StatusOK, rec.Code)
	status, env = a.call("list_api_keys", reader.Secret, nil)
	assert.Equal(t, http.StatusForbidden, status)
	assert.Contains(t, env.Error.Message, "acts as viewer")

	status, env = a.call("list_api_keys", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, "2 managed keys, 2 active.", env.Summary)
	listed := data[struct {
		Keys       []apiKeyRecord `json:"keys"`
		ConfigKeys map[string]int `json:"configKeys"`
	}](t, env)
	assert.Equal(t, map[string]int{"admin": 1, "viewer": 1}, listed.ConfigKeys)
	require.Len(t, listed.Keys, 2)
	assert.Equal(t, "reader", listed.Keys[0].Name, "newest first")
	assert.NotContains(t, string(env.Data), reader.Secret)

	for _, test := range []struct {
		args   map[string]any
		status int
		want   string
	}{
		{map[string]any{"name": "reader", "role": "viewer"}, http.StatusConflict, `a key named "reader" exists`},
		{map[string]any{"name": "x", "role": "viewer", "tools": []string{"nope"}}, http.StatusBadRequest, `there is no tool named "nope"`},
		{map[string]any{"name": "x", "role": "viewer", "tools": []string{"list_api_keys"}}, http.StatusBadRequest, "list_api_keys needs the admin role"},
		{map[string]any{"name": " ", "role": "viewer"}, http.StatusBadRequest, "a name takes 1 to 64 characters"},
	} {
		status, env = a.call("create_api_key", testAdminKey, test.args)
		assert.Equal(t, test.status, status, test.args)
		assert.Contains(t, env.Error.Message, test.want)
	}

	status, env = a.call("revoke_api_key", testAdminKey, map[string]any{"id": reader.Key.ID})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, "Key "+strconv.FormatInt(reader.Key.ID, 10)+" revoked.", env.Summary)
	status, _ = a.call("search_recordings", reader.Secret, nil)
	assert.Equal(t, http.StatusUnauthorized, status, "a revoked key stops working at once")
	status, _ = a.call("revoke_api_key", testAdminKey, map[string]any{"id": reader.Key.ID})
	assert.Equal(t, http.StatusNotFound, status)

	breakQueries(t, a.repo, `CREATE TEMP VIEW api_keys AS SELECT 1 AS x`)
	status, _ = a.call("list_api_keys", testAdminKey, nil)
	assert.Equal(t, http.StatusInternalServerError, status)
	status, _ = a.call("create_api_key", testAdminKey, map[string]any{"name": "late", "role": "viewer"})
	assert.Equal(t, http.StatusInternalServerError, status)
	status, _ = a.call("revoke_api_key", testAdminKey, map[string]any{"id": 1})
	assert.Equal(t, http.StatusInternalServerError, status)
}

func TestManagedKeysThroughTheAdminRoutes(t *testing.T) {
	a := newAgentHarness(t, "password")
	post := func(body string) *httptest.ResponseRecorder {
		return a.serve(http.MethodPost, "/ocap/api/v1/admin/api-keys", testAdminKey, body)
	}

	rec := post(`{"name":"uploader","role":"admin","expiresAt":"2999-01-01T00:00:00Z","tools":["list_jobs"]}`)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	var created CreatedAPIKey
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &created))
	assert.Equal(t, []string{"list_jobs"}, created.Key.Tools)
	assert.Equal(t, time.Date(2999, 1, 1, 0, 0, 0, 0, time.UTC), *created.Key.ExpiresAt)

	for body, want := range map[string]int{
		`not json`: http.StatusBadRequest,
		`{"name":"x","role":"viewer","expiresAt":"tomorrow"}`: http.StatusBadRequest,
		`{"name":"x","role":"owner"}`:                         http.StatusBadRequest,
		`{"name":"uploader","role":"viewer"}`:                 http.StatusConflict,
	} {
		assert.Equal(t, want, post(body).Code, body)
	}

	rec = a.serve(http.MethodGet, "/ocap/api/v1/admin/api-keys", testAdminKey, "")
	require.Equal(t, http.StatusOK, rec.Code)
	var list APIKeyList
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &list))
	require.Len(t, list.Keys, 1)
	assert.Equal(t, 1, list.ConfigKeys.Admin)
	assert.Equal(t, 1, list.ConfigKeys.Viewer)
	assert.Equal(t, len(a.h.agentToolSet.tools), len(list.Tools))
	assert.Equal(t, APIKeyTool{Name: "server_overview", Title: "Server overview", Access: roleViewer}, list.Tools[0])

	id := strconv.FormatInt(created.Key.ID, 10)
	assert.Equal(t, http.StatusUnauthorized, a.serve(http.MethodDelete, "/ocap/api/v1/admin/api-keys/"+id, testViewerKey, "").Code)
	assert.Equal(t, http.StatusBadRequest, a.serve(http.MethodDelete, "/ocap/api/v1/admin/api-keys/abc", testAdminKey, "").Code)
	assert.Equal(t, http.StatusNoContent, a.serve(http.MethodDelete, "/ocap/api/v1/admin/api-keys/"+id, testAdminKey, "").Code)
	assert.Equal(t, http.StatusNotFound, a.serve(http.MethodDelete, "/ocap/api/v1/admin/api-keys/"+id, testAdminKey, "").Code)

	breakQueries(t, a.repo, `CREATE TEMP VIEW api_keys AS SELECT 1 AS x`)
	assert.Equal(t, http.StatusInternalServerError, a.serve(http.MethodGet, "/ocap/api/v1/admin/api-keys", testAdminKey, "").Code)
	assert.Equal(t, http.StatusInternalServerError, post(`{"name":"late","role":"viewer"}`).Code)
}

func TestScopedKeysNeedTheAgentAPI(t *testing.T) {
	h := &Handler{apiKeys: newAPIKeyStore(newTestRepo(t))}
	_, _, err := h.createAPIKey(t.Context(), principal{}, newAPIKeyRequest{Name: "bot", Role: roleViewer, Tools: []string{"whoami"}})
	require.ErrorContains(t, err, "while the agent API is enabled")
	_, _, err = h.createAPIKey(t.Context(), principal{}, newAPIKeyRequest{Name: "bot", Role: roleViewer, Tools: []string{" "}})
	require.NoError(t, err, "blank tool names are dropped")
	keys, err := h.apiKeys.list(t.Context())
	require.NoError(t, err)
	require.Len(t, keys, 1)
	assert.Equal(t, []string{}, keys[0].Tools)
}

func TestPrincipals(t *testing.T) {
	h := &Handler{
		setting: Setting{Auth: Auth{Mode: "password"}, API: APIConfig{AdminKeys: []string{testAdminKey}, ViewerKeys: []string{"other-viewer-key-01", testViewerKey}}},
		jwt:     NewJWTManager(testSecret, time.Hour),
	}
	principalOf := func(header, value string) principal {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		if header != "" {
			req.Header.Set(header, value)
		}
		return h.requestPrincipal(req)
	}
	assert.Equal(t, principal{role: roleAdmin, subject: "config:admin#1"}, principalOf(apiKeyHeader, testAdminKey))
	assert.Equal(t, principal{role: roleViewer, subject: "config:viewer#2"}, principalOf("Authorization", "Bearer "+testViewerKey))
	assert.Equal(t, principal{role: roleNone, subject: "anonymous"}, principalOf(apiKeyHeader, "ocap_unknown"), "no key store: an unknown key is no key")

	token, err := h.jwt.Create("76561198000000001", WithRole(roleAdmin))
	require.NoError(t, err)
	assert.Equal(t, principal{role: roleAdmin, subject: "login:76561198000000001"}, principalOf("Authorization", "Bearer "+token))
	token, err = h.jwt.Create("76561198000000002")
	require.NoError(t, err)
	assert.Equal(t, principal{role: roleViewer, subject: "login:76561198000000002"}, principalOf("Authorization", "Bearer "+token))

	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "192.0.2.7:5000"
	assert.Equal(t, "ip:192.0.2.7", principal{subject: "anonymous"}.rateKey(req))
	req.RemoteAddr = "192.0.2.8"
	assert.Equal(t, "ip:192.0.2.8", principal{subject: "anonymous"}.rateKey(req))
	assert.Equal(t, "key:bot", principal{subject: "key:bot"}.rateKey(req))

	scoped := principal{tools: []string{"whoami"}}
	assert.True(t, scoped.scoped())
	assert.True(t, scoped.allowsTool("whoami"))
	assert.False(t, scoped.allowsTool("search_recordings"))
	assert.True(t, principal{}.allowsTool("anything"))
}

// A key cannot make one that reaches further or lasts longer than itself.
func TestNewKeysStayWithinTheirIssuersAuthority(t *testing.T) {
	a := newAgentHarness(t, "password")
	create := func(key string, args map[string]any) createdKey {
		t.Helper()
		status, env := a.call("create_api_key", key, args)
		require.Equal(t, http.StatusOK, status, env.Error)
		return data[createdKey](t, env)
	}

	scoped := create(testAdminKey, map[string]any{"name": "delegate", "role": "admin", "tools": []string{"create_api_key"}})
	status, env := a.call("create_api_key", scoped.Secret, map[string]any{"name": "broader", "role": "admin"})
	assert.Equal(t, http.StatusForbidden, status)
	assert.Equal(t, "forbidden", env.Error.Code)
	assert.Equal(t, "a key limited to tools cannot create keys", env.Error.Message)
	keys, err := a.h.apiKeys.list(t.Context())
	require.NoError(t, err)
	require.Len(t, keys, 1, "no broader key is stored")
	rec := a.serve(http.MethodPost, "/ocap/api/v1/admin/api-keys", scoped.Secret, `{"name":"broader","role":"admin"}`)
	assert.Equal(t, http.StatusUnauthorized, rec.Code, "nor through REST")

	expiring := create(testAdminKey, map[string]any{"name": "temporary", "role": "admin", "expiresInDays": 7})
	require.NotNil(t, expiring.Key.ExpiresAt)
	for name, args := range map[string]map[string]any{
		"forever": {"name": "forever", "role": "admin"},
		"longer":  {"name": "longer", "role": "admin", "expiresInDays": 30},
	} {
		child := create(expiring.Secret, args)
		require.NotNil(t, child.Key.ExpiresAt, name)
		// The stored expiry is read back to the second, never later.
		assert.False(t, child.Key.ExpiresAt.After(*expiring.Key.ExpiresAt), name)
		assert.WithinDuration(t, *expiring.Key.ExpiresAt, *child.Key.ExpiresAt, time.Second, name)
		assert.Equal(t, "key:temporary", child.Key.CreatedBy)
	}
	shorter := create(expiring.Secret, map[string]any{"name": "shorter", "role": "viewer", "expiresInDays": 1})
	assert.True(t, shorter.Key.ExpiresAt.Before(*expiring.Key.ExpiresAt))

	rec = a.serve(http.MethodPost, "/ocap/api/v1/admin/api-keys", expiring.Secret, `{"name":"rest","role":"admin"}`)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	var rest CreatedAPIKey
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &rest))
	require.NotNil(t, rest.Key.ExpiresAt)
	assert.WithinDuration(t, *expiring.Key.ExpiresAt, *rest.Key.ExpiresAt, time.Second)
}
