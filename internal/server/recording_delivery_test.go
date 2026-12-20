package server

import (
	"bytes"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/storage"
	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

// replayServer is the registered mux of an installation anyone may watch
// replays on, where a cache in front of it may keep them, with one converted
// recording that also has its JSON copies.
type replayServer struct {
	*redactionServer
	op Operation
}

const replayName = "mission"

func newReplayServer(t *testing.T, dir string) *replayServer {
	t.Helper()
	s := &replayServer{redactionServer: newRecordingServer(t, dir, "public")}
	if op, err := s.repo.GetByFilename(t.Context(), replayName); err == nil {
		s.op = *op // reopened
		return s
	}
	s.op = Operation{Filename: replayName, WorldName: "altis", MissionName: "Synthetic", StorageFormat: "protobuf", SchemaVersion: 1, ConversionStatus: ConversionStatusCompleted}
	require.NoError(t, s.repo.Store(t.Context(), &s.op))
	writeReplayCopy(t, filepath.Join(s.dataDir, replayName), "old")
	source := `{"worldName":"altis","missionName":"Synthetic","endFrame":2}`
	require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, replayName+".json"), []byte(source), 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, replayName+".json.gz"), gzipBytes(t, source), 0o644))
	return s
}

// writeReplayCopy converts a synthetic recording into output. Its manifest,
// its chunk and its snapshots differ by copy, and all are big enough to carry
// sidecars.
func writeReplayCopy(t *testing.T, output, copy string) {
	t.Helper()
	source := filepath.Join(t.TempDir(), "source.json")
	require.NoError(t, os.WriteFile(source, fmt.Appendf(nil, `{"worldName":"altis","missionName":%q,"endFrame":2}`, strings.Repeat(copy+" ", 512)), 0o644))
	require.NoError(t, storage.NewConverter(300).Convert(t.Context(), source, output))
	require.NoError(t, os.MkdirAll(filepath.Join(output, storage.SnapshotsDirName), 0o755))
	for _, name := range []string{"chunks/0000.pb", "snapshots/7.pb"} {
		require.NoError(t, storage.WriteArtifact(filepath.Join(output, filepath.FromSlash(name)), bytes.Repeat([]byte(copy+" "+name+" "), 512)))
	}
}

// dataRequest is a file under /data with the Accept-Encoding it is asked for
// with.
type dataRequest struct{ name, accept string }

func (r dataRequest) String() string {
	return fmt.Sprintf("%s with Accept-Encoding %q", r.name, r.accept)
}

// nativeRequests ask for every file of the converted copy in every form.
func nativeRequests() []dataRequest {
	var requests []dataRequest
	for _, name := range []string{"manifest.pb", "chunks/0000.pb", "snapshots/7.pb"} {
		for _, accept := range []string{"", "gzip", "zstd"} {
			requests = append(requests, dataRequest{replayName + "/" + name, accept})
		}
		for _, suffix := range []string{".gz", ".zst"} {
			requests = append(requests, dataRequest{replayName + "/" + name + suffix, ""})
		}
	}
	return requests
}

func jsonRequests() []dataRequest {
	return []dataRequest{{replayName + ".json.gz", "gzip"}, {replayName + ".json", ""}}
}

// ask serves a request for a file, with more headers as name and value pairs.
// It fails rather than hangs when the answer waits for a lock the test holds.
func (s *replayServer) ask(t *testing.T, r dataRequest, headers ...string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/ocap/data/"+r.name, nil)
	if r.accept != "" {
		req.Header.Set("Accept-Encoding", r.accept)
	}
	for i := 0; i < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	answered := make(chan *httptest.ResponseRecorder, 1)
	go func() { answered <- s.serve(req) }()
	select {
	case rec := <-answered:
		return rec
	case <-time.After(30 * time.Second):
		t.Fatalf("%s is not answered", r)
		return nil
	}
}

