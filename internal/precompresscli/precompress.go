// Package precompresscli implements `ocap-webserver precompress`, the backfill
// that gives recordings converted before precompression existed the same
// sidecars a fresh conversion writes.
//
// Without it the feature would only ever apply to new uploads: an existing
// library keeps being compressed on every request by whatever sits in front of
// the server, and never benefits from the higher offline compression level.
package precompresscli

import (
	"bytes"
	"context"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
)

// Run is the entry point for `ocap-webserver precompress ...`. Returns the
// process exit code.
func Run(args []string) int {
	return run(args, defaultDeps())
}

// deps bundles injectable dependencies for the precompress CLI.
type deps struct {
	loadSettings  func() (server.Setting, error)
	statFile      func(string) (os.FileInfo, error)
	readFile      func(string) ([]byte, error)
	writeSidecars func(string, []byte, time.Time) error
	protectedFile func(string) bool
	artifactsOnly bool
	stdout        io.Writer
	stderr        io.Writer
}

func defaultDeps() deps {
	return deps{
		loadSettings:  server.NewSetting,
		statFile:      os.Stat,
		readFile:      os.ReadFile,
		writeSidecars: storage.WriteSidecarsAsOf,
		stdout:        os.Stdout,
		stderr:        os.Stderr,
	}
}

// Stats is the tally reported at the end of a run.
type Stats = server.PrecompressStats

// BackfillResult is the outcome of Backfill.
type BackfillResult = server.PrecompressResult

// maxBackfillErrors bounds the error lines Backfill returns.
const maxBackfillErrors = 20

// Backfill runs the precompress command's backfill under root for the
// admin API, quietly, returning its tally and first errors instead of
// printing them. It fails when any artifact failed. The caller keeps
// writers away from root.
func Backfill(ctx context.Context, root string, dryRun, force bool) (server.PrecompressResult, error) {
	return backfill(ctx, root, dryRun, force, defaultDeps())
}

func backfill(ctx context.Context, root string, dryRun, force bool, d deps) (BackfillResult, error) {
	if err := ctx.Err(); err != nil {
		return BackfillResult{}, err
	}
	d.artifactsOnly = true
	if d.protectedFile == nil {
		if setting, err := d.loadSettings(); err == nil {
			d.protectedFile = server.ProtectedDatabaseFile(setting.DB)
		}
	}
	var problems bytes.Buffer
	d.stdout, d.stderr = io.Discard, &problems
	result := BackfillResult{Root: root, DryRun: dryRun, Stats: walk(root, dryRun, force, true, d)}
	for _, line := range strings.Split(strings.TrimSpace(problems.String()), "\n") {
		if line = strings.TrimSpace(line); line != "" && len(result.Errors) < maxBackfillErrors {
			result.Errors = append(result.Errors, line)
		}
	}
	if result.Stats.Failed > 0 {
		return result, fmt.Errorf("%d artifacts failed", result.Stats.Failed)
	}
	return result, nil
}

func run(args []string, d deps) int {
	fs := flag.NewFlagSet("precompress", flag.ContinueOnError)
	fs.SetOutput(d.stderr)

	dataDir := fs.String("data", "", "Recording data directory (default: the configured OCAP_DATA)")
	dryRun := fs.Bool("dry-run", false, "Report what would be written without touching the disk")
	force := fs.Bool("force", false, "Rewrite sidecars even when an up-to-date one already exists")
	quiet := fs.Bool("quiet", false, "Only print the summary")

	fs.Usage = func() {
		fmt.Fprintf(d.stderr, "Usage: precompress [options]\n\n")
		fmt.Fprintf(d.stderr, "Writes .zst and .gz sidecars next to every .pb artifact under the data\n")
		fmt.Fprintf(d.stderr, "directory, so recordings converted before precompression existed are served\n")
		fmt.Fprintf(d.stderr, "the same way new ones are. Safe to run against a live server.\n\n")
		fmt.Fprintf(d.stderr, "Options:\n")
		fs.PrintDefaults()
		fmt.Fprintf(d.stderr, "\nExamples:\n")
		fmt.Fprintf(d.stderr, "  precompress --dry-run       Show what is missing\n")
		fmt.Fprintf(d.stderr, "  precompress                 Backfill everything missing\n")
		fmt.Fprintf(d.stderr, "  precompress --force         Rebuild every sidecar\n")
	}

	if err := fs.Parse(args); err != nil {
		return 2
	}

	root := *dataDir
	if root == "" {
		setting, err := d.loadSettings()
		if err != nil {
			fmt.Fprintf(d.stderr, "precompress: load settings: %v\n", err)
			return 1
		}
		root = setting.Data
	}
	if root == "" {
		fmt.Fprintln(d.stderr, "precompress: no data directory configured; pass --data")
		return 1
	}
	if info, err := os.Stat(root); err != nil || !info.IsDir() {
		fmt.Fprintf(d.stderr, "precompress: %s is not a directory\n", root)
		return 1
	}

	stats := walk(root, *dryRun, *force, *quiet, d)

	printSummary(d.stdout, root, stats, *dryRun)
	if stats.Failed > 0 {
		return 1
	}
	return 0
}

// isArtifact reports whether a path is a protobuf artifact rather than one of
// the sidecars written next to it.
func isArtifact(path string) bool {
	return strings.EqualFold(filepath.Ext(path), ".pb")
}

// isRecordingArtifact reports whether rel (slash-separated, relative to a
// recording directory or data root) is a protobuf artifact a recording stores:
// manifest.pb, chunks/*.pb, or snapshots/*.pb (optionally under one recording
// directory segment).
func isRecordingArtifact(rel string) bool {
	if isDirectRecordingArtifact(rel) {
		return true
	}
	_, rest, ok := strings.Cut(rel, "/")
	return ok && isDirectRecordingArtifact(rest)
}

