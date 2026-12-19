package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OCAP2/web/internal/storage"
	"github.com/mattn/go-sqlite3"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func writeConvertedPublicationFixture(t *testing.T, dataDir, output, mission string, endFrame int) {
	t.Helper()
	jsonPath := filepath.Join(dataDir, mission+".json")
	require.NoError(t, os.WriteFile(jsonPath, []byte(fmt.Sprintf(`{"worldName":"altis","missionName":%q,"endFrame":%d}`, mission, endFrame)), 0o644))
	require.NoError(t, storage.NewConverter(300).Convert(t.Context(), jsonPath, output))
}

func TestConversionPublicationRecoversSwapAfterReopen(t *testing.T) {
	for _, phase := range []string{"reserved", "moved previous", "installed replacement"} {
		t.Run(phase, func(t *testing.T) {
			dir := t.TempDir()
			dbPath := filepath.Join(dir, "operations.db")
			repo, err := NewRepoOperationWithDataDir(dbPath, dir)
			require.NoError(t, err)
			ctx := t.Context()
			op := Operation{Filename: "mission", WorldName: "altis", MissionName: "Original", ConversionStatus: ConversionStatusConverting}
			require.NoError(t, repo.Store(ctx, &op))
			output := filepath.Join(dir, op.Filename)
			writeConvertedPublicationFixture(t, dir, output, "Original", 2)
			manifest, err := os.ReadFile(filepath.Join(output, "manifest.pb"))
			require.NoError(t, err)
			chunk, err := os.ReadFile(filepath.Join(output, "chunks", "0000.pb"))
			require.NoError(t, err)
			stageName := "conversion-interrupted"
			stageDir := filepath.Join(dir, uploadStagingDir, stageName)
			converted := filepath.Join(stageDir, stagedConversion)
			writeConvertedPublicationFixture(t, dir, converted, "Replacement", 5)
			_, err = repo.db.ExecContext(ctx, `INSERT INTO upload_swaps (filename, stage) VALUES (?, ?)`, op.Filename, stageName)
			require.NoError(t, err)
			if phase != "reserved" {
				require.NoError(t, os.Rename(output, filepath.Join(stageDir, previousConversion)))
			}
			if phase == "installed replacement" {
				require.NoError(t, os.Rename(converted, output))
			}
			require.NoError(t, repo.Close())
			reopened, err := NewRepoOperationWithDataDir(dbPath, dir)
			require.NoError(t, err)
			t.Cleanup(func() { require.NoError(t, reopened.Close()) })
			current, err := reopened.GetByFilename(ctx, op.Filename)
			require.NoError(t, err)
			assert.Equal(t, op.ID, current.ID)
			for artifact, want := range map[string][]byte{"manifest.pb": manifest, "chunks/0000.pb": chunk} {
				bytes, err := os.ReadFile(filepath.Join(output, filepath.FromSlash(artifact)))
				require.NoError(t, err)
				assert.Equal(t, want, bytes)
			}
			pending, err := reopened.uploadSwapPending(ctx, op.Filename)
			require.NoError(t, err)
			assert.False(t, pending)
			assert.NoDirExists(t, stageDir)
		})
	}
}

func TestFirstConversionPublicationRecoversSwapAfterReopen(t *testing.T) {
	for _, installed := range []bool{false, true} {
		t.Run(fmt.Sprint(installed), func(t *testing.T) {
			dir := t.TempDir()
			dbPath := filepath.Join(dir, "operations.db")
			repo, err := NewRepoOperationWithDataDir(dbPath, dir)
			require.NoError(t, err)
			ctx := t.Context()
			op := Operation{Filename: "mission", WorldName: "altis", MissionName: "Original", StorageFormat: "json", ConversionStatus: ConversionStatusConverting}
			require.NoError(t, repo.Store(ctx, &op))
			stageName := newConversionStagePrefix + "interrupted"
			stageDir := filepath.Join(dir, uploadStagingDir, stageName)
			converted := filepath.Join(stageDir, stagedConversion)
			writeConvertedPublicationFixture(t, dir, converted, "Replacement", 5)
			_, err = repo.db.ExecContext(ctx, `INSERT INTO upload_swaps (filename, stage) VALUES (?, ?)`, op.Filename, stageName)
			require.NoError(t, err)
			output := filepath.Join(dir, op.Filename)
			if installed {
				require.NoError(t, os.Rename(converted, output))
			}
			require.NoError(t, repo.Close())
			reopened, err := NewRepoOperationWithDataDir(dbPath, dir)
			require.NoError(t, err)
			t.Cleanup(func() { require.NoError(t, reopened.Close()) })
			current, err := reopened.GetByFilename(ctx, op.Filename)
			require.NoError(t, err)
			assert.Equal(t, op.ID, current.ID)
			assert.Equal(t, "json", current.StorageFormat)
			assert.Equal(t, ConversionStatusConverting, current.ConversionStatus)
			assert.NoDirExists(t, output)
			assert.NoDirExists(t, stageDir)
			pending, err := reopened.uploadSwapPending(ctx, op.Filename)
			require.NoError(t, err)
			assert.False(t, pending)
		})
	}
}

