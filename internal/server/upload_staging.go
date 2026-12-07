package server

import (
	"crypto/rand"
	"os"
	"path/filepath"
	"strings"
)

// uploadStagingDir is where an upload waits until it is checked, under the
// data directory so publishing it is a rename. It may hold a #login password
// until then, so nothing in it is ever served, and no recording may take its
// name.
const uploadStagingDir = ".upload-staging"

// makeUploadStage creates a directory of its own for one upload in the
// staging area, named at random so no other request can find or share it.
func makeUploadStage(dataDir string) (string, error) {
	dir := filepath.Join(dataDir, uploadStagingDir, "upload-"+rand.Text())
	return dir, os.MkdirAll(dir, 0o700)
}

// inUploadStaging reports whether urlPath, under the data directory, lies in
// the upload staging area. The filesystem decides rather than the name: a
// disk that ignores case also finds the area by another case, and Windows by
// a name with dots or spaces after it, or by its 8.3 short name.
func inUploadStaging(dataDir, urlPath string) bool {
	first, _, _ := strings.Cut(strings.TrimPrefix(urlPath, "/"), "/")
	if first == "" {
		return false
	}
	staging, err := os.Stat(filepath.Join(dataDir, uploadStagingDir))
	if err != nil {
		return false // nothing is staged
	}
	entry, err := os.Stat(filepath.Join(dataDir, first))
	return err == nil && os.SameFile(staging, entry)
}
