package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// auditPage lists the audit log through the agent API.
func (a *agentHarness) auditPage(args map[string]any) (int, []auditEntry) {
	a.t.Helper()
	status, env := a.call("audit_log", testAdminKey, args)
	require.Equal(a.t, http.StatusOK, status, env.Error)
	page := data[struct {
		Entries []auditEntry `json:"entries"`
		Total   int          `json:"total"`
	}](a.t, env)
	return page.Total, page.Entries
}

// listAudit returns a page of the log and the number of matching entries.
func listAudit(t *testing.T, repo *RepoOperation, filter auditFilter) ([]auditEntry, int, error) {
	t.Helper()
	page, err := repo.ListAudit(t.Context(), filter)
	if err != nil {
		return nil, 0, err
	}
	return page.Entries, page.Total, nil
}

// Reading the log with the tool adds to it, so pages continue from an entry.
func TestAuditPagesMoveForwardWhileTheLogGrows(t *testing.T) {
	a := newAgentHarness(t, "password")
	req := httptest.NewRequest(http.MethodPost, "/", nil)
	for _, action := range []string{"first", "second", "third"} {
		a.h.recordAudit(req, principal{role: roleAdmin, subject: "synthetic"}, action, nil, http.StatusOK, "", time.Now())
	}
	var read []string
	args := map[string]any{"limit": 1, "subject": "synthetic"}
	for args != nil {
		status, env := a.call("audit_log", testAdminKey, args)
		require.Equal(t, http.StatusOK, status, env.Error)
		page := data[AuditPage](t, env)
		require.Len(t, page.Entries, 1)
		assert.Equal(t, 3, page.Total)
		read = append(read, page.Entries[0].Action)
		args = nil
		if len(env.Next) > 0 {
			args = env.Next[0].Arguments
			assert.EqualValues(t, page.NextBeforeID, args["beforeId"])
		}
	}
	assert.Equal(t, []string{"third", "second", "first"}, read)

	// Unfiltered, each call sees its predecessors at the top and still moves on.
	before, seen := int64(0), map[int64]bool{}
	for range 5 {
		query := fmt.Sprintf("?limit=1&beforeId=%d", before)
		if before == 0 {
			query = "?limit=1"
		}
		status, env := a.get("audit_log", query, testAdminKey)
		require.Equal(t, http.StatusOK, status, env.Error)
		page := data[AuditPage](t, env)
		require.Len(t, page.Entries, 1)
		require.False(t, seen[page.Entries[0].ID], "entry %d came twice", page.Entries[0].ID)
		seen[page.Entries[0].ID] = true
		before = page.NextBeforeID
	}

	status, env := a.call("audit_log", testAdminKey, map[string]any{"offset": 1})
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "unknown_argument", env.Error.Code)

	// The admin page's route pages the same way while tools are called.
	var page AuditPage
	query := "?limit=2&subject=synthetic"
	rec := a.serve(http.MethodGet, "/ocap/api/v1/admin/audit"+query, testAdminKey, "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &page))
	a.h.recordAudit(req, principal{role: roleAdmin, subject: "synthetic"}, "fourth", nil, http.StatusOK, "", time.Now())
	rec = a.serve(http.MethodGet, fmt.Sprintf("/ocap/api/v1/admin/audit%s&beforeId=%d", query, page.NextBeforeID), testAdminKey, "")
	page = AuditPage{}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &page))
	require.Len(t, page.Entries, 1)
	assert.Equal(t, "first", page.Entries[0].Action)
	assert.Zero(t, page.NextBeforeID)
	rec = a.serve(http.MethodGet, "/ocap/api/v1/admin/audit?beforeId=x", testAdminKey, "")
	assert.Equal(t, http.StatusBadRequest, rec.Code)
}