func TestConversionPublicationRetainsPreviousCopyOnFailedInstall(t *testing.T) {
	dir := t.TempDir()
	repo, err := NewRepoOperationWithDataDir(filepath.Join(dir, "operations.db"), dir)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, repo.Close()) })
	op := Operation{Filename: "mission", WorldName: "altis", MissionName: "Original", ConversionStatus: ConversionStatusConverting}
	ctx := t.Context()
	require.NoError(t, repo.Store(ctx, &op))
	require.NoError(t, repo.WithCurrentRecording(ctx, op.ID, op.Filename, func() error {
		return repo.PublishConversion(ctx, dir, op.ID, op.Filename, func(path string) error {
			writeConvertedPublicationFixture(t, dir, path, "Original", 2)
			return nil
		})
	}))
	read := func(want string) {
		t.Helper()
		engine := storage.NewProtobufEngine(dir)
		manifest, err := engine.GetManifest(ctx, op.Filename)
		require.NoError(t, err)
		assert.Equal(t, want, manifest.MissionName)
	}
	publish := func(ctx context.Context) error {
		return repo.WithCurrentRecording(ctx, op.ID, op.Filename, func() error {
			return repo.PublishConversion(ctx, dir, op.ID, op.Filename, func(path string) error {
				read("Original")
				writeConvertedPublicationFixture(t, dir, path, "Replacement", 5)
				return nil
			})
		})
	}
	rename := renameUploadArtifact
	t.Cleanup(func() { renameUploadArtifact = rename })
	renameUploadArtifact = func(old, new string) error {
		if filepath.Base(old) == stagedConversion {
			return os.ErrPermission
		}
		return rename(old, new)
	}
	require.ErrorIs(t, publish(ctx), os.ErrPermission)
	read("Original")
	pending, err := repo.uploadSwapPending(ctx, op.Filename)
	require.NoError(t, err)
	assert.False(t, pending)
	renameUploadArtifact = rename
	require.NoError(t, publish(ctx))
	read("Replacement")
}

func TestConversionPublicationRejectsUnsafeTargets(t *testing.T) {
	dir := t.TempDir()
	repo, err := NewRepoOperationWithDataDir(filepath.Join(dir, "operations.db"), dir)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, repo.Close()) })
	ctx := t.Context()
	op := Operation{Filename: "mission", WorldName: "altis", MissionName: "Original", StorageFormat: "protobuf", SchemaVersion: 2}
	require.NoError(t, repo.Store(ctx, &op))
	write := func(string) error {
		t.Fatal("conversion ran for an unsafe destination")
		return nil
	}
	require.ErrorContains(t, repo.PublishConversion(ctx, dir, op.ID, "../outside", write), "invalid conversion output")
	require.ErrorIs(t, repo.PublishConversion(ctx, dir, 0, "missing", write), sql.ErrNoRows)
	require.ErrorContains(t, repo.PublishConversion(ctx, dir, op.ID, op.Filename, write), "native v2 recording")
	require.NoError(t, repo.UpdateStorageFormat(ctx, op.ID, "json"))
	require.ErrorContains(t, repo.PublishConversion(ctx, dir, op.ID, "invalid\x00name", write), "invalid")
	require.NoError(t, os.WriteFile(filepath.Join(dir, op.Filename), nil, 0o600))
	require.ErrorIs(t, repo.PublishConversion(ctx, dir, op.ID, op.Filename, write), storage.ErrOutputNotDirectory)
	require.NoError(t, os.Remove(filepath.Join(dir, op.Filename)))
	require.NoError(t, os.WriteFile(filepath.Join(dir, uploadStagingDir), nil, 0o600))
	require.ErrorContains(t, repo.PublishConversion(ctx, dir, op.ID, op.Filename, write), uploadStagingDir)
}