// requireCopy asks for every file and checks that all come from one copy.
func (s *replayServer) requireCopy(t *testing.T, want string, when string) {
	t.Helper()
	for _, r := range nativeRequests() {
		rec := s.ask(t, r)
		require.Equal(t, http.StatusOK, rec.Code, "%s %s", r, when)
		body := responseBody(t, rec)
		switch filepath.Ext(r.name) {
		case ".gz":
			body = decodeGzip(t, body)
		case ".zst":
			body = decodeZstd(t, body)
		}
		assert.Contains(t, string(body), want+" ", "%s %s", r, when)
		assert.Equal(t, r.accept, rec.Header().Get("Content-Encoding"), "%s %s", r, when)
		assert.Equal(t, "no-cache", rec.Header().Get("Cache-Control"), "%s %s", r, when)
	}
	for _, r := range jsonRequests() {
		assert.Equal(t, http.StatusOK, s.ask(t, r).Code, "%s %s", r, when)
	}
}

// requireUnavailable checks that no file is served, and that no cache keeps
// the answer.
func (s *replayServer) requireUnavailable(t *testing.T, when string) {
	t.Helper()
	for _, r := range append(nativeRequests(), jsonRequests()...) {
		requireUnavailable(t, s.ask(t, r), r.String()+" "+when)
	}
}

func requireUnavailable(t *testing.T, rec *httptest.ResponseRecorder, what string) {
	t.Helper()
	require.Equal(t, http.StatusServiceUnavailable, rec.Code, what)
	assert.Equal(t, "private, no-store", rec.Header().Get("Cache-Control"), what)
	assert.Equal(t, "1", rec.Header().Get("Retry-After"), what)
	assert.Empty(t, rec.Header().Get("Etag"), what)
	assert.Empty(t, rec.Header().Get("Content-Encoding"), what)
}

// publish replaces the converted copy as the conversion worker does. While it
// is being written, writing is called.
func (s *replayServer) publish(t *testing.T, copy string, writing func()) error {
	return s.repo.WithCurrentRecording(t.Context(), s.op.ID, replayName, func() error {
		return s.repo.PublishConversion(t.Context(), s.dataDir, s.op.ID, replayName, func(output string) error {
			writeReplayCopy(t, output, copy)
			writing()
			return nil
		})
	})
}

func (s *replayServer) mark(t *testing.T, revision int) {
	t.Helper()
	require.NoError(t, s.repo.MarkChatRedacted(t.Context(), replayName, revision))
}

// onRename calls each time a recording's files have been moved, and lets fail
// refuse a move.
func onRename(t *testing.T, fail func(from, to string) bool, moved func(from, to string)) {
	t.Helper()
	rename := renameUploadArtifact
	t.Cleanup(func() { renameUploadArtifact = rename })
	renameUploadArtifact = func(from, to string) error {
		if fail(from, to) {
			return os.ErrPermission
		}
		if err := rename(from, to); err != nil {
			return err
		}
		moved(from, to)
		return nil
	}
}

