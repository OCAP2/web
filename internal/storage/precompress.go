package storage

import (
	"bytes"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/klauspost/compress/zstd"
)

// Content codings written alongside every protobuf artifact.
//
// A converted recording is immutable, so its bytes are worth compressing once
// here rather than on every request: the web server hands the sidecar straight
// to any client that accepts the coding, which both removes the per-request
// compression cost and buys a ratio a live compressor could not afford. On a
// real 3h45m recording a 2.4 MB chunk lands at ~28 KB this way against ~55 KB
// from on-the-fly gzip.
//
// zstd is preferred — smaller and much faster to decode — with gzip kept for
// clients that do not advertise zstd.
const (
	EncodingZstd = "zstd"
	EncodingGzip = "gzip"
)

// PrecompressEncodings lists the codings written for each artifact, best first.
// The server walks this order when picking a sidecar for a request.
var PrecompressEncodings = []string{EncodingZstd, EncodingGzip}

// PrecompressSuffix maps a content coding to its sidecar file extension.
var PrecompressSuffix = map[string]string{
	EncodingZstd: ".zst",
	EncodingGzip: ".gz",
}

// precompressMinSize is the size below which an artifact is written on its own.
// A sidecar for a payload this small saves nothing worth an extra file: the
// response fits in a single packet either way.
const precompressMinSize = 1024

var (
	zstdOnce sync.Once
	zstdEnc  *zstd.Encoder
	zstdErr  error
)

// zstdEncoder returns the shared encoder. zstd.Encoder.EncodeAll is safe for
// concurrent use, so one encoder serves every conversion worker.
func zstdEncoder() (*zstd.Encoder, error) {
	zstdOnce.Do(func() {
		zstdEnc, zstdErr = zstd.NewWriter(nil,
			zstd.WithEncoderLevel(zstd.SpeedBestCompression),
			zstd.WithEncoderConcurrency(1),
		)
	})
	return zstdEnc, zstdErr
}

type storageTempWriteCloser interface {
	io.Writer
	io.Closer
	Name() string
}

var (
	precompressZstdEncoder = zstdEncoder
	storageCreateTemp      = func(dir, pat string) (storageTempWriteCloser, error) { return os.CreateTemp(dir, pat) }
	storageChmod           = os.Chmod
	storageChtimes         = os.Chtimes
)

// compress encodes data with the given coding.
func compress(encoding string, data []byte) ([]byte, error) {
	switch encoding {
	case EncodingZstd:
		enc, err := precompressZstdEncoder()
		if err != nil {
			return nil, fmt.Errorf("zstd encoder: %w", err)
		}
		return enc.EncodeAll(data, nil), nil
	case EncodingGzip:
		var buf bytes.Buffer
		zw, _ := gzip.NewWriterLevel(&buf, gzip.DefaultCompression)
		_, _ = zw.Write(data)
		_ = zw.Close()
		return buf.Bytes(), nil
	default:
		return nil, fmt.Errorf("unknown encoding %q", encoding)
	}
}

// WriteArtifact writes a converted protobuf artifact and its precompressed
// sidecars. The raw file stays authoritative — a client that accepts no coding,
// and every existing reader of these files, is unaffected.
func WriteArtifact(path string, data []byte) error {
	if err := os.WriteFile(path, data, 0644); err != nil {
		return err
	}
	return WriteSidecars(path, data)
}

// ReplaceArtifact replaces an artifact that may already be served, and its
// precompressed sidecars. The old sidecars go first: a sidecar can be asked
// for by name, so none may outlive the bytes it was made from, even when a
// later step fails. The raw file is then renamed into place, so a request
// reads the old bytes or the new ones, and the sidecars are written again.
func ReplaceArtifact(path string, data []byte) error {
	if err := removeSidecars(path); err != nil {
		return err
	}
	if err := writeFileAtomic(path, data); err != nil {
		return err
	}
	return WriteSidecars(path, data)
}

// SidecarsMatch reports whether every precompressed sidecar of path that
// exists decodes to data. One that does not decode does not match.
func SidecarsMatch(path string, data []byte) (bool, error) {
	for _, encoding := range PrecompressEncodings {
		encoded, err := os.ReadFile(path + PrecompressSuffix[encoding])
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return false, err
		}
		decoded, err := decompress(encoding, encoded)
		if err != nil || !bytes.Equal(decoded, data) {
			return false, nil
		}
	}
	return true, nil
}

// DecodesTo reports whether a sidecar in one of PrecompressEncodings decodes
// to exactly the bytes data holds. Both are read through in step, so neither
// is held in memory. A sidecar that does not decode does not match, and the
// error says why.
func DecodesTo(encoding string, sidecar, data io.Reader) (bool, error) {
	var decoded io.Reader
	switch encoding {
	case EncodingZstd:
		dec, _ := zstd.NewReader(sidecar, zstd.WithDecoderConcurrency(1)) // fails only on invalid options
		defer dec.Close()
		decoded = dec
	case EncodingGzip:
		zr, err := gzip.NewReader(sidecar)
		if err != nil {
			return false, err
		}
		decoded = zr
	default:
		return false, fmt.Errorf("unknown encoding %q", encoding)
	}
	return sameBytes(decoded, data)
}