func TestConversionPublicationRetainsPreviousCopyOnFailure(t *testing.T) {
	for _, failure := range []string{"convert", "manifest", "canceled", "reserve", "move previous", "cancel after install", "ignore metadata", "redaction", "finish swap", "ignore delete", "commit"} {
		t.Run(failure, func(t *testing.T) {
			dir := t.TempDir()
			repo, err := NewRepoOperationWithDataDir(filepath.Join(dir, "operations.db"), dir)
			require.NoError(t, err)
			t.Cleanup(func() { require.NoError(t, repo.Close()) })
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			op := Operation{Filename: "mission", WorldName: "altis", MissionName: "Original", ConversionStatus: ConversionStatusConverting}
			require.NoError(t, repo.Store(ctx, &op))
			output := filepath.Join(dir, op.Filename)
			writeConvertedPublicationFixture(t, dir, output, "Original", 2)
			before, err := os.ReadFile(filepath.Join(output, "manifest.pb"))
			require.NoError(t, err)
			beforeChunk, err := os.ReadFile(filepath.Join(output, "chunks", "0000.pb"))
			require.NoError(t, err)
			want := "conversion interrupted"
			switch failure {
			case "manifest":
				want = "read staged conversion"
			case "canceled":
				want = context.Canceled.Error()
			case "reserve":
				want = "journal insert blocked"
				_, err := repo.db.ExecContext(ctx, `CREATE TRIGGER reject_conversion_swap BEFORE INSERT ON upload_swaps
					BEGIN SELECT RAISE(FAIL, 'journal insert blocked'); END`)
				require.NoError(t, err)
			case "move previous":
				want = "stage previous conversion"
				rename := renameUploadArtifact
				t.Cleanup(func() { renameUploadArtifact = rename })
				renameUploadArtifact = func(old, new string) error {
					if old == output {
						return os.ErrPermission
					}
					return rename(old, new)
				}
			case "cancel after install":
				want = context.Canceled.Error()
				rename := renameUploadArtifact
				t.Cleanup(func() { renameUploadArtifact = rename })
				renameUploadArtifact = func(old, new string) error {
					err := rename(old, new)
					if new == output && filepath.Base(old) == stagedConversion {
						cancel()
					}
					return err
				}
			case "ignore metadata":
				want = ErrNotFound.Error()
				_, err := repo.db.ExecContext(ctx, `CREATE TRIGGER ignore_metadata BEFORE UPDATE OF storage_format ON operations
					BEGIN SELECT RAISE(IGNORE); END`)
				require.NoError(t, err)
			case "redaction":
				want = "redaction invalidation blocked"
				_, err := repo.db.ExecContext(ctx, `CREATE TRIGGER reject_conversion_redaction BEFORE UPDATE OF chat_redaction_revision ON operations
					WHEN OLD.conversion_status = 'completed' BEGIN SELECT RAISE(FAIL, 'redaction invalidation blocked'); END`)
				require.NoError(t, err)
			case "ignore delete":
				want = "swap journal entry was not cleared"
				_, err := repo.db.ExecContext(ctx, `CREATE TRIGGER reject_conversion_swap BEFORE DELETE ON upload_swaps
					BEGIN SELECT RAISE(IGNORE); END`)
				require.NoError(t, err)
			case "finish swap":
				want = "journal delete blocked"
				_, err := repo.db.ExecContext(ctx, `CREATE TRIGGER reject_conversion_swap BEFORE DELETE ON upload_swaps
					BEGIN SELECT RAISE(FAIL, 'journal delete blocked'); END`)
				require.NoError(t, err)
			case "commit":
				want = "FOREIGN KEY constraint failed"
				repo.db.SetMaxOpenConns(1)
				_, err := repo.db.ExecContext(ctx, `PRAGMA foreign_keys = ON;
					CREATE TABLE conversion_parent(id INTEGER PRIMARY KEY);
					CREATE TABLE conversion_child(pid INTEGER REFERENCES conversion_parent(id) DEFERRABLE INITIALLY DEFERRED);
					CREATE TRIGGER reject_conversion_commit AFTER UPDATE OF storage_format ON operations
					BEGIN INSERT INTO conversion_child(pid) VALUES (1); END`)
				require.NoError(t, err)
			}
			err = repo.WithCurrentRecording(ctx, op.ID, op.Filename, func() error {
				return repo.PublishConversion(ctx, dir, op.ID, op.Filename, func(path string) error {
					if failure == "convert" {
						return errors.New(want)
					}
					if failure == "manifest" {
						return nil
					}
					writeConvertedPublicationFixture(t, dir, path, "Replacement", 5)
					if failure == "canceled" {
						cancel()
					}
					return nil
				})
			})
			require.ErrorContains(t, err, want)
			if failure == "finish swap" || failure == "ignore delete" {
				var joined interface{ Unwrap() []error }
				require.ErrorAs(t, err, &joined)
				require.Len(t, joined.Unwrap(), 2)
				_, err := repo.db.ExecContext(ctx, `DROP TRIGGER reject_conversion_swap`)
				require.NoError(t, err)
				require.NoError(t, repo.recoverUploadSwaps(ctx))
			}
			pending, err := repo.uploadSwapPending(t.Context(), op.Filename)
			require.NoError(t, err)
			assert.False(t, pending)
			after, err := os.ReadFile(filepath.Join(output, "manifest.pb"))
			require.NoError(t, err)
			assert.Equal(t, before, after)
			afterChunk, err := os.ReadFile(filepath.Join(output, "chunks", "0000.pb"))
			require.NoError(t, err)
			assert.Equal(t, beforeChunk, afterChunk)
			stages, err := os.ReadDir(filepath.Join(dir, uploadStagingDir))
			require.NoError(t, err)
			assert.Empty(t, stages)
		})
	}
}