// A conversion installs its files before the row that describes them commits,
// and takes them out again when it does not. From the first move to the
// commit or the rollback nothing of the recording is served: not the new
// manifest, and not a chunk, a snapshot or a sidecar either, which an open
// replay would mix with the old manifest and a cache would keep beyond a
// rollback. Before and after, every file comes from the same copy.
func TestUncommittedConversionIsNeverServed(t *testing.T) {
	for _, marked := range []bool{true, false} {
		for _, outcome := range []string{"commits", "is rolled back", "cannot be rolled back"} {
			t.Run(fmt.Sprintf("%s, checked before %t", outcome, marked), func(t *testing.T) {
				dir := t.TempDir()
				s := newReplayServer(t, dir)
				s.requireCopy(t, "old", "before the conversion")
				if !marked {
					s.mark(t, 0)
				}
				if outcome != "commits" {
					_, err := s.repo.db.Exec(`CREATE TRIGGER reject_conversion BEFORE UPDATE OF storage_format ON operations
						BEGIN SELECT RAISE(FAIL, 'synthetic commit failure'); END`)
					require.NoError(t, err)
				}
				output := filepath.Join(s.dataDir, replayName)
				var moves []string
				stuck := outcome == "cannot be rolled back"
				onRename(t, func(from, _ string) bool {
					return stuck && from == output && len(moves) == 2
				}, func(from, to string) {
					moves = append(moves, filepath.Base(from)+" to "+filepath.Base(to))
					s.requireUnavailable(t, "after moving "+moves[len(moves)-1])
				})

				err := s.publish(t, "new", func() { s.requireCopy(t, "old", "while the conversion is written") })

				swap := []string{"mission to " + previousConversion, stagedConversion + " to mission"}
				switch outcome {
				case "commits":
					require.NoError(t, err)
					assert.Equal(t, swap, moves)
					s.requireCopy(t, "new", "after the commit")
				case "is rolled back":
					require.ErrorContains(t, err, "synthetic commit failure")
					assert.Equal(t, append(swap, "mission to "+stagedConversion, previousConversion+" to mission"), moves)
					s.requireCopy(t, "old", "after the rollback")
				default:
					require.ErrorContains(t, err, "withdraw converted recording")
					assert.Equal(t, swap, moves)
					s.requireUnavailable(t, "while the rollback is outstanding")
					require.NoError(t, s.repo.Close())
					stuck = false
					reopened := newReplayServer(t, dir)
					assert.Len(t, moves, 4, "the restart finished the rollback")
					reopened.requireCopy(t, "old", "after the restart")
				}
			})
		}
	}
}

// afterOpen calls opened each time a file was opened for delivery, with the
// number of opens so far.
func afterOpen(t *testing.T, opened func(attempt int)) {
	t.Helper()
	attempts := 0
	t.Cleanup(func() { publicationTestHooks.afterOpen = nil })
	publicationTestHooks.afterOpen = func() {
		attempts++
		opened(attempts)
	}
}

