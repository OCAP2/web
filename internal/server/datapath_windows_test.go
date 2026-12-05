//go:build windows

package server

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Windows opens a file by more names than the one it is stored under; only
// that one passes, with or without the dots and spaces Windows drops.
func TestNamedAsStored(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(root, "Rec", "chunks"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(root, "Rec.json.gz"), []byte("x"), 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(root, "Rec", "manifest.pb"), []byte("x"), 0o644))

	for urlPath, want := range map[string]bool{
		"/":                                   true,
		"/Rec.json.gz":                        true,
		"/Rec/manifest.pb":                    true,
		"/Rec/chunks":                         true,
		"/missing.json.gz":                    true,
		"/Rec/missing/x.pb":                   true,
		"/rec.json.gz":                        false,
		"/REC/manifest.pb":                    false,
		"/Rec/Manifest.pb":                    false,
		"/Rec.json.gz.":                       true,
		"/Rec.json.gz . ":                     true,
		"/Rec./manifest.pb":                   true,
		"/REC.json.gz.":                       false,
		"/Rec.json.gz::$DATA":                 false,
		"/Rec::$INDEX_ALLOCATION/manifest.pb": false,
		"/R*":                                 false,
		"/Rec?json.gz":                        false,
		"/...":                                false,
		"/nul\x00":                            false,
	} {
		assert.Equal(t, want, namedAsStored(root, urlPath), "%q", urlPath)
	}

	t.Run("an 8.3 short name", func(t *testing.T) {
		long := filepath.Join(root, "a long recording name.json.gz")
		require.NoError(t, os.WriteFile(long, []byte("x"), 0o644))
		short := shortPathName(t, long)
		if strings.EqualFold(filepath.Base(short), filepath.Base(long)) {
			t.Skip("this disk keeps no 8.3 names")
		}
		assert.False(t, namedAsStored(root, "/"+filepath.Base(short)), filepath.Base(short))
		assert.True(t, namedAsStored(root, "/"+filepath.Base(long)))
	})

	t.Run("a path past the old length limit", func(t *testing.T) {
		deep := root
		for len(deep) < 300 {
			deep = filepath.Join(deep, "a-rather-long-directory-name")
		}
		require.NoError(t, os.MkdirAll(deep, 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(deep, "manifest.pb"), []byte("x"), 0o644))
		rel, err := filepath.Rel(root, deep)
		require.NoError(t, err)
		assert.True(t, namedAsStored(root, "/"+filepath.ToSlash(rel)+"/manifest.pb"))
		assert.False(t, namedAsStored(root, "/"+filepath.ToSlash(rel)+"/MANIFEST.PB"))
	})

	t.Run("a data directory Windows cannot resolve", func(t *testing.T) {
		assert.False(t, namedAsStored("bad\x00root", "/Rec.json.gz"))
	})

	t.Run("a data directory given verbatim", func(t *testing.T) {
		sep := string(filepath.Separator)
		verbatim := sep + sep + "?" + sep + root
		assert.True(t, namedAsStored(verbatim, "/Rec.json.gz"))
		assert.False(t, namedAsStored(verbatim, "/rec.json.gz"))
	})

}

func TestVerbatimPath(t *testing.T) {
	for path, want := range map[string]string{
		`C:\data\rec.json.gz`:      `\\?\C:\data\rec.json.gz`,
		`\\host\share\rec.json.gz`: `\\?\UNC\host\share\rec.json.gz`,
		`\\?\C:\data\rec.json.gz`:  `\\?\C:\data\rec.json.gz`,
	} {
		assert.Equal(t, want, verbatimPath(path))
	}
}

// A disk that keeps 8.3 names opens a stored recording by its short name too,
// which no check by name recognises; it is refused before its chat could leave
// unmasked.
func TestStoredRecordingIsNotServedByItsShortName(t *testing.T) {
	s := newRedactionServer(t)
	storeLeakyRecording(t, s.dataDir, "a long recording name")
	storePlayerOp(t, s.repo, "a long recording name", "Long", "altis", "2026-01-01")
	shortJSON := filepath.Base(shortPathName(t, filepath.Join(s.dataDir, "a long recording name.json.gz")))
	shortDir := filepath.Base(shortPathName(t, filepath.Join(s.dataDir, "a long recording name")))
	if strings.EqualFold(shortDir, "a long recording name") {
		t.Skip("this disk keeps no 8.3 names")
	}
	for _, alias := range []string{shortJSON, shortDir + "/manifest.pb", shortDir + "/manifest.pb.zst"} {
		rec := s.get("/ocap/data/"+alias, "gzip, zstd")
		assert.Equal(t, http.StatusNotFound, rec.Code, alias)
		assert.False(t, leaks(t, rec), alias)
	}
}

func shortPathName(t *testing.T, path string) string {
	t.Helper()
	long, err := syscall.UTF16PtrFromString(path)
	require.NoError(t, err)
	buf := make([]uint16, 1024)
	n, err := syscall.GetShortPathName(long, &buf[0], uint32(len(buf)))
	require.NoError(t, err)
	return syscall.UTF16ToString(buf[:n])
}