func TestAuditRecordsAdminAndMutatingCalls(t *testing.T) {
	a := newAgentHarness(t, "public")
	fixed := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	a.h.now = func() time.Time { return fixed }
	f := a.seedArchive()

	// A viewer read is not recorded.
	status, _ := a.call("search_recordings", "", nil)
	require.Equal(t, http.StatusOK, status)
	// An admin tool is, with its outcome.
	status, _ = a.call("edit_recording", testAdminKey, map[string]any{"id": f.alpha.ID, "tag": "TvT"})
	require.Equal(t, http.StatusOK, status)
	// So is a refused one.
	status, _ = a.call("delete_recordings", testViewerKey, map[string]any{"filenames": []string{"x"}, "password": "hunter2"})
	require.Equal(t, http.StatusForbidden, status)

	total, entries := a.auditPage(nil)
	require.Equal(t, 2, total)
	refused, edit := entries[0], entries[1]
	assert.Equal(t, "delete_recordings", refused.Action)
	assert.Equal(t, "config:viewer#1", refused.Subject)
	assert.Equal(t, roleViewer, refused.Role)
	assert.Equal(t, http.StatusForbidden, refused.Status)
	assert.False(t, refused.OK)
	assert.Equal(t, "forbidden", refused.ErrorCode)
	assert.Empty(t, refused.Arguments, "a refused call's body is not stored")
	assert.Equal(t, "192.0.2.1", refused.ClientIP)
	assert.Equal(t, fixed, refused.At)

	assert.Equal(t, "edit_recording", edit.Action)
	assert.Equal(t, "config:admin#1", edit.Subject)
	assert.True(t, edit.OK)
	assert.Empty(t, edit.ErrorCode)

	total, entries = a.auditPage(map[string]any{"failed": true})
	assert.Equal(t, 1, total)
	assert.Equal(t, "delete_recordings", entries[0].Action)
	total, _ = a.auditPage(map[string]any{"subject": "ADMIN#", "action": "edit_"})
	assert.Equal(t, 1, total, "filters match a part, in any case")
	total, _ = a.auditPage(map[string]any{"action": "%"})
	assert.Equal(t, 0, total, "a wildcard character is matched literally")
	total, entries = a.auditPage(map[string]any{"limit": 1, "beforeId": entries[0].ID})
	// The audit_log calls above were recorded too: they are admin tools.
	assert.Equal(t, 6, total)
	require.Len(t, entries, 1)
}

func TestAuditRecordsAdminRESTWrites(t *testing.T) {
	a := newAgentHarness(t, "password")
	f := a.seedArchive()

	rec := a.serve(http.MethodGet, "/ocap/api/v1/admin/api-keys", testAdminKey, "")
	require.Equal(t, http.StatusOK, rec.Code)
	rec = a.serve(http.MethodPost, "/ocap/api/v1/admin/api-keys", testAdminKey, `{"name":"bot","role":"viewer"}`)
	require.Equal(t, http.StatusCreated, rec.Code)
	rec = a.serve(http.MethodPost, "/ocap/api/v1/admin/api-keys", testAdminKey, `{"name":"bot","role":"viewer"}`)
	require.Equal(t, http.StatusConflict, rec.Code)
	rec = a.serve(http.MethodDelete, "/ocap/api/v1/operations/"+idOf(f.alpha), testAdminKey, "")
	require.Equal(t, http.StatusNoContent, rec.Code)

	rec = a.serve(http.MethodGet, "/ocap/api/v1/admin/audit?limit=10", testAdminKey, "")
	require.Equal(t, http.StatusOK, rec.Code)
	var page AuditPage
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &page))
	require.Equal(t, 3, page.Total, "reads are not recorded")
	assert.Equal(t, "DELETE /api/v1/operations/"+idOf(f.alpha), page.Entries[0].Action)
	assert.Equal(t, http.StatusNoContent, page.Entries[0].Status)
	assert.Equal(t, http.StatusConflict, page.Entries[1].Status)
	assert.False(t, page.Entries[1].OK)
	assert.Equal(t, "POST /api/v1/admin/api-keys", page.Entries[2].Action)
	assert.Equal(t, http.StatusCreated, page.Entries[2].Status)

	rec = a.serve(http.MethodGet, "/ocap/api/v1/admin/audit?failed=true&subject=admin&action=api-keys", testAdminKey, "")
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &page))
	assert.Equal(t, 1, page.Total)
	rec = a.serve(http.MethodGet, "/ocap/api/v1/admin/audit", testAdminKey, "")
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &page))
	assert.Len(t, page.Entries, 3, "the default page holds them all")

	for _, query := range []string{"?limit=500", "?limit=x", "?beforeId=-1"} {
		assert.Equal(t, http.StatusBadRequest, a.serve(http.MethodGet, "/ocap/api/v1/admin/audit"+query, testAdminKey, "").Code, query)
	}
	assert.Equal(t, http.StatusUnauthorized, a.serve(http.MethodGet, "/ocap/api/v1/admin/audit", testViewerKey, "").Code)

	breakQueries(t, a.repo, `CREATE TEMP VIEW api_audit AS SELECT 1 AS x`)
	assert.Equal(t, http.StatusInternalServerError, a.serve(http.MethodGet, "/ocap/api/v1/admin/audit", testAdminKey, "").Code)
	status, _ := a.call("audit_log", testAdminKey, nil)
	assert.Equal(t, http.StatusInternalServerError, status)
}