// The files can change between the check of the recording's state and the
// open, or right after the open.
func TestRecordingFileIsPinnedToOneCopy(t *testing.T) {
	everyFile := append(nativeRequests(), jsonRequests()...)

	t.Run("a swap that began before the open was confirmed", func(t *testing.T) {
		for _, marked := range []bool{true, false} {
			s := newReplayServer(t, t.TempDir())
			if marked {
				s.mark(t, CurrentChatRedactionRevision)
			}
			afterOpen(t, func(int) {
				_, err := s.repo.db.Exec(`INSERT OR REPLACE INTO upload_swaps (filename, stage) VALUES (?, 'conversion-synthetic')`, replayName)
				require.NoError(t, err)
			})
			for _, r := range everyFile {
				_, err := s.repo.db.Exec(`DELETE FROM upload_swaps`)
				require.NoError(t, err)
				requireUnavailable(t, s.ask(t, r), r.String())
			}
		}
	})

	t.Run("a state that can no longer be read", func(t *testing.T) {
		for _, r := range everyFile {
			s := newReplayServer(t, t.TempDir())
			s.mark(t, CurrentChatRedactionRevision)
			afterOpen(t, func(int) { require.NoError(t, s.repo.Close()) })
			requireUnavailable(t, s.ask(t, r), r.String())
			requireUnavailable(t, s.ask(t, r), r.String()+" with the database closed")
		}
	})

	t.Run("a file that was not there yet", func(t *testing.T) {
		s := newReplayServer(t, t.TempDir())
		s.mark(t, CurrentChatRedactionRevision)
		chunk := filepath.Join(s.dataDir, replayName, "chunks", "0001.pb")
		afterOpen(t, func(attempt int) {
			if attempt == 1 {
				require.NoError(t, storage.WriteArtifact(chunk, protoPayload()))
			}
		})
		rec := s.ask(t, dataRequest{replayName + "/chunks/0001.pb", "gzip"})
		require.Equal(t, http.StatusOK, rec.Code)
		assert.Equal(t, protoPayload(), responseBody(t, rec))
	})

	// The mark read before the open says nothing about a file that replaced
	// the one it was set for.
	t.Run("a chat file whose check was withdrawn", func(t *testing.T) {
		s := newReplayServer(t, t.TempDir())
		storeLeakyRecording(t, s.dataDir, replayName)
		for _, r := range everyFile {
			if !strings.Contains(r.name, "manifest") && !strings.Contains(r.name, "json") {
				continue
			}
			s.mark(t, CurrentChatRedactionRevision)
			afterOpen(t, func(int) { s.mark(t, 0) })
			rec := s.ask(t, r)
			require.Equal(t, http.StatusOK, rec.Code, r)
			assert.False(t, leaks(t, rec), r)
		}
	})

	if runtime.GOOS == "windows" {
		t.Skip("Windows does not let an open file be replaced")
	}

	t.Run("a copy replaced after the open", func(t *testing.T) {
		for _, marked := range []bool{true, false} {
			s := newReplayServer(t, t.TempDir())
			for i, r := range nativeRequests() {
				s.mark(t, 0)
				if marked {
					s.mark(t, CurrentChatRedactionRevision)
				}
				replacement := fmt.Sprintf("replacement-%d", i)
				afterOpen(t, func(attempt int) {
					if attempt == 1 {
						require.NoError(t, s.publish(t, replacement, func() {}))
					}
				})
				rec := s.ask(t, r)
				require.Equal(t, http.StatusOK, rec.Code, r)
				publicationTestHooks.afterOpen = nil
				s.requireCopy(t, replacement, "after the replacement")
				assert.Equal(t, s.ask(t, r).Body.Bytes(), rec.Body.Bytes(), r)
			}
		}
	})

	t.Run("a file replaced at every attempt", func(t *testing.T) {
		s := newReplayServer(t, t.TempDir())
		chunk := filepath.Join(s.dataDir, replayName, "chunks", "0000.pb")
		attempts := 0
		afterOpen(t, func(attempt int) {
			attempts = attempt
			require.NoError(t, os.WriteFile(chunk+".new", protoPayload(), 0o644))
			require.NoError(t, os.Rename(chunk+".new", chunk))
		})
		requireUnavailable(t, s.ask(t, dataRequest{name: replayName + "/chunks/0000.pb"}), "a chunk that never settles")
		assert.Equal(t, publishedOpenAttempts, attempts)
	})
}

