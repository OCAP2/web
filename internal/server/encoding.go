package server

import (
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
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

// servePrecompressed serves the precompressed sidecar written next to path at
// conversion time, when the client accepts one. It reports whether it wrote a
// response; a false return leaves the response untouched for the caller to
// serve the raw file.
//
// A sidecar older than the artifact it belongs to is ignored, and one whose
// timestamp equals the artifact's is verified to decode to the current raw
// bytes so an equal-mtime repair never serves stale bytes. A protected source
// file is never served through a generated sidecar either.
func (files databaseFiles) servePrecompressed(w http.ResponseWriter, r *http.Request, absolutePath, contentType string) bool {
	accepted := acceptedEncodings(r.Header.Get("Accept-Encoding"))
	if len(accepted) == 0 {
		return false
	}

	raw, err := os.Open(absolutePath)
	if err != nil {
		return false
	}
	defer raw.Close()
	info, err := raw.Stat()
	if err != nil || info.IsDir() || files.sameFile(info) {
		return false
	}

	for _, coding := range storage.PrecompressEncodings {
		if !acceptsEncoding(accepted, coding) {
			continue
		}

		sidecar := absolutePath + storage.PrecompressSuffix[coding]
		f, err := os.Open(sidecar)
		if err != nil {
			continue
		}
		sidecarInfo, err := f.Stat()
		if err != nil || sidecarInfo.IsDir() || sidecarInfo.ModTime().Before(info.ModTime()) || files.sameFile(sidecarInfo) {
			f.Close()
			continue
		}
		if sidecarInfo.ModTime().Equal(info.ModTime()) {
			match, decErr := storage.DecodesTo(coding,
				io.NewSectionReader(f, 0, sidecarInfo.Size()),
				io.NewSectionReader(raw, 0, info.Size()))
			if decErr != nil || !match {
				f.Close()
				continue
			}
		}
		defer f.Close()

		// ServeFile would sniff the sidecar's own bytes, so the type of the
		// payload it decodes to has to be set here.
		if contentType != "" {
			w.Header().Set("Content-Type", contentType)
		}
		w.Header().Set("Content-Encoding", coding)
		http.ServeContent(w, r, filepath.Base(sidecar), sidecarInfo.ModTime(), f)
		return true
	}

	return false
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
