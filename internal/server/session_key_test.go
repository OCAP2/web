package server

import (
	"bytes"
	"errors"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// databaseURI spells path as an absolute SQLite URI.
func databaseURI(path, query string) string {
	path = filepath.ToSlash(path)
	if !strings.HasPrefix(path, "/") {
		path = "/" + path // a Windows drive
	}
	return "file://" + (&url.URL{Path: path}).EscapedPath() + query
}

// requireNotInDatabase checks the database and whatever is next to it, apart
// from the key file, for secret.
func requireNotInDatabase(t *testing.T, db string, secret []byte) {
	t.Helper()
	files, err := filepath.Glob(db + "*")
	require.NoError(t, err)
	require.Contains(t, files, db)
	for _, file := range files {
		// Windows locks the index of the WAL, which holds page numbers only.
		if file == db+sessionKeySuffix || runtime.GOOS == "windows" && file == db+"-shm" {
			continue
		}
		stored, err := os.ReadFile(file)
		require.NoError(t, err)
		assert.False(t, bytes.Contains(stored, secret), "%s holds the signing key", filepath.Base(file))
	}
}

func TestGeneratedSigningKeyStaysOutOfTheDatabase(t *testing.T) {
	for _, journal := range []string{"DELETE", "WAL"} {
		t.Run(journal, func(t *testing.T) {
			db := filepath.Join(t.TempDir(), "archive.db")
			repo, err := NewRepoOperation(db + "?_journal_mode=" + journal)
			require.NoError(t, err)
			defer repo.Close()
			key, err := repo.SessionKey()
			require.NoError(t, err)
			require.Len(t, key, sessionKeyBytes)
			// Leave something in the journal while the files are read.
			tx, err := repo.db.Begin()
			require.NoError(t, err)
			_, err = tx.Exec(`INSERT INTO server_counters (name, value) VALUES ('synthetic', 1)`)
			require.NoError(t, err)
			if journal == "WAL" {
				require.FileExists(t, db+"-wal")
				requireNotInDatabase(t, db, key)
			}
			require.NoError(t, tx.Rollback())
			requireNotInDatabase(t, db, key)
			require.NoError(t, repo.Close())

			info, err := os.Stat(db + sessionKeySuffix)
			require.NoError(t, err)
			if runtime.GOOS != "windows" {
				assert.Equal(t, fs.FileMode(0o600), info.Mode().Perm())
			}
			assert.True(t, ProtectedDatabaseFile(db)(db+sessionKeySuffix), "the key is never served")

			reopened, err := NewRepoOperation(databaseURI(db, ""))
			require.NoError(t, err)
			defer reopened.Close()
			again, err := reopened.SessionKey()
			require.NoError(t, err)
			assert.Equal(t, key, again, "sessions survive a restart")
		})
	}
}

// A key an earlier build kept in the database may have been read by anyone
// who could read the file, so it is retired rather than moved.
func TestSigningKeyStoredInTheDatabaseIsRetired(t *testing.T) {
	a := newAgentHarness(t, "password")
	exposed := bytes.Repeat([]byte{7}, sessionKeyBytes)
	for _, statement := range []string{
		`DELETE FROM version WHERE db >= 30`,
		`CREATE TABLE server_secrets (name TEXT PRIMARY KEY NOT NULL, value BLOB NOT NULL)`,
	} {
		_, err := a.repo.db.Exec(statement)
		require.NoError(t, err)
	}
	_, err := a.repo.db.Exec(`INSERT INTO server_secrets VALUES ('session_signing_key', ?)`, exposed)
	require.NoError(t, err)
	require.NoError(t, a.repo.migration())
	assert.False(t, a.repo.hasColumn("server_secrets", "value"))

	a.h.jwt = NewJWTManagerKey(sessionSigningKey(a.repo, ""), time.Hour)
	forged, err := NewJWTManagerKey(exposed, time.Hour).Create("forged", WithRole(roleAdmin))
	require.NoError(t, err)
	assert.Equal(t, http.StatusUnauthorized, a.serve(http.MethodGet, "/ocap/api/v1/admin/audit", forged, "").Code)
	login, err := a.h.jwt.Create("synthetic-admin", WithRole(roleAdmin))
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, a.serve(http.MethodGet, "/ocap/api/v1/admin/audit", login, "").Code)
}

func TestUntrustedSigningKeyFileIsReplaced(t *testing.T) {
	repo := newTestRepo(t)
	path := repo.dbFile + sessionKeySuffix
	require.NoError(t, os.WriteFile(path, []byte("cut short"), 0o600))
	key, err := repo.SessionKey()
	require.NoError(t, err)
	require.Len(t, key, sessionKeyBytes)

	// Narrowing the mode would keep a key others may have copied.
	if runtime.GOOS != "windows" {
		require.NoError(t, os.Chmod(path, 0o640))
		replaced, err := repo.SessionKey()
		require.NoError(t, err)
		assert.NotEqual(t, key, replaced)
		info, err := os.Stat(path)
		require.NoError(t, err)
		assert.Equal(t, fs.FileMode(0o600), info.Mode().Perm())
		key = replaced
	}
	stored, err := os.ReadFile(path)
	require.NoError(t, err)
	assert.Equal(t, key, stored)
}

