package server

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// Managed API keys are created and revoked at runtime, from the admin page
// or the agent API, unlike the keys in api.adminKeys and api.viewerKeys. Only
// a key's SHA-256 is stored: the key itself is shown once, when it is made.
const (
	apiKeyPrefix     = "ocap_"
	maxAPIKeyNameLen = 64
	// apiKeyTouchEvery spaces the last-used writes of one key.
	apiKeyTouchEvery = time.Minute
	// timeLayout stores times so that they sort as text.
	timeLayout = "2006-01-02T15:04:05.000Z"
)

// Key states, as apiKeyRecord.Status reports them.
const (
	keyActive  = "active"
	keyExpired = "expired"
	keyRevoked = "revoked"
)

// apiKeyRecord is a managed API key without its secret part.
type apiKeyRecord struct {
	ID         int64      `json:"id"`
	Name       string     `json:"name"`
	Role       string     `json:"role"`
	Prefix     string     `json:"prefix"`
	Tools      []string   `json:"tools"`
	CreatedAt  time.Time  `json:"createdAt"`
	CreatedBy  string     `json:"createdBy"`
	ExpiresAt  *time.Time `json:"expiresAt,omitempty"`
	LastUsedAt *time.Time `json:"lastUsedAt,omitempty"`
	RevokedAt  *time.Time `json:"revokedAt,omitempty"`
	Status     string     `json:"status"`
	hash       string
}

// status reports whether the key is active, expired or revoked at now.
func (k apiKeyRecord) status(now time.Time) string {
	switch {
	case k.RevokedAt != nil:
		return keyRevoked
	case k.ExpiresAt != nil && !now.Before(*k.ExpiresAt):
		return keyExpired
	default:
		return keyActive
	}
}

// newAPIKeyRequest is what a new managed key is made from.
type newAPIKeyRequest struct {
	Name      string
	Role      string
	Tools     []string
	ExpiresAt *time.Time
	// CreatedBy is the subject of the issuing credential, set by createAPIKey.
	CreatedBy string
}

// apiKeyStore holds the managed keys by hash. It loads them on first use and
// after every change, so a key works or stops working at once.
type apiKeyStore struct {
	repo *RepoOperation
	now  func() time.Time
	// random fills a new key's secret part.
	random func([]byte) (int, error)

	mu      sync.Mutex
	loaded  bool
	byHash  map[string]apiKeyRecord
	touched map[int64]time.Time
}

func newAPIKeyStore(repo *RepoOperation) *apiKeyStore {
	return &apiKeyStore{repo: repo, now: time.Now, random: rand.Read, touched: map[int64]time.Time{}}
}

