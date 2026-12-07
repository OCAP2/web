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