// A key that cannot be kept private is not kept: the server signs with one
// for this process.
func TestSigningKeyIsNotStoredWithoutAPrivateFile(t *testing.T) {
	for _, test := range []struct {
		name, want string
		prepare    func(t *testing.T, path string)
	}{
		{"no file", "create signing key file", func(t *testing.T, _ string) {
			createSessionKeyFile = func(string, string) (*os.File, error) { return nil, fs.ErrPermission }
		}},
		{"a mount without modes", "does not keep files private", func(t *testing.T, path string) {
			require.NoError(t, os.WriteFile(path, make([]byte, sessionKeyBytes), 0o600))
			privateSessionKey = func(fs.FileInfo) bool { return false }
			writeSessionKey = func(*os.File, []byte) error { t.Error("the key was written"); return nil }
		}},
		{"a full disk", "store signing key", func(*testing.T, string) {
			writeSessionKey = func(*os.File, []byte) error { return errors.New("no space") }
		}},
		{"a directory in its place", "install signing key", func(t *testing.T, path string) {
			require.NoError(t, os.MkdirAll(filepath.Join(path, "occupied"), 0o700))
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			create, write, private := createSessionKeyFile, writeSessionKey, privateSessionKey
			t.Cleanup(func() { createSessionKeyFile, writeSessionKey, privateSessionKey = create, write, private })
			repo := newTestRepo(t)
			test.prepare(t, repo.dbFile+sessionKeySuffix)
			_, err := repo.SessionKey()
			require.ErrorContains(t, err, test.want)
			assert.Len(t, sessionSigningKey(repo, ""), sessionKeyBytes)
			left, err := filepath.Glob(repo.dbFile + sessionKeySuffix + ".tmp-*")
			require.NoError(t, err)
			assert.Empty(t, left)
		})
	}
}

// Every spelling the settings accept for one database takes the same lock, so
// startup cannot sweep the stage of a converter configured another way.
func TestDatabaseSpellingsShareThePublicationLock(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	db := filepath.Join(dir, "archive #1.db")
	spellings := map[string]string{
		"absolute":            db,
		"relative":            "archive #1.db",
		"with a query":        db + "?_busy_timeout=1000",
		"absolute URI":        databaseURI(db, "?_busy_timeout=1000"),
		"localhost URI":       strings.Replace(databaseURI(db, ""), "file://", "file://localhost", 1),
		"relative URI":        "file:archive%20%231.db?_busy_timeout=1000",
		"through a directory": filepath.Join(dir, "data") + string(filepath.Separator) + ".." + string(filepath.Separator) + "archive #1.db",
	}
	data := filepath.Join(dir, "data")
	require.NoError(t, os.Mkdir(data, 0o755))
	link := filepath.Join(dir, "linked.db")
	if err := os.Symlink(db, link); err == nil {
		spellings["link"] = link
		spellings["link URI"] = databaseURI(link, "?_busy_timeout=1000")
	}
	writer, err := NewRepoOperation(db)
	require.NoError(t, err)
	defer writer.Close()
	op := Operation{Filename: "mission", MissionName: "Synthetic", ConversionStatus: ConversionStatusCompleted, StorageFormat: "json"}
	require.NoError(t, writer.Store(t.Context(), &op))

	for name, dsn := range spellings {
		t.Run(name, func(t *testing.T) {
			other, err := NewRepoOperation(dsn)
			require.NoError(t, err)
			defer other.Close()
			assert.Equal(t, writer.dbFile, other.dbFile)
			require.NoError(t, other.PublishConversion(t.Context(), data, op.ID, op.Filename, func(out string) error {
				writeConvertedPublicationFixture(t, data, out, "Active", 5)
				for _, starting := range spellings {
					_, err := NewRepoOperationWithDataDir(starting, data)
					require.ErrorContains(t, err, "recovery is active")
				}
				assert.FileExists(t, filepath.Join(out, "manifest.pb"))
				return nil
			}))
			started, err := NewRepoOperationWithDataDir(dsn, data)
			require.NoError(t, err)
			require.NoError(t, started.Close())
		})
	}
	locks, err := filepath.Glob(filepath.Join(dir, "*.publication.lock"))
	require.NoError(t, err)
	assert.Equal(t, []string{writer.dbFile + ".publication.lock"}, resolveAll(t, locks))
}

func resolveAll(t *testing.T, paths []string) []string {
	t.Helper()
	for i, path := range paths {
		resolved, err := filepath.EvalSymlinks(path)
		require.NoError(t, err)
		paths[i] = resolved
	}
	return paths
}

func TestInMemoryDatabaseLeavesNoFiles(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	data := filepath.Join(dir, "data")
	require.NoError(t, os.Mkdir(data, 0o755))
	for _, dsn := range []string{":memory:", "file::memory:", "file:synthetic?mode=memory&cache=shared"} {
		repo, err := NewRepoOperationWithDataDir(dsn, data)
		require.NoError(t, err, dsn)
		_, err = repo.SessionKey()
		require.ErrorContains(t, err, "not stored on disk")
		require.NoError(t, repo.Close())
	}
	entries, err := os.ReadDir(dir)
	require.NoError(t, err)
	require.Len(t, entries, 1, "only the data directory")
}

func TestRepositoryReportsAnUnresolvableDatabasePath(t *testing.T) {
	original := settingAbs
	t.Cleanup(func() { settingAbs = original })
	settingAbs = func(string) (string, error) { return "", errors.New("absolute path unavailable") }
	_, err := NewRepoOperation(filepath.Join(t.TempDir(), "archive.db"))
	require.ErrorContains(t, err, "resolve database path: absolute path unavailable")
}