func hashAPIKey(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

// load reads the keys unless they are loaded. Caller holds s.mu.
func (s *apiKeyStore) load(ctx context.Context) error {
	if s.loaded {
		return nil
	}
	keys, err := s.repo.ListAPIKeys(ctx)
	if err != nil {
		return err
	}
	s.byHash = make(map[string]apiKeyRecord, len(keys))
	for _, k := range keys {
		s.byHash[k.hash] = k
	}
	s.loaded = true
	return nil
}

// lookup returns the active managed key matching key. A key that matches is
// marked used, at most once a minute.
func (s *apiKeyStore) lookup(ctx context.Context, key string) (apiKeyRecord, bool) {
	if !strings.HasPrefix(key, apiKeyPrefix) {
		return apiKeyRecord{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.load(ctx); err != nil {
		slog.Error("load API keys", "error", err)
		return apiKeyRecord{}, false
	}
	record, ok := s.byHash[hashAPIKey(key)]
	now := s.now()
	if !ok || record.status(now) != keyActive {
		return apiKeyRecord{}, false
	}
	if now.Sub(s.touched[record.ID]) >= apiKeyTouchEvery {
		s.touched[record.ID] = now
		if err := s.repo.TouchAPIKey(ctx, record.ID, now); err != nil {
			slog.Warn("record API key use", "key", record.Name, "error", err)
		}
	}
	return record, true
}

// list returns every managed key, newest first, with its current status.
func (s *apiKeyStore) list(ctx context.Context) ([]apiKeyRecord, error) {
	keys, err := s.repo.ListAPIKeys(ctx)
	if err != nil {
		return nil, err
	}
	now := s.now()
	for i := range keys {
		keys[i].Status = keys[i].status(now)
	}
	return keys, nil
}

// apiKeyInvalid is a key request the store refuses. conflict marks a name
// that another key has.
type apiKeyInvalid struct {
	reason   string
	conflict bool
}

func (e *apiKeyInvalid) Error() string { return e.reason }

// create makes a key and returns its record and the key itself, which is not
// stored and cannot be shown again.
func (s *apiKeyStore) create(ctx context.Context, req newAPIKeyRequest) (apiKeyRecord, string, error) {
	name := strings.TrimSpace(req.Name)
	if name == "" || utf8.RuneCountInString(name) > maxAPIKeyNameLen {
		return apiKeyRecord{}, "", &apiKeyInvalid{reason: fmt.Sprintf("a name takes 1 to %d characters", maxAPIKeyNameLen)}
	}
	if req.Role != roleViewer && req.Role != roleAdmin {
		return apiKeyRecord{}, "", &apiKeyInvalid{reason: fmt.Sprintf("role must be %s or %s", roleViewer, roleAdmin)}
	}
	now := s.now().UTC()
	if req.ExpiresAt != nil && !req.ExpiresAt.After(now) {
		return apiKeyRecord{}, "", &apiKeyInvalid{reason: "expiry must be in the future"}
	}
	secret := make([]byte, 32)
	if _, err := s.random(secret); err != nil {
		return apiKeyRecord{}, "", fmt.Errorf("generate key: %w", err)
	}
	key := apiKeyPrefix + base64.RawURLEncoding.EncodeToString(secret)
	record := apiKeyRecord{
		Name: name, Role: req.Role, Prefix: key[:len(apiKeyPrefix)+6], Tools: req.Tools,
		CreatedAt: now, CreatedBy: req.CreatedBy, ExpiresAt: req.ExpiresAt, hash: hashAPIKey(key),
	}
	if record.Tools == nil {
		record.Tools = []string{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	id, err := s.repo.InsertAPIKey(ctx, record)
	if err != nil {
		if strings.Contains(err.Error(), "UNIQUE constraint failed: api_keys.name") {
			return apiKeyRecord{}, "", &apiKeyInvalid{reason: fmt.Sprintf("a key named %q exists", name), conflict: true}
		}
		return apiKeyRecord{}, "", err
	}
	record.ID = id
	record.Status = keyActive
	s.loaded = false
	return record, key, nil
}

// revoke disables a key for good. It reports false when there is no such
// key or it was revoked before.
func (s *apiKeyStore) revoke(ctx context.Context, id int64) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	revoked, err := s.repo.RevokeAPIKey(ctx, id, s.now())
	if err != nil {
		return false, err
	}
	s.loaded = false
	return revoked, nil
}

// InsertAPIKey stores a new managed key and returns its id.
func (r *RepoOperation) InsertAPIKey(ctx context.Context, k apiKeyRecord) (int64, error) {
	tools, _ := json.Marshal(k.Tools) // a []string always marshals
	res, err := r.db.ExecContext(ctx,
		`INSERT INTO api_keys (name, role, key_hash, key_prefix, tools, created_at, created_by, expires_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		k.Name, k.Role, k.hash, k.Prefix, string(tools), formatTime(k.CreatedAt), k.CreatedBy, formatTimePtr(k.ExpiresAt))
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// ListAPIKeys returns every managed key, newest first.
func (r *RepoOperation) ListAPIKeys(ctx context.Context) ([]apiKeyRecord, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT id, name, role, key_hash, key_prefix, tools, created_at, created_by, expires_at, last_used_at, revoked_at
		 FROM api_keys ORDER BY id DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	keys := []apiKeyRecord{}
	for rows.Next() {
		var k apiKeyRecord
		var tools, created string
		var expires, used, revoked sql.NullString
		if err := rows.Scan(&k.ID, &k.Name, &k.Role, &k.hash, &k.Prefix, &tools, &created, &k.CreatedBy, &expires, &used, &revoked); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(tools), &k.Tools); err != nil {
			return nil, fmt.Errorf("key %d tools: %w", k.ID, err)
		}
		k.CreatedAt = parseTime(created)
		k.ExpiresAt, k.LastUsedAt, k.RevokedAt = parseTimePtr(expires), parseTimePtr(used), parseTimePtr(revoked)
		keys = append(keys, k)
	}
	return keys, rows.Err()
}

// TouchAPIKey records when a managed key was last used.
func (r *RepoOperation) TouchAPIKey(ctx context.Context, id int64, at time.Time) error {
	_, err := r.db.ExecContext(ctx, `UPDATE api_keys SET last_used_at = ? WHERE id = ?`, formatTime(at), id)
	return err
}

// RevokeAPIKey revokes a managed key that is not revoked yet.
func (r *RepoOperation) RevokeAPIKey(ctx context.Context, id int64, at time.Time) (bool, error) {
	res, err := r.db.ExecContext(ctx, `UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`, formatTime(at), id)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

func formatTime(t time.Time) string { return t.UTC().Format(timeLayout) }

func formatTimePtr(t *time.Time) any {
	if t == nil {
		return nil
	}
	return formatTime(*t)
}

// parseTime reads a stored time; the zero time stands for one that is not.
func parseTime(s string) time.Time {
	t, _ := time.Parse(timeLayout, s)
	return t
}

func parseTimePtr(s sql.NullString) *time.Time {
	if !s.Valid {
		return nil
	}
	t := parseTime(s.String)
	return &t
}