// sameBytes reports whether two readers hold the same bytes.
func sameBytes(a, b io.Reader) (bool, error) {
	bufA, bufB := make([]byte, 32<<10), make([]byte, 32<<10)
	for {
		na, errA := fill(a, bufA)
		nb, errB := fill(b, bufB)
		if err := errors.Join(errA, errB); err != nil {
			return false, err
		}
		if !bytes.Equal(bufA[:na], bufB[:nb]) {
			return false, nil
		}
		if na < len(bufA) {
			return true, nil // both ended here
		}
	}
}

// fill reads into buf until it is full or r ends, and returns how much it
// read. Only io.EOF ends r: a decoder cut short fails with an error of its
// own, even after the last byte it decodes.
func fill(r io.Reader, buf []byte) (int, error) {
	n := 0
	for n < len(buf) {
		m, err := r.Read(buf[n:])
		n += m
		if err == io.EOF {
			return n, nil
		}
		if err != nil {
			return n, err
		}
	}
	return n, nil
}

// decompress decodes a sidecar written with one of PrecompressEncodings.
func decompress(encoding string, data []byte) ([]byte, error) {
	if encoding == EncodingZstd {
		dec, _ := zstd.NewReader(nil) // fails only on invalid options; none are given
		defer dec.Close()
		return dec.DecodeAll(data, nil)
	}
	zr, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	return io.ReadAll(zr)
}

// WriteSidecars writes just the precompressed variants of an artifact whose raw
// bytes are already on disk. Conversion reaches it through WriteArtifact; the
// backfill command uses it directly, so an existing recording gains sidecars
// without its artifacts being rewritten.
//
// Sidecars are removed rather than left behind when they are not written, so a
// re-conversion that shrinks a file below the threshold (or one running against
// a directory from an older build) can never leave a stale compressed copy for
// the server to serve in place of the current bytes.
func WriteSidecars(path string, data []byte) error {
	return WriteSidecarsAsOf(path, data, time.Time{})
}

// WriteSidecarsAsOf is WriteSidecars for data read from an artifact that may
// be replaced meanwhile. asOf is the artifact's modification time from before
// the read. Each sidecar carries it from the moment it appears, so one made
// from replaced bytes is older than the artifact and the next precompress run
// writes it again. A zero asOf leaves the time of writing.
func WriteSidecarsAsOf(path string, data []byte, asOf time.Time) error {
	if len(data) < precompressMinSize {
		return removeSidecars(path)
	}

	for _, encoding := range PrecompressEncodings {
		sidecar := path + PrecompressSuffix[encoding]
		encoded, err := compress(encoding, data)
		if err != nil {
			return fmt.Errorf("compress %s: %w", sidecar, err)
		}
		// A sidecar that did not shrink the payload is pure overhead; drop it
		// and let the request fall through to the raw file.
		if len(encoded) >= len(data) {
			if err := removeSidecar(sidecar); err != nil {
				return err
			}
			continue
		}
		if err := writeFileAtomicAt(sidecar, encoded, asOf); err != nil {
			return err
		}
	}

	return nil
}

// writeFileAtomic writes through a temporary file in the same directory and
// renames it into place.
//
// The rename is what makes the backfill safe to run against a server that is
// already serving these recordings: a request either sees no sidecar and falls
// back to the raw artifact, or sees a complete one. It can never read a
// half-written compressed file and hand the browser truncated bytes.
func writeFileAtomic(path string, data []byte) error {
	return writeFileAtomicAt(path, data, time.Time{})
}

// writeFileAtomicAt is writeFileAtomic giving the file a modification time,
// unless it is zero, before the file takes its name.
func writeFileAtomicAt(path string, data []byte, modTime time.Time) error {
	dir := filepath.Dir(path)
	tmp, err := storageCreateTemp(dir, "."+filepath.Base(path)+".tmp*")
	if err != nil {
		return fmt.Errorf("create temp for %s: %w", path, err)
	}
	tmpName := tmp.Name()

	cleanup := func() {
		tmp.Close()
		os.Remove(tmpName)
	}

	if _, err := tmp.Write(data); err != nil {
		cleanup()
		return fmt.Errorf("write %s: %w", tmpName, err)
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpName)
		return fmt.Errorf("close %s: %w", tmpName, err)
	}
	if err := storageChmod(tmpName, 0644); err != nil {
		os.Remove(tmpName)
		return fmt.Errorf("chmod %s: %w", tmpName, err)
	}
	if !modTime.IsZero() {
		if err := storageChtimes(tmpName, modTime, modTime); err != nil {
			os.Remove(tmpName)
			return fmt.Errorf("set time of %s: %w", tmpName, err)
		}
	}
	if err := os.Rename(tmpName, path); err != nil {
		os.Remove(tmpName)
		return fmt.Errorf("rename onto %s: %w", path, err)
	}
	return nil
}

// removeSidecars deletes every precompressed variant of path.
func removeSidecars(path string) error {
	for _, encoding := range PrecompressEncodings {
		if err := removeSidecar(path + PrecompressSuffix[encoding]); err != nil {
			return err
		}
	}
	return nil
}

func removeSidecar(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("remove %s: %w", path, err)
	}
	return nil
}
