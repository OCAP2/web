package server

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mattn/go-sqlite3"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestMakeUploadStage(t *testing.T) {
	dataDir := t.TempDir()
	first, err := makeUploadStage(dataDir)
	require.NoError(t, err)
	second, err := makeUploadStage(dataDir)
	require.NoError(t, err)
	assert.NotEqual(t, first, second, "every upload has a directory of its own")
	for _, stage := range []string{first, second} {
		assert.DirExists(t, stage)
		assert.Equal(t, filepath.Join(dataDir, uploadStagingDir), filepath.Dir(stage))
	}

	blocked := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(blocked, uploadStagingDir), nil, 0o644))
	_, err = makeUploadStage(blocked)
	assert.Error(t, err, "a file where the staging area belongs")
}

func TestInUploadStaging(t *testing.T) {
	dataDir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dataDir, "rec.json.gz"), nil, 0o644))
	assert.False(t, inUploadStaging(dataDir, "/"+uploadStagingDir+"/x"), "nothing is staged before the first upload")

	stage, err := makeUploadStage(dataDir)
	require.NoError(t, err)
	for urlPath, want := range map[string]bool{
		"/" + uploadStagingDir + "/" + filepath.Base(stage) + "/recording.json.gz": true,
		"/" + uploadStagingDir: true,
		uploadStagingDir:       true,
		"/":                    false,
		"":                     false,
		"/rec.json.gz":         false,
		"/missing/manifest.pb": false,
	} {
		assert.Equal(t, want, inUploadStaging(dataDir, urlPath), urlPath)
	}

	// A name the disk resolves to the area is the area, on any disk that does.
	alias := strings.ToUpper(uploadStagingDir)
	_, err = os.Stat(filepath.Join(dataDir, alias))
	assert.Equal(t, err == nil, inUploadStaging(dataDir, "/"+alias+"/x"))
}

func TestRecoverUploadSwapsRejectsInvalidStage(t *testing.T) {
	for _, tc := range []struct{ name, stage, want string }{
		{"outside staging", "../outside", "invalid upload swap"},
		{"missing stage", "upload-missing", "upload-missing"},
		{"stage is a file", "upload-file", "not a directory"},
		{"missing incoming gzip", "upload-empty", "withdraw incoming upload"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			dbPath := filepath.Join(dir, "operations.db")
			stageRoot := filepath.Join(dir, uploadStagingDir)
			require.NoError(t, os.MkdirAll(filepath.Join(stageRoot, "upload-empty"), 0o700))
			require.NoError(t, os.WriteFile(filepath.Join(stageRoot, "upload-file"), nil, 0o600))
			repo, err := NewRepoOperation(dbPath)
			require.NoError(t, err)
			_, err = repo.db.Exec(`INSERT INTO upload_swaps (filename, stage) VALUES ('interrupted', ?)`, tc.stage)
			require.NoError(t, err)
			require.NoError(t, repo.Close())
			repo, err = NewRepoOperationWithDataDir(dbPath, dir)
			require.ErrorContains(t, err, tc.want)
			assert.Nil(t, repo)
		})
	}
}

func TestRecoverUploadSwapsReadsTheWholeJournalBeforeMovingFiles(t *testing.T) {
	for _, test := range []struct{ name, journal, want string }{
		{"query", "", "no such table"},
		{"scan", `CREATE VIEW upload_swaps AS SELECT 'debrief' AS filename, NULL AS stage`, "converting NULL"},
		{"iteration", `CREATE VIEW upload_swaps AS
			SELECT 'debrief' AS filename, 'upload-first' AS stage
			UNION ALL SELECT 'second', unreadable_stage()`, "journal read failed"},
	} {
		t.Run(test.name, func(t *testing.T) {
			db, err := sql.Open("sqlite3", ":memory:")
			require.NoError(t, err)
			t.Cleanup(func() { assert.NoError(t, db.Close()) })
			db.SetMaxOpenConns(1)
			conn, err := db.Conn(t.Context())
			require.NoError(t, err)
			err = conn.Raw(func(driverConn any) error {
				return driverConn.(*sqlite3.SQLiteConn).RegisterFunc("unreadable_stage", func() (string, error) {
					return "", errors.New("journal read failed")
				}, false)
			})
			require.NoError(t, conn.Close())
			require.NoError(t, err)
			_, err = db.Exec(test.journal)
			require.NoError(t, err)
			dataDir := t.TempDir()
			stageDir := filepath.Join(dataDir, uploadStagingDir, "upload-first")
			require.NoError(t, os.MkdirAll(stageDir, 0o700))
			backup := filepath.Join(stageDir, "previous.json")
			require.NoError(t, os.WriteFile(backup, []byte("old preview"), 0o600))
			require.NoError(t, os.WriteFile(filepath.Join(stageDir, uploadStagedGzip), nil, 0o600))
			repo := RepoOperation{db: db, dataDir: dataDir}
			require.ErrorContains(t, repo.recoverUploadSwaps(t.Context()), test.want)
			assert.FileExists(t, backup)
			assert.NoFileExists(t, filepath.Join(dataDir, "debrief.json"))
		})
	}
}

