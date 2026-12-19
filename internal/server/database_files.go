package server

import (
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// sqliteFilePath extracts the on-disk filename from the SQLite driver's DSN.
// In-memory and temporary databases have no persistent file to protect.
func sqliteFilePath(dsn string) (string, error) {
	name, _, _ := strings.Cut(dsn, "?")
	if uri, ok := strings.CutPrefix(dsn, "file:"); ok {
		uri, _, _ = strings.Cut(uri, "#")
		uri, query, _ := strings.Cut(uri, "?")
		params, err := url.ParseQuery(query)
		if err != nil {
			return "", fmt.Errorf("invalid SQLite URI query")
		}
		if modes := params["mode"]; len(modes) > 0 && modes[len(modes)-1] == "memory" {
			return "", nil
		}
		if rest, ok := strings.CutPrefix(uri, "//"); ok {
			host, tail, hasPath := strings.Cut(rest, "/")
			if host != "" && host != "localhost" {
				return "", fmt.Errorf("SQLite URI host must be empty or localhost")
			}
			uri = ""
			if hasPath {
				uri = "/" + tail
			}
		}
		name, err = url.PathUnescape(uri)
		if err != nil {
			return "", fmt.Errorf("invalid SQLite URI path")
		}
		name = sqliteURIPath(name)
	}
	if strings.ContainsRune(name, 0) {
		return "", fmt.Errorf("SQLite filename includes a NUL byte")
	}
	if name == ":memory:" {
		return "", nil
	}
	return filepath.FromSlash(name), nil
}

// pathAliases includes both the configured path and its physical destination.
// A new SQLite file (or a sidecar) may not yet exist under a symlinked parent.
func pathAliases(name string) ([]string, error) {
	resolved, err := resolvePathAllowMissing(name)
	if err != nil {
		return nil, err
	}
	paths := []string{name}
	if resolved != name {
		paths = append(paths, resolved)
	}
	for i, path := range paths {
		paths[i], err = filepath.Abs(path)
		if err != nil {
			return nil, err
		}
	}
	return slices.Compact(paths), nil
}

func resolvePathAllowMissing(name string) (string, error) {
	resolved, err := filepath.EvalSymlinks(name)
	if !errors.Is(err, fs.ErrNotExist) {
		return resolved, err
	}
	name = strings.TrimRightFunc(name, func(r rune) bool { return r < 256 && os.IsPathSeparator(byte(r)) })
	dir, base := filepath.Split(name)
	if target, err := os.Readlink(name); err == nil {
		if !filepath.IsAbs(target) {
			target = dir + target
		}
		return resolvePathAllowMissing(target)
	}
	if dir == "" || dir == name {
		return name, nil
	}
	resolved, err = resolvePathAllowMissing(dir)
	return filepath.Join(resolved, base), err
}

func sqliteFiles(paths []string) []string {
	files := make([]string, 0, len(paths)*4)
	for _, path := range paths {
		files = append(files, path, path+"-journal", path+"-wal", path+"-shm")
	}
	return files
}

func (s Setting) validateDatabaseLocation(db string) error {
	if db == "" {
		return nil
	}
	paths, err := pathAliases(db)
	if err != nil {
		return fmt.Errorf("resolve database path: %w", err)
	}
	var aliases []string
	for _, file := range sqliteFiles(paths) {
		resolved, err := pathAliases(file)
		if err != nil {
			return fmt.Errorf("resolve database file: %w", err)
		}
		aliases = append(aliases, resolved...)
	}
	for _, root := range []struct{ name, path string }{
		{"data", s.Data}, {"maps", s.Maps}, {"static", s.Static},
		{"markers", s.Markers}, {"ammo", s.Ammo}, {"fonts", s.Fonts},
	} {
		if root.path == "" {
			continue
		}
		roots, err := pathAliases(root.path)
		if err != nil {
			return fmt.Errorf("resolve %s directory: %w", root.name, err)
		}
		for _, dir := range roots {
			for _, path := range aliases {
				rel, err := filepath.Rel(dir, path)
				if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
					return fmt.Errorf("SQLite database and sidecars must be outside the served %s directory", root.name)
				}
			}
		}
	}
	return nil
}

type databaseFiles []string

// ProtectedDatabaseFile returns a predicate reporting whether path refers to
// the SQLite database file or one of its sidecars (-journal, -wal, -shm).
func ProtectedDatabaseFile(dsn string) func(string) bool {
	return protectedDatabaseFiles(dsn).blocks
}

func protectedDatabaseFiles(dsn string) databaseFiles {
	name, err := sqliteFilePath(dsn)
	if err != nil || name == "" {
		return nil
	}
	paths, err := pathAliases(name)
	if err != nil {
		paths = []string{name}
	}
	return sqliteFiles(paths)
}

// sameFile recognizes symlinks, hard links and filesystem-specific aliases
// using the identity of the already-open file. Check sidecars on every read
// because SQLite creates and removes them as transactions come and go.
func (files databaseFiles) sameFile(info fs.FileInfo) bool {
	// Embedded files have no OS file identity and need no disk lookups.
	if !info.Mode().IsRegular() || !os.SameFile(info, info) {
		return false
	}
	for _, file := range files {
		if db, err := os.Stat(file); err == nil && os.SameFile(info, db) {
			return true
		}
	}
	return false
}

func (files databaseFiles) blocks(path string) bool {
	if len(files) == 0 {
		return false
	}
	info, err := os.Stat(path)
	return err == nil && files.sameFile(info)
}

type databaseGuardFS struct {
	fs.FS
	files databaseFiles
}

func (g databaseGuardFS) Open(name string) (fs.File, error) {
	f, err := g.FS.Open(name)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil || g.files.sameFile(info) {
		f.Close()
		return nil, fs.ErrNotExist
	}
	return f, nil
}

func (files databaseFiles) guard(fsys fs.FS) fs.FS {
	if len(files) == 0 {
		return fsys
	}
	return databaseGuardFS{FS: fsys, files: files}
}

func (files databaseFiles) serve(w http.ResponseWriter, r *http.Request, file string) {
	if len(files) == 0 {
		http.ServeFile(w, r, file)
		return
	}
	dir, name := filepath.Split(file)
	if name == "" {
		name = "."
	}
	// ServeFileFS also opens implicit index.html files through the same guard.
	http.ServeFileFS(w, r, files.guard(os.DirFS(filepath.Clean(dir))), name)
}