// A repair can write a recording's files anew and keep their size and time,
// and a cache may hold what it kept from before under their date. The bytes
// are all that tells a cache it is current.
func TestRevalidationSeesARepairThatKeepsTheTime(t *testing.T) {
	s := newReplayServer(t, t.TempDir())
	s.mark(t, CurrentChatRedactionRevision)
	stamp := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	date := stamp.Format(http.TimeFormat)
	// write stores every file as of stamp, with contents that differ by copy
	// and not in size.
	write := func(copy string) {
		base := filepath.Join(s.dataDir, replayName)
		writeReplayCopy(t, base, copy)
		source := fmt.Sprintf(`{"worldName":"altis","missionName":%q,"endFrame":2}`, copy)
		require.NoError(t, os.WriteFile(base+".json", []byte(source), 0o644))
		require.NoError(t, os.WriteFile(base+".json.gz", gzipBytes(t, source), 0o644))
		require.NoError(t, filepath.WalkDir(s.dataDir, func(path string, _ os.DirEntry, err error) error {
			return errors.Join(err, os.Chtimes(path, stamp, stamp))
		}))
	}
	write("old")
	requests := append(nativeRequests(), jsonRequests()...)
	cached := map[dataRequest]*httptest.ResponseRecorder{}
	for _, r := range requests {
		rec := s.ask(t, r)
		require.Equal(t, http.StatusOK, rec.Code, r)
		assert.Empty(t, rec.Header().Get("Last-Modified"), "%s gives a cache no date to ask by", r)
		tag := rec.Header().Get("Etag")
		require.NotEmpty(t, tag, r)
		assert.Equal(t, http.StatusNotModified, s.ask(t, r, "If-None-Match", tag).Code, "%s is still current", r)
		part := s.ask(t, r, "Range", "bytes=0-9", "If-Range", tag)
		require.Equal(t, http.StatusPartialContent, part.Code, r)
		assert.Equal(t, rec.Body.Bytes()[:10], part.Body.Bytes(), r)
		cached[r] = rec
	}

	write("new")
	for _, r := range requests {
		old := cached[r]
		fresh := s.ask(t, r)
		require.Equal(t, http.StatusOK, fresh.Code, r)
		require.NotEqual(t, old.Body.Bytes(), fresh.Body.Bytes(), r)
		assert.NotEqual(t, old.Header().Get("Etag"), fresh.Header().Get("Etag"), r)
		for _, condition := range [][]string{
			{"If-Modified-Since", date},
			{"If-Unmodified-Since", date},
			{"If-None-Match", old.Header().Get("Etag")},
			{"If-None-Match", old.Header().Get("Etag"), "If-Modified-Since", date},
			{"If-Range", date, "Range", "bytes=10-"},
			{"If-Range", old.Header().Get("Etag"), "Range", "bytes=10-"},
		} {
			rec := s.ask(t, r, condition...)
			require.Equal(t, http.StatusOK, rec.Code, "%s, %v", r, condition)
			assert.Equal(t, fresh.Body.Bytes(), rec.Body.Bytes(), "%s, %v", r, condition)
		}
	}
}

// A cache keeps what it may for a week. An answer that a file is missing, or
// cannot be served now, is wrong as soon as the recording is converted,
// repaired or restored.
func TestMissingRecordingFilesAreNotCached(t *testing.T) {
	s := newReplayServer(t, t.TempDir())
	broken := Operation{Filename: "broken", WorldName: "altis", MissionName: "Broken"}
	require.NoError(t, s.repo.Store(t.Context(), &broken))
	require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, "broken.json.gz"), []byte("{"), 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, "readme.txt"), []byte("synthetic"), 0o644))
	require.NoError(t, os.Remove(filepath.Join(s.dataDir, replayName, "chunks", "0000.pb.gz")))
	for name, status := range map[string]int{
		"mission/chunks/0001.pb":     http.StatusNotFound,
		"mission/chunks/0001.pb.zst": http.StatusNotFound,
		"mission/chunks/0000.pb.gz":  http.StatusNotFound,
		"missing/manifest.pb":        http.StatusNotFound,
		"missing.json.gz":            http.StatusNotFound,
		"missing.txt":                http.StatusNotFound,
		"MISSION/manifest.pb":        http.StatusNotFound,
		"mission/manifest.json":      http.StatusNotFound,
		"broken/manifest.pb":         http.StatusNotFound,
		"broken.json.gz":             http.StatusServiceUnavailable,
	} {
		rec := s.ask(t, dataRequest{name: name})
		require.Equal(t, status, rec.Code, name)
		assert.Equal(t, "private, no-store", rec.Header().Get("Cache-Control"), name)
	}
	assert.Equal(t, "no-cache", s.ask(t, dataRequest{name: "readme.txt"}).Header().Get("Cache-Control"))
}

