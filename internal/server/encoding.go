package server

import (
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path"
	"strconv"
	"strings"

	"github.com/OCAP2/web/internal/storage"
)

// acceptedEncodings parses an Accept-Encoding header into coding → qvalue.
//
// Only what the negotiation below actually needs is modelled: explicit codings,
// their qvalues, and the "*" wildcard. A coding at q=0 is a refusal, which is
// how a client opts out of a coding the wildcard would otherwise allow.
func acceptedEncodings(header string) map[string]float64 {
	if header == "" {
		return nil
	}

	out := make(map[string]float64)
	for _, part := range strings.Split(header, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}

		coding, params, _ := strings.Cut(part, ";")
		coding = strings.ToLower(strings.TrimSpace(coding))
		if coding == "" {
			continue
		}

		q := 1.0
		for _, param := range strings.Split(params, ";") {
			key, value, ok := strings.Cut(param, "=")
			if !ok || strings.ToLower(strings.TrimSpace(key)) != "q" {
				continue
			}
			if parsed, err := strconv.ParseFloat(strings.TrimSpace(value), 64); err == nil {
				q = parsed
			}
		}
		out[coding] = q
	}
	return out
}

// acceptsEncoding reports whether the client will take the given coding, either
// by naming it or by a wildcard that does not exclude it.
func acceptsEncoding(accepted map[string]float64, coding string) bool {
	if q, ok := accepted[coding]; ok {
		return q > 0
	}
	if q, ok := accepted["*"]; ok {
		return q > 0
	}
	return false
}

// sidecarOf splits the path of a precompressed sidecar of a protobuf artifact
// into the artifact's path and the sidecar's coding. Any other path is
// returned as it is, with no coding.
func sidecarOf(path string) (artifact, coding string) {
	for _, coding := range storage.PrecompressEncodings {
		if artifact, ok := strings.CutSuffix(path, storage.PrecompressSuffix[coding]); ok && strings.HasSuffix(artifact, ".pb") {
			return artifact, coding
		}
	}
	return path, ""
}

// serveArtifact serves an open recording file, or a precompressed sidecar of
// it: the one coding names, asked for by name, or else the best one
// Accept-Encoding takes. A sidecar is served only while it decodes to the
// file. One written from other bytes, as a precompress run that read a
// manifest before the chat check masked it can write after, would bring a
// password back, and a repair that keeps the file's time leaves sidecars
// that look current. Each file is served through the handle it was compared
// through, so neither can be swapped in between.
func (h *Handler) serveArtifact(w http.ResponseWriter, r *http.Request, artifact *os.File, info fs.FileInfo, path, coding string) {
	// Either branch varies on Accept-Encoding, so caches have to key on it
	// whichever one answers.
	w.Header().Add("Vary", "Accept-Encoding")
	if coding != "" {
		sidecar, sidecarInfo := h.openSidecar(path, coding, artifact, info)
		if sidecar == nil {
			dataNotFound(w, r)
			return
		}
		defer sidecar.Close()
		serveDataContent(w, r, sidecarInfo.Name(), sidecar, sidecarInfo)
		return
	}

	// Only protobuf artifacts have sidecars.
	if contentType := dataContentType(path); contentType != "" {
		w.Header().Set("Content-Type", contentType)
		accepted := acceptedEncodings(r.Header.Get("Accept-Encoding"))
		for _, coding := range storage.PrecompressEncodings {
			if !acceptsEncoding(accepted, coding) {
				continue
			}
			if sidecar, sidecarInfo := h.openSidecar(path, coding, artifact, info); sidecar != nil {
				defer sidecar.Close()
				w.Header().Set("Content-Encoding", coding)
				serveDataContent(w, r, info.Name(), sidecar, sidecarInfo)
				return
			}
		}
	}
	serveDataContent(w, r, info.Name(), artifact, info)
}

// openSidecar opens the sidecar in the given coding of an open artifact at
// path, if it decodes to exactly the artifact's bytes. Otherwise it returns
// nil. Nothing cheaper tells: a repair can keep size and time.
func (h *Handler) openSidecar(path, coding string, artifact *os.File, info fs.FileInfo) (*os.File, fs.FileInfo) {
	opened := openFile(path + storage.PrecompressSuffix[coding])
	if opened.err == nil && opened.info.Mode().IsRegular() && !h.databaseFiles.sameFile(opened.info) {
		match, err := storage.DecodesTo(coding,
			io.NewSectionReader(opened.file, 0, opened.info.Size()), io.NewSectionReader(artifact, 0, info.Size()))
		if match {
			return opened.file, opened.info
		}
		slog.Debug("not serving a precompressed copy that does not decode to its artifact", "path", path, "coding", coding, "error", err)
	}
	opened.file.Close()
	return nil, nil
}

// dataContentType returns the type to serve a /data file as.
//
// Protobuf artifacts are labelled application/x-protobuf rather than the
// generic octet-stream: it is the accurate type, and it is one a reverse proxy
// recognises as compressible, so a deployment that compresses at the edge does
// not have to special-case OCAP's payloads.
func dataContentType(relativePath string) string {
	switch strings.ToLower(path.Ext(relativePath)) {
	case ".pb":
		return "application/x-protobuf"
	default:
		return ""
	}
}