func TestRetryConversionKeepsReadableCopyWhileQueued(t *testing.T) {
	a := newAgentHarness(t, "public")
	op := a.store(Operation{Filename: "mission", WorldName: "altis", MissionName: "Original", ConversionStatus: ConversionStatusFailed})
	writeConvertedPublicationFixture(t, a.data, filepath.Join(a.data, op.Filename), "Original", 2)
	a.writeRetrySource(op.Filename)
	manifestURL := "/ocap/data/" + op.Filename + "/manifest.pb"
	before := a.serve(http.MethodGet, manifestURL, "", "")
	require.Equal(t, http.StatusOK, before.Code, before.Body.String())
	retry := a.serve(http.MethodPost, "/ocap/api/v1/operations/"+idOf(op)+"/retry", testAdminKey, "")
	require.Equal(t, http.StatusOK, retry.Code, retry.Body.String())
	assert.Equal(t, ConversionStatusPending, a.status(op))
	after := a.serve(http.MethodGet, manifestURL, "", "")
	require.Equal(t, http.StatusOK, after.Code, after.Body.String())
	assert.Equal(t, before.Body.Bytes(), after.Body.Bytes())
}

func TestRetryConversionRefusesAChangedFilename(t *testing.T) {
	a := newAgentHarness(t, "public")
	ctx := t.Context()
	op := a.store(Operation{Filename: "original", WorldName: "altis", MissionName: "Original", ConversionStatus: ConversionStatusFailed})
	a.repo.db.SetMaxOpenConns(1)
	conn, err := a.repo.db.Conn(ctx)
	require.NoError(t, err)
	// Expose the renamed path on the second read, when retry holds the
	// publication reservation for the path read at admission.
	reads := 0
	err = conn.Raw(func(driverConn any) error {
		return driverConn.(*sqlite3.SQLiteConn).RegisterFunc("retry_filename", func(filename string) string {
			reads++
			if reads == 1 {
				return filename
			}
			return "renamed"
		}, false)
	})
	require.NoError(t, err)
	columns := strings.Replace(operationColumns, "filename", "retry_filename(filename) AS filename", 1)
	columns = strings.Replace(columns, "COALESCE(stats_revision, 0)", "stats_revision", 1)
	_, err = conn.ExecContext(ctx, `CREATE TEMP VIEW operations AS SELECT `+columns+` FROM main.operations`)
	require.NoError(t, conn.Close())
	require.NoError(t, err)
	retry := a.serve(http.MethodPost, "/ocap/api/v1/operations/"+idOf(op)+"/retry", testAdminKey, "")
	require.Equal(t, http.StatusConflict, retry.Code, retry.Body.String())
	assert.Contains(t, retry.Body.String(), "recording changed")
	assert.Equal(t, ConversionStatusFailed, a.status(op))
}

