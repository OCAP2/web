//go:build windows

package server

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// SQLite accepts slash-prefixed drive names in Windows file URIs.
func sqliteURIPath(name string) string {
	if drive, ok := strings.CutPrefix(name, "/"); ok && !strings.HasPrefix(drive, "/") && filepath.VolumeName(drive) != "" {
		return drive
	}
	return name
}

// namedAsStored reports whether each element of urlPath, under root, names
// its file as the disk stores it. Windows also opens a file by another case,
// by its 8.3 short name or with a stream after a colon, and a request by any
// of those would get past the checks that go by name. It drops dots and
// spaces from the end of an element, and so did the disk when the file was
// made: a recording named "Op." has its directory stored as "Op", so the name
// without them is the one that has to match, and the checks by name allow for
// them. A path that resolves to nothing has nothing to alias.
func namedAsStored(root, urlPath string) bool {
	path, err := filepath.Abs(root)
	if err != nil {
		return false
	}
	for _, elem := range strings.Split(strings.TrimPrefix(urlPath, "/"), "/") {
		if elem == "" {
			continue // the data directory itself
		}
		name := strings.TrimRight(elem, ". ")
		if name == "" {
			return false // the directory it is in
		}
		path = filepath.Join(path, name)
		stored, err := storedName(path)
		if err != nil {
			// Windows could not look the name up as given: fine if nothing
			// is there, not if it still opens something by that name.
			_, statErr := os.Lstat(path)
			return errors.Is(statErr, fs.ErrNotExist)
		}
		if stored != name {
			return false
		}
	}
	return true
}

// storedName returns the name the disk stores the last element of path
// under. The path is passed on as written, past the normalization and the
// length limit, so that element is looked up as it is; case and 8.3 names
// still resolve, and the stored name tells them apart.
func storedName(path string) (string, error) {
	name, err := syscall.UTF16PtrFromString(verbatimPath(path))
	if err != nil {
		return "", err
	}
	var found syscall.Win32finddata
	handle, err := syscall.FindFirstFile(name, &found)
	if err != nil {
		return "", err
	}
	syscall.FindClose(handle)
	return syscall.UTF16ToString(found.FileName[:]), nil
}

// verbatimPath returns an absolute path in the form Windows takes as written.
func verbatimPath(path string) string {
	switch {
	case strings.HasPrefix(path, `\\?\`):
		return path
	case strings.HasPrefix(path, `\\`):
		return `\\?\UNC\` + path[2:]
	}
	return `\\?\` + path
}