func isDirectRecordingArtifact(rel string) bool {
	if rel == "manifest.pb" {
		return true
	}
	dir, name, ok := strings.Cut(rel, "/")
	if !ok || strings.Contains(name, "/") || !isArtifact(name) {
		return false
	}
	return dir == "chunks" || dir == storage.SnapshotsDirName
}

// needsSidecars reports whether path is missing an up-to-date sidecar for any
// coding. A sidecar older than the artifact is treated as missing; a sidecar
// sharing the artifact's exact timestamp is verified against the artifact's
// bytes so an equal-mtime repair never leaves a stale compressed copy.
func needsSidecars(path string, info os.FileInfo) bool {
	for _, coding := range storage.PrecompressEncodings {
		sidecarPath := path + storage.PrecompressSuffix[coding]
		sidecar, err := os.Stat(sidecarPath)
		if err != nil || sidecar.ModTime().Before(info.ModTime()) {
			return true
		}
		if sidecar.ModTime().Equal(info.ModTime()) && !sidecarMatchesArtifact(coding, sidecarPath, path) {
			return true
		}
	}
	return false
}

func sidecarMatchesArtifact(coding, sidecarPath, artifactPath string) bool {
	sf, err := os.Open(sidecarPath)
	if err != nil {
		return false
	}
	defer sf.Close()
	af, err := os.Open(artifactPath)
	if err != nil {
		return false
	}
	defer af.Close()
	match, err := storage.DecodesTo(coding, sf, af)
	return err == nil && match
}

// sidecarBytes returns the size of the smallest existing sidecar, which is what
// a modern browser would actually download.
func sidecarBytes(path string, fallback int64) int64 {
	best := fallback
	for _, coding := range storage.PrecompressEncodings {
		if info, err := os.Stat(path + storage.PrecompressSuffix[coding]); err == nil {
			if info.Size() < best {
				best = info.Size()
			}
		}
	}
	return best
}

func walk(root string, dryRun, force, quiet bool, d deps) Stats {
	var stats Stats
	var artifacts []string

	_ = filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			fmt.Fprintf(d.stderr, "  skip %s: %v\n", path, err)
			return nil
		}
		// Never follow symlinks or encode non-regular files.
		if entry.IsDir() || !entry.Type().IsRegular() || !isArtifact(path) {
			return nil
		}
		if d.artifactsOnly {
			rel, relErr := filepath.Rel(root, path)
			if relErr != nil || !isRecordingArtifact(filepath.ToSlash(rel)) {
				return nil
			}
		}
		artifacts = append(artifacts, path)
		return nil
	})

	// Deterministic order keeps a --dry-run diffable against the real run.
	sort.Strings(artifacts)

	for _, path := range artifacts {
		info, err := d.statFile(path)
		if err != nil {
			fmt.Fprintf(d.stderr, "  skip %s: %v\n", path, err)
			stats.Failed++
			continue
		}
		if d.protectedFile != nil && d.protectedFile(path) {
			fmt.Fprintf(d.stderr, "  skip %s: aliases a protected database file\n", path)
			stats.Failed++
			continue
		}
		stats.Scanned++
		stats.RawBytes += info.Size()

		if !force && !needsSidecars(path, info) {
			stats.Skipped++
			stats.BestBytes += sidecarBytes(path, info.Size())
			continue
		}

		rel, _ := filepath.Rel(root, path)

		if dryRun {
			stats.Written++
			stats.BestBytes += info.Size() // unknown until written; count raw
			if !quiet {
				fmt.Fprintf(d.stdout, "  would write sidecars for %s (%s)\n", rel, humanBytes(info.Size()))
			}
			continue
		}

		data, err := d.readFile(path)
		if err != nil {
			fmt.Fprintf(d.stderr, "  read %s: %v\n", rel, err)
			stats.Failed++
			continue
		}
		// info is from before the read: an artifact replaced since is newer
		// than the sidecars, so they are not served for it.
		if err := d.writeSidecars(path, data, info.ModTime()); err != nil {
			fmt.Fprintf(d.stderr, "  %s: %v\n", rel, err)
			stats.Failed++
			continue
		}

		best := sidecarBytes(path, info.Size())
		stats.Written++
		stats.BestBytes += best
		if !quiet {
			fmt.Fprintf(d.stdout, "  %s  %s -> %s\n", rel, humanBytes(info.Size()), humanBytes(best))
		}
	}

	return stats
}

func printSummary(w io.Writer, root string, s Stats, dryRun bool) {
	verb := "written"
	if dryRun {
		verb = "would write"
	}
	fmt.Fprintf(w, "\n%s\n", root)
	fmt.Fprintf(w, "  artifacts scanned : %d\n", s.Scanned)
	fmt.Fprintf(w, "  sidecars %-9s: %d\n", verb, s.Written)
	fmt.Fprintf(w, "  already current   : %d\n", s.Skipped)
	if s.Failed > 0 {
		fmt.Fprintf(w, "  failed            : %d\n", s.Failed)
	}
	if !dryRun && s.RawBytes > 0 {
		fmt.Fprintf(w, "  raw total         : %s\n", humanBytes(s.RawBytes))
		fmt.Fprintf(w, "  best-coding total : %s (%.1fx smaller)\n",
			humanBytes(s.BestBytes), float64(s.RawBytes)/float64(max(s.BestBytes, 1)))
	}
}

func humanBytes(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	div, exp := int64(unit), 0
	for v := n / unit; v >= unit && exp < 3; v /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %cB", float64(n)/float64(div), "KMGT"[exp])
}