// The audit log names the principal the guard authorized, taken before the
// handler ran: a managed admin key that revokes itself is still named, and a
// scoped key sent beside a login token, which the REST guard ignores, is not.
func TestAuditNamesTheAuthorizedPrincipal(t *testing.T) {
	a := newAgentHarness(t, "password")
	rec := a.serve(http.MethodPost, "/ocap/api/v1/admin/api-keys", testAdminKey, `{"name":"selfie","role":"admin"}`)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	var self createdKey
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &self))
	rec = a.serve(http.MethodDelete, "/ocap/api/v1/admin/api-keys/"+strconv.FormatInt(self.Key.ID, 10), self.Secret, "")
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())

	rec = a.serve(http.MethodPost, "/ocap/api/v1/admin/api-keys", testAdminKey, `{"name":"scoped","role":"admin","tools":["server_status"]}`)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	var scoped createdKey
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &scoped))
	login, err := NewJWTManager(testSessionSecret, time.Hour).Create("synthetic-admin", WithRole(roleAdmin))
	require.NoError(t, err)
	req := httptest.NewRequest(http.MethodPost, "/ocap/api/v1/admin/api-keys", strings.NewReader(`{"name":"issued","role":"viewer"}`))
	req.Header.Set(apiKeyHeader, scoped.Secret)
	req.Header.Set("Authorization", "Bearer "+login)
	mixed := httptest.NewRecorder()
	a.srv.Mux.ServeHTTP(mixed, req)
	require.Equal(t, http.StatusCreated, mixed.Code, mixed.Body.String())
	var issued createdKey
	require.NoError(t, json.Unmarshal(mixed.Body.Bytes(), &issued))
	assert.Equal(t, "login:synthetic-admin", issued.Key.CreatedBy, "the issuer is the login the guard authorized")

	_, entries := a.auditPage(nil)
	require.Len(t, entries, 4)
	assert.Equal(t, "DELETE /api/v1/admin/api-keys/"+strconv.FormatInt(self.Key.ID, 10), entries[2].Action)
	assert.Equal(t, "key:selfie", entries[2].Subject, "a key that revoked itself is named")
	assert.Equal(t, roleAdmin, entries[2].Role)
	assert.Equal(t, "login:synthetic-admin", entries[0].Subject)
}

func TestAuditMiddlewareDefaultsToOK(t *testing.T) {
	a := newAgentHarness(t, "password")
	handler := a.h.auditAdminWrites(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	req := httptest.NewRequest(http.MethodPut, "/ocap/api/v1/auth/allowlist/1", nil)
	req.Header.Set(apiKeyHeader, testAdminKey)
	handler.ServeHTTP(httptest.NewRecorder(), req)
	written := a.h.auditAdminWrites(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("ok"))
		w.WriteHeader(http.StatusTeapot) // ignored: the status was sent with the body
	}))
	written.ServeHTTP(httptest.NewRecorder(), req)
	total, entries := a.auditPage(nil)
	require.Equal(t, 2, total)
	for _, e := range entries {
		assert.Equal(t, http.StatusOK, e.Status)
		assert.Equal(t, "PUT /api/v1/auth/allowlist/1", e.Action)
	}
}