// Some archives keep only the compressed copy of a chunk, to be asked for by
// name.
func TestCompressedChunkWithoutItsArtifact(t *testing.T) {
	s := newReplayServer(t, t.TempDir())
	chunk := filepath.Join(s.dataDir, replayName, "chunks", "0000.pb")
	want, err := os.ReadFile(chunk)
	require.NoError(t, err)
	require.NoError(t, os.Remove(chunk))
	for suffix, decode := range map[string]func(*testing.T, []byte) []byte{".gz": decodeGzip, ".zst": decodeZstd} {
		rec := s.ask(t, dataRequest{name: replayName + "/chunks/0000.pb" + suffix})
		require.Equal(t, http.StatusOK, rec.Code, suffix)
		assert.Empty(t, rec.Header().Get("Content-Encoding"), suffix)
		assert.Equal(t, want, decode(t, rec.Body.Bytes()), suffix)
	}
	assert.Equal(t, http.StatusNotFound, s.ask(t, dataRequest{replayName + "/chunks/0000.pb", "gzip"}).Code)
}

// The file server answers for a directory by its time alone.
func TestDirectoryListingIsNotRevalidatedByDate(t *testing.T) {
	s := newReplayServer(t, t.TempDir())
	rec := s.ask(t, dataRequest{}, "If-Modified-Since", time.Now().Add(time.Hour).UTC().Format(http.TimeFormat))
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Contains(t, rec.Body.String(), replayName)
	require.NoError(t, os.MkdirAll(filepath.Join(s.dataDir, "other.json.gz", "inside"), 0o755))
	require.NoError(t, s.repo.Store(t.Context(), &Operation{Filename: "other", WorldName: "altis", MissionName: "Other"}))
	s.redactor.redact = func(string, string, ingestion.ChatPart) (bool, error) { return false, nil }
	assert.Equal(t, http.StatusNotFound, s.ask(t, dataRequest{name: "other.json.gz"}).Code, "a directory is no JSON copy")
}