func TestConversionSwapRecoveryKeepsJournalOnFailure(t *testing.T) {
	for _, test := range []struct {
		stage string
		fault string
		want  string
	}{
		{"conversion-../outside", "", "invalid conversion swap"},
		{"conversion-missing", "", "conversion-missing"},
		{"conversion-file", "", "conversion stage is not a directory"},
		{"conversion-artifacts", previousConversion, "stat failed"},
		{"conversion-artifacts", stagedConversion, "stat failed"},
		{"conversion-artifacts", "withdraw", "withdraw converted recording"},
		{"conversion-artifacts", "restore", "restore previous conversion"},
	} {
		t.Run(test.stage+" "+test.fault, func(t *testing.T) {
			dir := t.TempDir()
			repo, err := NewRepoOperationWithDataDir(filepath.Join(dir, "operations.db"), dir)
			require.NoError(t, err)
			t.Cleanup(func() { require.NoError(t, repo.Close()) })
			ctx := t.Context()
			filename := "mission"
			output := filepath.Join(dir, filename)
			staging := filepath.Join(dir, uploadStagingDir)
			require.NoError(t, os.Mkdir(staging, 0o700))
			require.NoError(t, os.WriteFile(filepath.Join(staging, "conversion-file"), nil, 0o600))
			backup := filepath.Join(staging, "conversion-artifacts", previousConversion)
			writeConvertedPublicationFixture(t, dir, backup, "Original", 2)
			writeConvertedPublicationFixture(t, dir, output, "Replacement", 5)
			_, err = repo.db.ExecContext(ctx, `INSERT INTO upload_swaps (filename, stage) VALUES (?, ?)`, filename, test.stage)
			require.NoError(t, err)
			stat := lstatUploadArtifact
			rename := renameUploadArtifact
			t.Cleanup(func() {
				lstatUploadArtifact = stat
				renameUploadArtifact = rename
			})
			lstatUploadArtifact = func(path string) (os.FileInfo, error) {
				if filepath.Base(path) == test.fault {
					return nil, errors.New("stat failed")
				}
				return stat(path)
			}
			renameUploadArtifact = func(old, new string) error {
				if (test.fault == "withdraw" && old == output) || (test.fault == "restore" && old == backup) {
					return os.ErrPermission
				}
				return rename(old, new)
			}
			require.ErrorContains(t, repo.recoverUploadSwaps(ctx), test.want)
			pending, err := repo.uploadSwapPending(ctx, filename)
			require.NoError(t, err)
			assert.True(t, pending)
			assert.FileExists(t, filepath.Join(backup, "manifest.pb"))
		})
	}
}

func TestStartupCannotSweepActiveConversion(t *testing.T) {
	dir := t.TempDir()
	db := filepath.Join(dir, "archive.db")
	writer, err := NewRepoOperation(db)
	require.NoError(t, err)
	defer writer.Close()
	op := Operation{Filename: "mission", MissionName: "Synthetic", ConversionStatus: ConversionStatusCompleted, StorageFormat: "json"}
	require.NoError(t, writer.Store(t.Context(), &op))
	publish := func() error {
		return writer.PublishConversion(t.Context(), dir, op.ID, op.Filename, func(out string) error {
			writeConvertedPublicationFixture(t, dir, out, "Active", 5)
			_, err := NewRepoOperationWithDataDir(db, dir)
			require.ErrorContains(t, err, "recovery is active")
			assert.FileExists(t, filepath.Join(out, "manifest.pb"))
			return nil
		})
	}
	release, err := writer.reserveStages(true)
	require.NoError(t, err)
	require.ErrorContains(t, publish(), "recovery is active")
	release()
	require.NoError(t, publish())
	reopened, err := NewRepoOperationWithDataDir(db, dir)
	require.NoError(t, err)
	defer reopened.Close()
	assert.FileExists(t, filepath.Join(dir, op.Filename, "chunks", "0000.pb"))
	broken := &RepoOperation{dbPath: filepath.Join(dir, "missing", "test.db")}
	_, err = broken.reserveStages(true)
	require.ErrorContains(t, err, "lock recording publication")
}