func TestAuditPrunesOldEntries(t *testing.T) {
	a := newAgentHarness(t, "public")
	a.h.setting.API.AuditRetention = 24 * time.Hour
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	a.h.now = func() time.Time { return now }
	req := httptest.NewRequest(http.MethodPost, "/", nil)
	p := principal{role: roleAdmin, subject: "config:admin#1"}

	a.h.recordAudit(req, p, "old", nil, http.StatusOK, "", now)
	now = now.Add(48 * time.Hour)
	a.h.auditWrites.Store(auditPruneEvery - 1)
	a.h.recordAudit(req, p, "new", nil, http.StatusOK, "", now)
	entries, total, err := listAudit(t, a.repo, auditFilter{Limit: 10})
	require.NoError(t, err)
	require.Equal(t, 1, total, "the hundredth write prunes the entries past retention")
	assert.Equal(t, "new", entries[0].Action)
	assert.Equal(t, map[string]any{}, entries[0].Arguments)

	// With retention 0 nothing is pruned.
	a.h.setting.API.AuditRetention = 0
	a.h.auditWrites.Store(auditPruneEvery - 1)
	now = now.Add(480 * time.Hour)
	a.h.recordAudit(req, p, "newer", nil, http.StatusOK, "", now)
	_, total, err = listAudit(t, a.repo, auditFilter{Limit: 10})
	require.NoError(t, err)
	assert.Equal(t, 2, total)

	// A prune that fails is logged.
	a.h.setting.API.AuditRetention = time.Hour
	a.h.auditWrites.Store(auditPruneEvery - 1)
	breakQueries(t, a.repo, `CREATE TRIGGER no_delete BEFORE DELETE ON api_audit BEGIN SELECT RAISE(ABORT, 'kept'); END`)
	a.h.recordAudit(req, p, "kept", nil, http.StatusOK, "", now)
	_, total, err = listAudit(t, a.repo, auditFilter{Limit: 10})
	require.NoError(t, err)
	assert.Equal(t, 3, total)

	// A write that fails is logged; the call it describes stands.
	breakQueries(t, a.repo, `CREATE TRIGGER no_insert BEFORE INSERT ON api_audit BEGIN SELECT RAISE(ABORT, 'full'); END`)
	a.h.recordAudit(req, p, "lost", nil, http.StatusOK, "", now)
	_, total, err = listAudit(t, a.repo, auditFilter{Limit: 10})
	require.NoError(t, err)
	assert.Equal(t, 3, total)
}

func TestAuditRepositoryFailures(t *testing.T) {
	repo := newTestRepo(t)
	breakQueries(t, repo, `CREATE TEMP VIEW api_audit AS SELECT 1 AS x`)
	_, err := repo.ListAudit(t.Context(), auditFilter{Limit: 10, Subject: "x"})
	require.Error(t, err, "the count fails")
	breakQueries(t, repo, `DROP VIEW temp.api_audit`, `CREATE TEMP VIEW api_audit AS SELECT 0 AS ok, '' AS subject, '' AS action`)
	_, err = repo.ListAudit(t.Context(), auditFilter{Limit: 10})
	require.Error(t, err, "the page query fails after the count")

	breakQueries(t, repo, `DROP VIEW temp.api_audit`, `CREATE TEMP VIEW api_audit AS SELECT 'x' AS id, '' AS at, '' AS subject, '' AS role,
		'' AS action, '{}' AS arguments, 200 AS status, 1 AS ok, '' AS error_code, 0 AS duration_ms, '' AS client_ip`)
	_, err = repo.ListAudit(t.Context(), auditFilter{Limit: 10})
	require.Error(t, err, "a row that does not scan fails the list")

	require.NoError(t, repo.Close())
	_, err = repo.PruneAudit(t.Context(), time.Now())
	require.Error(t, err)
}

