package server

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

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
