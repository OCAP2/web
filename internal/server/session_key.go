package server

import (
	"crypto/rand"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
)

// sessionKeySuffix names the file next to the database that holds the
// generated login-token signing key. The key is not kept in the database:
// SQLite creates that file, its sidecars and its backups with the process
// umask, so other local users can often read them.
const sessionKeySuffix = ".session-key"

const sessionKeyBytes = 32

// Test seams for file operations that cannot be made to fail portably.
var (
	createSessionKeyFile = os.CreateTemp
	writeSessionKey      = func(f *os.File, key []byte) error {
		_, err := f.Write(key)
		return errors.Join(err, f.Sync())
	}
	privateSessionKey = ownerOnly
)

// ownerOnly reports whether only the file's owner can access it. Windows has
// no mode bits to tell: a file there has the access its folder grants.
func ownerOnly(info fs.FileInfo) bool {
	return runtime.GOOS == "windows" || info.Mode().Perm()&0o077 == 0
}

// SessionKey returns the key that signs login tokens when auth.sessionSecret
// is not configured: generated once, then kept in a file only the server's
// user can read, so sessions survive a restart. It is never the producer
// secret, so a producer cannot sign itself an admin session. An in-memory
// database has no file to keep a key next to.
func (r *RepoOperation) SessionKey() ([]byte, error) {
	if r.dbFile == "" {
		return nil, errors.New("the database is not stored on disk")
	}
	path := r.dbFile + sessionKeySuffix
	key, err := readSessionKey(path)
	if err == nil {
		return key, nil
	}
	// A key others could read, or a damaged one, is replaced rather than
	// repaired: narrowing the mode would not take back a copy of it.
	if !errors.Is(err, fs.ErrNotExist) {
		slog.Warn("replacing the login signing key; users have to log in again", "path", path, "reason", err)
	}
	return createSessionKey(path)
}

func readSessionKey(path string) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() != sessionKeyBytes {
		return nil, errors.New("not a signing key file")
	}
	if !privateSessionKey(info) {
		return nil, errors.New("other users can access it")
	}
	return os.ReadFile(path)
}

// createSessionKey installs a new key at path. The file is private from the
// moment it exists, and is checked to be before the key is written: some
// mounts ignore modes, and a key must not be stored there.
func createSessionKey(path string) (key []byte, err error) {
	f, err := createSessionKeyFile(filepath.Dir(path), filepath.Base(path)+".tmp-*")
	if err != nil {
		return nil, fmt.Errorf("create signing key file: %w", err)
	}
	defer func() {
		if err != nil {
			_ = os.Remove(f.Name())
		}
	}()
	info, err := f.Stat()
	if err == nil && !privateSessionKey(info) {
		err = errors.New("the file system does not keep files private")
	}
	key = make([]byte, sessionKeyBytes)
	_, _ = rand.Read(key) // crypto/rand.Read never fails
	if err == nil {
		err = writeSessionKey(f, key)
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return nil, fmt.Errorf("store signing key: %w", err)
	}
	if err = os.Rename(f.Name(), path); err != nil {
		return nil, fmt.Errorf("install signing key: %w", err)
	}
	return key, nil
}