// A JSON download made from a native recording reads its files one after the
// other, so the recording must still be the same once it is done.
func TestDownloadOfARecordingReplacedWhileItIsExported(t *testing.T) {
	newServer := func(t *testing.T) *replayServer {
		s := newReplayServer(t, t.TempDir())
		native := Operation{Filename: "native", WorldName: "altis", MissionName: "Native", StorageFormat: "protobuf",
			SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: ConversionStatusCompleted}
		require.NoError(t, s.repo.Store(t.Context(), &native))
		manifest, err := proto.Marshal(&pbv2.Manifest{Version: uint32(storage.SchemaVersionV2), FrameCount: 1,
			Mission: &pbv2.MissionMeta{MissionName: "Native"}})
		require.NoError(t, err)
		require.NoError(t, os.MkdirAll(filepath.Join(s.dataDir, "native", "chunks"), 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, "native", "manifest.pb"), manifest, 0o644))
		t.Cleanup(func() { v2DownloadTestHooks.beforeWait = nil })
		return s
	}
	download := dataRequest{"native.json.gz", "gzip"}

	t.Run("unchanged", func(t *testing.T) {
		s := newServer(t)
		rec := s.ask(t, download)
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		assert.Contains(t, string(responseBody(t, rec)), `"missionName":"Native"`)
		tag := rec.Header().Get("Etag")
		require.NotEmpty(t, tag)
		assert.Equal(t, http.StatusNotModified, s.ask(t, download, "If-None-Match", tag).Code)
	})

	t.Run("rollback cannot hide a snapshot during export", func(t *testing.T) {
		s := newServer(t)
		dir := filepath.Join(s.dataDir, "native")
		manifest, err := proto.Marshal(&pbv2.Manifest{Version: 2, FrameCount: 1, Mission: &pbv2.MissionMeta{MissionName: "Native"}, SnapshotUnitIds: []uint32{7}})
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join(dir, "manifest.pb"), manifest, 0644))
		require.NoError(t, os.MkdirAll(filepath.Join(dir, "snapshots"), 0755))
		series, err := proto.Marshal(&pbv1.PlayerSnapshotSeries{UnitId: 7, Events: []*pbv1.Event{{Type: "ace_medical", Message: "synthetic-marker"}}})
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join(dir, "snapshots", "7.pb"), series, 0644))
		// Park and restore the same directory while waiting for the export slot.
		v2DownloadTestHooks.beforeWait = func() {
			release := s.repo.holdArtifacts("native")
			defer release()
			assert.NoError(t, os.Rename(dir, dir+".parked"))
			assert.NoError(t, os.Rename(dir+".parked", dir))
		}
		t.Cleanup(func() { v2DownloadTestHooks.beforeExport = nil })
		v2DownloadTestHooks.beforeExport = func() {
			lock := &s.repo.artifactLocks[s.repo.artifactLocks.stripe("native")]
			if lock.TryLock() {
				lock.Unlock()
				t.Error("an upload can park the directory during export")
			}
		}
		rec := s.ask(t, download)
		require.Equal(t, http.StatusOK, rec.Code)
		assert.Contains(t, string(responseBody(t, rec)), "synthetic-marker")
	})

	t.Run("a swap in progress", func(t *testing.T) {
		s := newServer(t)
		v2DownloadTestHooks.beforeWait = func() {
			_, err := s.repo.db.Exec(`INSERT INTO upload_swaps (filename, stage) VALUES ('native', 'upload-synthetic')`)
			require.NoError(t, err)
		}
		requireUnavailable(t, s.ask(t, download), "a download of a recording being replaced")
	})

	t.Run("a manifest replaced", func(t *testing.T) {
		s := newServer(t)
		manifest := filepath.Join(s.dataDir, "native", "manifest.pb")
		v2DownloadTestHooks.beforeWait = func() {
			data, err := os.ReadFile(manifest)
			require.NoError(t, err)
			require.NoError(t, os.WriteFile(manifest+".new", data, 0o644))
			require.NoError(t, os.Rename(manifest+".new", manifest))
		}
		requireUnavailable(t, s.ask(t, download), "a download of a recording replaced meanwhile")
	})

	t.Run("a manifest that cannot be read", func(t *testing.T) {
		s := newServer(t)
		v2DownloadTestHooks.beforeWait = func() {
			f, err := os.OpenFile(filepath.Join(s.dataDir, "native", "manifest.pb"), os.O_WRONLY|os.O_TRUNC, 0)
			require.NoError(t, err)
			_, err = f.Write([]byte{0x08, 0x02, 0xff})
			require.NoError(t, errors.Join(err, f.Close()))
		}
		rec := s.ask(t, download)
		require.Equal(t, http.StatusInternalServerError, rec.Code)
		assert.Equal(t, "private, no-store", rec.Header().Get("Cache-Control"))
	})
}

func TestContentETag(t *testing.T) {
	data := protoPayload()
	assert.Equal(t, etagFor(data), contentETag(bytes.NewReader(data), int64(len(data))))
	assert.NotEqual(t, etagFor(data), contentETag(bytes.NewReader(data), int64(len(data))-1))
	assert.Empty(t, contentETag(bytes.NewReader(data), int64(len(data))+1), "a file cut off since its size was read")
	assert.Empty(t, contentETag(bytes.NewReader(nil), maxValidatedBytes+1), "a file too big to read for a validator")
	assert.Empty(t, contentETag(failingReaderAt{}, 1))
}

type failingReaderAt struct{}

func (failingReaderAt) ReadAt([]byte, int64) (int, error) {
	return 0, errors.New("synthetic read failure")
}

// A handler without a database, as the file tests use one, has no
// replacements to look out for.
func TestPublicationStateWithoutARepository(t *testing.T) {
	state, err := (&Handler{}).settledPublication(httptest.NewRequest(http.MethodGet, "/", nil), replayName)
	require.NoError(t, err)
	assert.Equal(t, publication{}, state)
	_, err = (&Handler{}).settledPublication(httptest.NewRequest(http.MethodGet, "/?id=1", nil), replayName)
	require.ErrorIs(t, err, errRetiredRecording, "and no recording a request could be bound to")
}