func TestRecoverUploadSwapsRetainsTheJournalWhenAnArtifactCannotBeInspected(t *testing.T) {
	for _, artifact := range []string{uploadStagedGzip, "previous.json"} {
		t.Run(artifact, func(t *testing.T) {
			dataDir := t.TempDir()
			stageDir, err := makeUploadStage(dataDir)
			require.NoError(t, err)
			require.NoError(t, os.WriteFile(filepath.Join(stageDir, uploadStagedGzip), nil, 0o600))
			stage := filepath.Base(stageDir)
			repo, err := NewRepoOperationWithDataDir(filepath.Join(dataDir, "operations.db"), dataDir)
			require.NoError(t, err)
			t.Cleanup(func() { assert.NoError(t, repo.Close()) })
			_, err = repo.db.Exec(`INSERT INTO upload_swaps (filename, stage) VALUES ('debrief', ?)`, stage)
			require.NoError(t, err)
			stat := lstatUploadArtifact
			t.Cleanup(func() { lstatUploadArtifact = stat })
			lstatUploadArtifact = func(path string) (os.FileInfo, error) {
				if path == filepath.Join(stageDir, artifact) {
					return nil, os.ErrPermission
				}
				return stat(path)
			}
			require.ErrorIs(t, repo.recoverUploadSwaps(t.Context()), os.ErrPermission)
			var pending int
			require.NoError(t, repo.db.QueryRow(`SELECT COUNT(*) FROM upload_swaps`).Scan(&pending))
			assert.Equal(t, 1, pending)
			assert.DirExists(t, stageDir)
		})
	}
}

func TestUploadSwapPendingReportsDatabaseErrors(t *testing.T) {
	db, err := sql.Open("sqlite3", ":memory:")
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, db.Close()) })
	repo := RepoOperation{db: db}
	_, err = repo.uploadSwapPending(t.Context(), "debrief")
	assert.ErrorContains(t, err, "no such table: upload_swaps")
}

func TestFinishUploadSwapRecoveryKeepsJournalAndMarksOnFailure(t *testing.T) {
	for _, failure := range []string{"begin", "invalidate", "clear"} {
		t.Run(failure, func(t *testing.T) {
			repo, err := NewRepoOperation(filepath.Join(t.TempDir(), "operations.db"))
			require.NoError(t, err)
			t.Cleanup(func() { assert.NoError(t, repo.Close()) })
			op := Operation{Filename: "debrief"}
			require.NoError(t, repo.Store(t.Context(), &op))
			require.NoError(t, repo.MarkChatRedacted(t.Context(), op.Filename, CurrentChatRedactionRevision))
			_, err = repo.db.Exec(`INSERT INTO upload_swaps (filename, stage) VALUES ('debrief', 'upload-test')`)
			require.NoError(t, err)
			ctx := t.Context()
			switch failure {
			case "begin":
				canceled, cancel := context.WithCancel(ctx)
				cancel()
				ctx = canceled
			case "invalidate":
				_, err = repo.db.Exec(`CREATE TRIGGER reject_redaction_invalidation BEFORE UPDATE OF chat_redaction_revision ON operations
					BEGIN SELECT RAISE(FAIL, 'redaction invalidation rejected'); END`)
				require.NoError(t, err)
			case "clear":
				_, err = repo.db.Exec(`CREATE TRIGGER reject_swap_clear BEFORE DELETE ON upload_swaps
					BEGIN SELECT RAISE(FAIL, 'swap clear rejected'); END`)
				require.NoError(t, err)
			}
			err = repo.finishUploadSwapRecovery(ctx, op.Filename, "upload-test")
			require.Error(t, err)
			revision, found, err := repo.ChatRedactionRevision(t.Context(), op.Filename)
			require.NoError(t, err)
			require.True(t, found)
			assert.Equal(t, CurrentChatRedactionRevision, revision, "a failed transaction must leave the prior mark untouched")
			var pending int
			require.NoError(t, repo.db.QueryRow(`SELECT COUNT(*) FROM upload_swaps`).Scan(&pending))
			assert.Equal(t, 1, pending, "a failed transaction must retain the path reservation")
		})
	}
}

func TestStorageNamesSpareTheStagingArea(t *testing.T) {
	for name, invalid := range map[string]bool{
		"": true, " ": true, ".": true, "..": true, "...": true, ". .": true, "a/b": true, "a\\b": true,
		uploadStagingDir: true, strings.ToUpper(uploadStagingDir): true,
		uploadStagingDir + ".": true, uploadStagingDir + " ": true,
		"rec": false, "Op v1.": false, ".hidden": false, uploadStagingDir + "2": false, "upload-staging": false,
	} {
		assert.Equal(t, invalid, isInvalidStorageName(name), "%q", name)
	}
}
