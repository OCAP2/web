package server

import (
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/OCAP2/web/internal/storage"
)

// serveManifest serves a recording's manifest, which the chat check has read,
// or a precompressed sidecar of it: the one coding names, asked for by name,
// or else the best one Accept-Encoding takes. A sidecar is served only while
// it decodes to the manifest beside it. A sidecar written from older bytes,
// as a precompress run that read the manifest before the check masked it can
// write after, would otherwise bring a password back. Each file is served
// through the handle it was compared through, so neither can be swapped in
// between.
func (h *Handler) serveManifest(w http.ResponseWriter, r *http.Request, absolutePath, coding string) {
	manifest, err := os.Open(strings.TrimSuffix(absolutePath, storage.PrecompressSuffix[coding]))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer manifest.Close()
	info, err := manifest.Stat()
	if err != nil || info.IsDir() || h.databaseFiles.sameFile(info) {
		http.NotFound(w, r)
		return
	}

	// Either branch varies on Accept-Encoding, so caches have to key on it
	// whichever one answers.
	w.Header().Add("Vary", "Accept-Encoding")
	if coding != "" {
		sidecar, sidecarInfo := h.manifestSidecars.open(absolutePath, coding, manifest, info, h.databaseFiles)
		if sidecar == nil {
			http.NotFound(w, r)
			return
		}
		defer sidecar.Close()
		http.ServeContent(w, r, filepath.Base(absolutePath), sidecarInfo.ModTime(), sidecar)
		return
	}

	w.Header().Set("Content-Type", dataContentType(absolutePath))
	accepted := acceptedEncodings(r.Header.Get("Accept-Encoding"))
	for _, coding := range storage.PrecompressEncodings {
		if !acceptsEncoding(accepted, coding) {
			continue
		}
		sidecar, sidecarInfo := h.manifestSidecars.open(absolutePath+storage.PrecompressSuffix[coding], coding, manifest, info, h.databaseFiles)
		if sidecar == nil {
			continue
		}
		defer sidecar.Close()
		w.Header().Set("Content-Encoding", coding)
		http.ServeContent(w, r, filepath.Base(absolutePath), sidecarInfo.ModTime(), sidecar)
		return
	}
	http.ServeContent(w, r, filepath.Base(absolutePath), info.ModTime(), manifest)
}

// manifestSidecars remembers whether each precompressed sidecar of a manifest
// decoded to it, with both files as they were then, so a pair is compared
// once while neither changes.
type manifestSidecars struct {
	mu       sync.Mutex
	compared map[string]comparedSidecar // by the sidecar's path
}

// A comparedSidecar is a sidecar and the manifest it was compared with, as
// they were, and whether it decoded to it.
type comparedSidecar struct {
	manifest, sidecar os.FileInfo
	match             bool
}

// open opens the sidecar at path, in the given coding, of an open manifest.
// It returns the sidecar and its stat if it decodes to the manifest, and nil
// otherwise.
func (s *manifestSidecars) open(path, coding string, manifest *os.File, manifestInfo os.FileInfo, protected databaseFiles) (*os.File, os.FileInfo) {
	sidecar, err := os.Open(path)
	if err != nil {
		return nil, nil
	}
	info, err := sidecar.Stat()
	if err == nil && !info.IsDir() && !protected.sameFile(info) && s.decodesTo(path, coding, sidecar, info, manifest, manifestInfo) {
		return sidecar, info
	}
	sidecar.Close()
	return nil, nil
}

// decodesTo reports whether an open sidecar decodes to an open manifest,
// comparing them unless the same two files, unchanged, were compared before.
func (s *manifestSidecars) decodesTo(path, coding string, sidecar *os.File, info os.FileInfo, manifest *os.File, manifestInfo os.FileInfo) bool {
	s.mu.Lock()
	last, ok := s.compared[path]
	s.mu.Unlock()
	if ok && unchangedFile(last.sidecar, info) && unchangedFile(last.manifest, manifestInfo) {
		return last.match
	}

	match, err := storage.DecodesTo(coding,
		io.NewSectionReader(sidecar, 0, info.Size()), io.NewSectionReader(manifest, 0, manifestInfo.Size()))
	if !match {
		slog.Warn("not serving a precompressed copy of a manifest that does not decode to it", "path", path, "error", err)
	}
	s.mu.Lock()
	if s.compared == nil {
		s.compared = map[string]comparedSidecar{}
	}
	s.compared[path] = comparedSidecar{manifest: manifestInfo, sidecar: info, match: match}
	s.mu.Unlock()
	return match
}

// unchangedFile reports whether two stats are of one file, with nothing
// written to it between them that changed its size or time.
func unchangedFile(a, b os.FileInfo) bool {
	return os.SameFile(a, b) && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime())
}