func TestWarmReplayCacheAfterPublication(t *testing.T) {
	s := newReplayServer(t, t.TempDir())
	// A fresh cache hit bypasses the mux. Only revalidate when required by
	// the cached response and reuse the previous bytes on 304.
	cache := map[dataRequest]*httptest.ResponseRecorder{}
	fetch := func(r dataRequest) string {
		old := cache[r]
		if old == nil {
			cache[r] = s.ask(t, r)
		} else if old.Header().Get("Cache-Control") == "no-cache" {
			next := s.ask(t, r, "If-None-Match", old.Header().Get("ETag"))
			if next.Code != http.StatusNotModified {
				cache[r] = next
			}
		}
		require.Equal(t, 200, cache[r].Code)
		return string(responseBody(t, cache[r]))
	}
	for _, part := range []string{"old", "new"} {
		if part == "new" {
			require.NoError(t, s.publish(t, part, func() {}))
		}
		for _, name := range []string{"manifest.pb", "chunks/0000.pb", "snapshots/7.pb"} {
			req := dataRequest{replayName + "/" + name, "gzip"}
			assert.Contains(t, fetch(req), part+" ", name)
		}
	}
}

// A replacement that commits while a bound request is answered retires it.
func TestBoundRequestIsRetiredMidway(t *testing.T) {
	retire := func(t *testing.T, s *replayServer, name string) {
		_, err := s.repo.db.Exec(`UPDATE operations SET id = id + 100 WHERE filename = ?`, name)
		require.NoError(t, err)
	}
	t.Run("stored file", func(t *testing.T) {
		s := newReplayServer(t, t.TempDir())
		bound := dataRequest{fmt.Sprintf("%s/manifest.pb?id=%d", replayName, s.op.ID), ""}
		require.Equal(t, http.StatusOK, s.ask(t, bound).Code)
		t.Cleanup(func() { publicationTestHooks.afterOpen = nil })
		publicationTestHooks.afterOpen = func() { retire(t, s, replayName) }
		assert.Equal(t, http.StatusNotFound, s.ask(t, bound).Code)
	})
	t.Run("native export", func(t *testing.T) {
		s := newReplayServer(t, t.TempDir())
		native := Operation{Filename: "native", WorldName: "altis", MissionName: "Native", StorageFormat: "protobuf",
			SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: ConversionStatusCompleted}
		require.NoError(t, s.repo.Store(t.Context(), &native))
		manifest, err := proto.Marshal(&pbv2.Manifest{Version: uint32(storage.SchemaVersionV2), FrameCount: 1, Mission: &pbv2.MissionMeta{MissionName: "Native"}})
		require.NoError(t, err)
		require.NoError(t, os.MkdirAll(filepath.Join(s.dataDir, "native", "chunks"), 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, "native", "manifest.pb"), manifest, 0o644))
		bound := dataRequest{fmt.Sprintf("native.json.gz?id=%d", native.ID), "gzip"}
		require.Equal(t, http.StatusOK, s.ask(t, bound).Code)

		t.Cleanup(func() { v2DownloadTestHooks.beforeExport = nil })
		v2DownloadTestHooks.beforeExport = func() { retire(t, s, "native") }
		assert.Equal(t, http.StatusNotFound, s.ask(t, bound).Code, "replaced while it was exported")
		// Replaced after the file was looked for and before the export began.
		rec := httptest.NewRecorder()
		h := &Handler{repoOperation: s.repo, setting: Setting{Data: s.dataDir}}
		require.True(t, h.serveV2AsV1Download(rec, httptest.NewRequest(http.MethodHead, "/ocap/data/"+bound.name, nil), "/native.json.gz"))
		assert.Equal(t, http.StatusNotFound, rec.Code)
	})
}