func TestRedactArgumentsAndClientHost(t *testing.T) {
	assert.Equal(t, map[string]any{"Secret": "[redacted]", "apiToken": "[redacted]", "name": "x"},
		redactArguments(map[string]any{"Secret": "s", "apiToken": "t", "name": "x"}))
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "198.51.100.4"
	assert.Equal(t, "198.51.100.4", clientHost(req))
	assert.False(t, (&Handler{}).clock().IsZero())
}

// Refused calls need no credential, so what they write is bounded and holds
// nothing they sent.
func TestAuditBoundsRefusedCalls(t *testing.T) {
	a := newAgentHarness(t, "password")
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	a.h.now = func() time.Time { return now }
	body := map[string]any{"filenames": []string{strings.Repeat("x", 4000)}, "nested": map[string]any{"password": "hunter2"}}
	refuse := func(n int) {
		for range n {
			status, _ := a.call("delete_recordings", "", body)
			require.Equal(t, http.StatusUnauthorized, status)
		}
	}
	entries := func() []auditEntry {
		stored, _, err := listAudit(t, a.repo, auditFilter{Limit: 1000})
		require.NoError(t, err)
		return stored
	}

	refuse(3 * rejectedAuditsPerMinute)
	require.Len(t, entries(), rejectedAuditsPerMinute)
	for _, e := range entries() {
		assert.Equal(t, map[string]any{}, e.Arguments)
		assert.Equal(t, "unauthorized", e.ErrorCode)
	}

	// Calls with a credential do not share that budget.
	status, _ := a.call("list_jobs", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status)
	require.Len(t, entries(), rejectedAuditsPerMinute+1)

	now = now.Add(time.Minute / rejectedAuditsPerMinute)
	refuse(5)
	require.Len(t, entries(), rejectedAuditsPerMinute+2, "the budget refills slowly")
}

// Only arguments the tool declares, as validated, are stored.
func TestAuditStoresValidatedArgumentsOnly(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()
	latest := func() auditEntry {
		stored, _, err := listAudit(t, a.repo, auditFilter{Limit: 1})
		require.NoError(t, err)
		require.Len(t, stored, 1)
		return stored[0]
	}

	status, _ := a.call("edit_recording", testAdminKey, map[string]any{"id": f.alpha.ID, "tag": "TvT"})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, map[string]any{"id": idOf(f.alpha), "tag": "TvT"}, latest().Arguments, "no defaults are added")

	status, _ = a.call("edit_recording", testAdminKey, map[string]any{"id": f.alpha.ID, "secretNested": map[string]any{"password": "hunter2"}})
	require.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, map[string]any{}, latest().Arguments, "a rejected body is not stored")
}

func TestAuditRetentionWithoutNewWrites(t *testing.T) {
	path := filepath.Join(t.TempDir(), "operations.db")
	repo, err := NewRepoOperation(path)
	require.NoError(t, err)
	now := time.Now().UTC()
	for _, at := range []time.Time{now.Add(-24 * time.Hour), now.Add(time.Hour)} {
		require.NoError(t, repo.InsertAudit(t.Context(), auditEntry{At: at, Action: "synthetic", Subject: "caller", Role: "admin", Status: 200}))
	}
	require.NoError(t, repo.Close())
	repo, err = NewRepoOperation(path)
	require.NoError(t, err)
	defer repo.Close()
	h := &Handler{repoOperation: repo, now: func() time.Time { return now }}
	h.setting.API.AuditRetention = 2 * time.Hour
	h.startAuditRetention()
	count := func() int {
		_, n, err := listAudit(t, repo, auditFilter{Limit: 10})
		require.NoError(t, err)
		return n
	}
	assert.Equal(t, 1, count())
	var later atomic.Bool
	h.now = func() time.Time {
		if later.Load() {
			return now.Add(2 * time.Hour)
		}
		return now
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	h.backgroundCtx = ctx
	h.startAuditRetention()
	cancel()
	h.backgroundCtx, cancel = context.WithCancel(t.Context())
	defer cancel()
	h.setting.API.AuditRetention = 20 * time.Millisecond
	h.startAuditRetention()
	later.Store(true)
	require.Eventually(t, func() bool { return count() == 0 }, 2*time.Second, 10*time.Millisecond)
}
