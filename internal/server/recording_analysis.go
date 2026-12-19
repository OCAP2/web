package server

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"maps"
	"os"
	"path"
	"slices"
	"strings"
	"sync"

	"github.com/OCAP2/web/internal/storage"
)

// ErrRecordingUnavailable reports a recording that cannot be read right now:
// it is being replaced, or a failed upload of it is waiting to be rolled back.
var ErrRecordingUnavailable = errors.New("the recording is being replaced or recovered")

// RecordingWorker reads and maintains recordings for the agent API. The
// conversion worker implements it; the handler cannot import that package.
type RecordingWorker interface {
	// AnalyzeRecording reads a recording's manifest into a report of its
	// roster, combat, connections, server FPS and Zeus activity.
	AnalyzeRecording(ctx context.Context, op Operation) (*RecordingAnalysis, error)
	// ConvertPending converts one recording waiting for conversion or an
	// explicitly selected completed JSON recording, and reports false when
	// another converter has already taken it.
	ConvertPending(ctx context.Context, id int64, filename string, allowCompletedJSON bool) (bool, error)
	// ComputeStatsFor rebuilds a recording's dashboard stats and player index.
	ComputeStatsFor(ctx context.Context, op Operation) error
	// RecordingManifest reads a recording's entities and events.
	RecordingManifest(ctx context.Context, op Operation) (*storage.Manifest, error)
	// NativeManifestAvailable reports whether the worker would use the native
	// manifest instead of a JSON copy, without opening the JSON recording.
	// The caller holds the recording's publication reservation.
	NativeManifestAvailable(ctx context.Context, op Operation) bool
	// FrameStates reads every entity's state at one frame.
	FrameStates(ctx context.Context, op Operation, frame uint32) ([]storage.FrameState, error)
	// EventResolution reads who controlled each player unit, and the side of
	// each unit in a hit or kill, at the frames of the recording's events.
	EventResolution(ctx context.Context, op Operation) (*EventResolution, error)
}

// EventResolution is what the statistics credit kills and team kills by: a
// player unit's control and a unit's side at the frame of each event, which
// an AI takeover or a reconnect on another side changes from what the unit
// spawned with.
type EventResolution struct {
	Control storage.PlayerControl
	Sides   storage.EventSides
}

// ControlledByAI reports whether the recording shows no player controlled
// the unit at frame. A frame without a recorded control flag is not AI.
func (r *EventResolution) ControlledByAI(entityID, frame uint32) bool {
	controlled, known := r.Control.At(entityID, frame)
	return known && !controlled
}

// SideAt is the side recorded for the unit at frame, or fallback when none
// was. Only WEST, EAST, GUER and CIV are sides; anything else is "", which
// never matches, as in the statistics.
func (r *EventResolution) SideAt(entityID, frame uint32, fallback string) string {
	if side := knownSide(r.Sides[frame][entityID]); side != "" {
		return side
	}
	return knownSide(fallback)
}

func knownSide(side string) string {
	switch side = strings.ToUpper(strings.TrimSpace(side)); side {
	case "WEST", "EAST", "GUER", "CIV":
		return side
	}
	return ""
}

// Attribution values: how kills were credited and sides read.
const (
	AttributionEventFrame = "event-frame"
	// AttributionEstimate credits by the units' spawn definitions, when the
	// recording's control and side samples could not be read.
	AttributionEstimate = "estimate"
)

// PrecompressFunc writes missing .zst and .gz sidecars under root, as
// `precompress` does, and returns its tally.
type PrecompressFunc func(ctx context.Context, root string, dryRun, force bool) (PrecompressResult, error)

// PrecompressStats is the tally of a precompression run.
type PrecompressStats struct {
	Scanned   int   `json:"scanned"`
	Written   int   `json:"written"`
	Skipped   int   `json:"skipped"`
	Failed    int   `json:"failed"`
	RawBytes  int64 `json:"rawBytes"`
	BestBytes int64 `json:"bestBytes"`
}

// PrecompressResult is the outcome of a precompression run.
type PrecompressResult struct {
	Root   string           `json:"root"`
	DryRun bool             `json:"dryRun"`
	Stats  PrecompressStats `json:"stats"`
	Errors []string         `json:"errors,omitempty"`
}

// RecordingAnalysis summarizes one recording from its manifest: what the
// playback shows across a whole mission, without its unit positions.
type RecordingAnalysis struct {
	// Source is the copy that was read: native (v2 protobuf), json, or
	// protobuf (converted v1).
	Source              string              `json:"source"`
	WorldName           string              `json:"worldName"`
	MissionName         string              `json:"missionName"`
	MissionAuthor       string              `json:"missionAuthor,omitempty"`
	AddonVersion        string              `json:"addonVersion,omitempty"`
	ExtensionVersion    string              `json:"extensionVersion,omitempty"`
	CaptureDelaySeconds float64             `json:"captureDelaySeconds"`
	EndFrame            uint32              `json:"endFrame"`
	DurationSeconds     float64             `json:"durationSeconds"`
	EndMission          *AnalysisEndMission `json:"endMission,omitempty"`
	Roster              AnalysisRoster      `json:"roster"`
	Combat              AnalysisCombat      `json:"combat"`
	Connections         AnalysisConnections `json:"connections"`
	ServerFPS           *AnalysisFPS        `json:"serverFps,omitempty"`
	Zeus                AnalysisZeus        `json:"zeus"`
	EventCounts         []AnalysisCount     `json:"eventCounts"`
	Integrity           AnalysisIntegrity   `json:"integrity"`
}

// AnalysisCount is one ranked name.
type AnalysisCount struct {
	Name  string `json:"name"`
	Count int    `json:"count"`
}

// AnalysisEndMission is how the mission ended, when the recording says.
type AnalysisEndMission struct {
	Side        string  `json:"side,omitempty"`
	Message     string  `json:"message,omitempty"`
	Frame       uint32  `json:"frame"`
	TimeSeconds float64 `json:"timeSeconds"`
}

// AnalysisRoster counts the recording's entities. A player who reconnected or
// respawned has several units, so DistinctPlayers can be below PlayerUnits.
type AnalysisRoster struct {
	Entities        int              `json:"entities"`
	Units           int              `json:"units"`
	Vehicles        int              `json:"vehicles"`
	PlayerUnits     int              `json:"playerUnits"`
	DistinctPlayers int              `json:"distinctPlayers"`
	AIUnits         int              `json:"aiUnits"`
	Sides           []AnalysisCount  `json:"sides"`
	PlayerSides     []AnalysisCount  `json:"playerSides"`
	PlayerGroups    []AnalysisCount  `json:"playerGroups"`
	PlayerRoles     []AnalysisCount  `json:"playerRoles"`
	VehicleClasses  []AnalysisCount  `json:"vehicleClasses"`
	Players         []AnalysisPlayer `json:"players"`
}

// AnalysisPlayer is one player unit.
type AnalysisPlayer struct {
	EntityID   uint32 `json:"entityId"`
	Name       string `json:"name"`
	UID        string `json:"uid,omitempty"`
	Side       string `json:"side"`
	Group      string `json:"group,omitempty"`
	Role       string `json:"role,omitempty"`
	StartFrame uint32 `json:"startFrame"`
	EndFrame   uint32 `json:"endFrame,omitempty"`
	Shots      int    `json:"shots"`
}

// AnalysisKill is one killed event.
type AnalysisKill struct {
	Frame          uint32  `json:"frame"`
	TimeSeconds    float64 `json:"timeSeconds"`
	Killer         string  `json:"killer,omitempty"`
	KillerSide     string  `json:"killerSide,omitempty"`
	KillerIsPlayer bool    `json:"killerIsPlayer"`
	Victim         string  `json:"victim"`
	VictimSide     string  `json:"victimSide,omitempty"`
	VictimIsPlayer bool    `json:"victimIsPlayer"`
	Weapon         string  `json:"weapon,omitempty"`
	Distance       float64 `json:"distance,omitempty"`
}

// AnalysisCombat summarizes the killed and hit events. Under ACE Medical a
// player who bleeds out may have no killed event: the player index's
// incapacitations and deaths, in recording_statistics, complete the picture.
type AnalysisCombat struct {
	// Attribution is how kills by players and same-side kills were told:
	// event-frame, as the statistics do, or estimate, from spawn
	// definitions.
	Attribution string `json:"attribution"`
	// Kills counts every killed event, vehicles destroyed included.
	Kills        int `json:"kills"`
	VehicleKills int `json:"vehicleKills"`
	// KillsByPlayers, TeamKillsByPlayers and VehicleKillsByPlayers are the
	// statistics' kills, team kills and vehicle kills of all players: units
	// killed, units killed of the killer's side at the kill (civilians
	// included), and vehicles destroyed, by units under player control.
	KillsByPlayers        int `json:"killsByPlayers"`
	TeamKillsByPlayers    int `json:"teamKillsByPlayers"`
	VehicleKillsByPlayers int `json:"vehicleKillsByPlayers"`
	PlayerDeaths          int `json:"playerDeaths"`
	Hits                  int `json:"hits"`
	Shots                 int `json:"shots"`
	// SameSideKills counts units killed by a unit of their side at the
	// kill, by AI or players, civilians included.
	SameSideKills          int             `json:"sameSideKills"`
	SelfOrEnvironmentKills int             `json:"selfOrEnvironmentKills"`
	FirstKillSeconds       *float64        `json:"firstKillSeconds,omitempty"`
	LongestKill            *AnalysisKill   `json:"longestKill,omitempty"`
	TopKillers             []AnalysisCount `json:"topKillers"`
	TopVictims             []AnalysisCount `json:"topVictims"`
	TopWeapons             []AnalysisCount `json:"topWeapons"`
	SameSideKillList       []AnalysisKill  `json:"sameSideKillList"`
	PlayerDeathTimeline    []AnalysisKill  `json:"playerDeathTimeline"`
}

// AnalysisConnections summarizes connected and disconnected events.
type AnalysisConnections struct {
	Connects        int                      `json:"connects"`
	Disconnects     int                      `json:"disconnects"`
	Reconnected     []string                 `json:"reconnected"`
	LeftEarly       []string                 `json:"leftEarly"`
	MassDisconnects []AnalysisMassDisconnect `json:"massDisconnects"`
}

// AnalysisMassDisconnect is a burst of disconnects, as a server crash or
// network failure causes.
type AnalysisMassDisconnect struct {
	Frame       uint32  `json:"frame"`
	TimeSeconds float64 `json:"timeSeconds"`
	Count       int     `json:"count"`
}

// AnalysisFPS summarizes the server FPS samples.
type AnalysisFPS struct {
	Samples     int     `json:"samples"`
	Average     float64 `json:"average"`
	Median      float64 `json:"median"`
	Low5Percent float64 `json:"low5Percent"`
	Min         float64 `json:"min"`
	Max         float64 `json:"max"`
}

// AnalysisZeus counts game master activity.
type AnalysisZeus struct {
	Curators       int             `json:"curators"`
	Modules        int             `json:"modules"`
	Pings          int             `json:"pings"`
	RemoteControls int             `json:"remoteControls"`
	TopModules     []AnalysisCount `json:"topModules"`
}

// AnalysisIntegrity lists signs of a damaged or unusual capture.
type AnalysisIntegrity struct {
	DuplicateEntityIDs       []uint32        `json:"duplicateEntityIds"`
	EventsAfterEnd           int             `json:"eventsAfterEnd"`
	UnknownEntityReferences  int             `json:"unknownEntityReferences"`
	PlayersWithMultipleUnits []AnalysisCount `json:"playersWithMultipleUnits"`
	Issues                   []string        `json:"issues"`
}

// analysisCacheSize is how many recent analyses are kept. Reading a large
// manifest takes seconds, and an assistant asks for the same mission's
// sections one after another.
const analysisCacheSize = 16

// analysisSlots bounds concurrent manifest reads for analyses, which hold a
// whole manifest in memory each.
var analysisSlots = make(chan struct{}, 2)

// manifestCacheSize is how many recent manifests the timeline, event and
// history tools keep. A manifest holds every event of a mission, so fewer
// are kept than analyses.
const manifestCacheSize = 4

// recentCache keeps the most recent values keyed by what identifies a stored
// copy: a reconverted, reindexed or replaced recording changes the key.
type recentCache[T any] struct {
	size    int
	mu      sync.Mutex
	order   []string
	entries map[string]T
}

func newRecentCache[T any](size int) *recentCache[T] {
	return &recentCache[T]{size: size, entries: map[string]T{}}
}

// analysisCache keeps recent analyses.
type analysisCache = recentCache[*RecordingAnalysis]

func newAnalysisCache() *analysisCache {
	return newRecentCache[*RecordingAnalysis](analysisCacheSize)
}

func analysisKey(op Operation) string {
	return fmt.Sprintf("%d|%s|%s|%s|%d|%d|%d|%d", op.ID, op.Filename, op.StorageFormat, op.ConversionStatus,
		op.SchemaVersion, op.ChunkCount, op.StatsRevision, op.PlayerCount)
}

func (c *recentCache[T]) get(key string) (T, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, ok := c.entries[key]
	return v, ok
}

func (c *recentCache[T]) put(key string, value T) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.entries[key]; !ok {
		c.order = append(c.order, key)
	}
	c.entries[key] = value
	for len(c.order) > c.size {
		delete(c.entries, c.order[0])
		c.order = c.order[1:]
	}
}

// analyzeRecording returns the analysis of op, from the cache when the same
// copy was analyzed recently.
func (h *Handler) analyzeRecording(ctx context.Context, op Operation) (*RecordingAnalysis, error) {
	return cachedRead(ctx, h, h.analyses, op, true, h.recordingWorker.AnalyzeRecording)
}

// eventResolution returns op's event resolution, from the cache when the
// same copy was read recently.
func (h *Handler) eventResolution(ctx context.Context, op Operation) (*EventResolution, error) {
	return cachedRead(ctx, h, h.resolutions, op, true, h.recordingWorker.EventResolution)
}

// recordingManifest returns op's manifest, from the cache when the same copy
// was read recently.
func (h *Handler) recordingManifest(ctx context.Context, op Operation) (*storage.Manifest, error) {
	return cachedRead(ctx, h, h.manifests, op, false, h.recordingWorker.RecordingManifest)
}

// recordingGeneration identifies the active artifact bytes of op without
// reading unused fallback copies or redundant sidecar encodings. Repairs can
// preserve both size and timestamps, so the active source files are hashed,
// while alternate candidate paths are tracked by presence via stat.
func recordingGeneration(ctx context.Context, data fs.FS, filename string, nativeManifest, chunks bool) (string, bool) {
	sum := sha256.New()
	manifestCandidates := []string{
		path.Join(filename, "manifest.pb"),
		path.Join(filename, "manifest.pb.zst"),
		path.Join(filename, "manifest.pb.gz"),
		filename + ".json.gz",
		filename + ".json",
	}
	usesJSON := false
	for _, candidate := range manifestCandidates {
		info, err := fs.Stat(data, candidate)
		if errors.Is(err, fs.ErrNotExist) {
			fmt.Fprintf(sum, "p:%q:-;", candidate)
			continue
		}
		if err != nil || !info.Mode().IsRegular() {
			return "", false
		}
		fmt.Fprintf(sum, "p:%q:%d:%d;", candidate, info.Size(), info.ModTime().UnixNano())
		// The worker reads the raw protobuf manifest. When it cannot use a
		// complete native manifest it can read either JSON copy, including
		// plain JSON when gzip is damaged. Track both in that case.
		jsonCandidate := !nativeManifest && (candidate == filename+".json.gz" || candidate == filename+".json")
		usesJSON = usesJSON || jsonCandidate
		if candidate == manifestCandidates[0] || jsonCandidate {
			if !hashAnalysisArtifact(ctx, data, candidate, sum) {
				return "", false
			}
		}
	}
	if chunks && !usesJSON {
		dir := path.Join(filename, "chunks")
		entries, err := fs.ReadDir(data, dir)
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return "", false
		}
		byStem := map[string]map[string]string{}
		for _, entry := range entries {
			name := entry.Name()
			var stem, ext string
			switch {
			case strings.HasSuffix(name, ".pb"):
				stem, ext = strings.TrimSuffix(name, ".pb"), ".pb"
			case strings.HasSuffix(name, ".pb.zst"):
				stem, ext = strings.TrimSuffix(name, ".pb.zst"), ".pb.zst"
			case strings.HasSuffix(name, ".pb.gz"):
				stem, ext = strings.TrimSuffix(name, ".pb.gz"), ".pb.gz"
			default:
				continue
			}
			if byStem[stem] == nil {
				byStem[stem] = map[string]string{}
			}
			byStem[stem][ext] = path.Join(dir, name)
		}
		stems := slices.Sorted(maps.Keys(byStem))
		for _, stem := range stems {
			encodings := byStem[stem]
			// Track presence of all encodings, hash only the active one.
			for _, ext := range []string{".pb", ".pb.zst", ".pb.gz"} {
				if p, ok := encodings[ext]; ok {
					fmt.Fprintf(sum, "c:%q:+;", p)
				}
			}
			for _, ext := range []string{".pb", ".pb.zst", ".pb.gz"} {
				if p, ok := encodings[ext]; ok {
					if !hashAnalysisArtifact(ctx, data, p, sum) {
						return "", false
					}
					break
				}
			}
		}
	}
	return fmt.Sprintf("|%x", sum.Sum(nil)), true
}

func hashAnalysisArtifact(ctx context.Context, data fs.FS, name string, sum hash.Hash) bool {
	info, err := fs.Stat(data, name)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	f, err := data.Open(name)
	if err != nil {
		return false
	}
	defer f.Close()
	fmt.Fprintf(sum, "%q:%d;", name, info.Size())
	n, err := io.Copy(sum, analysisArtifactReader{ctx: ctx, Reader: f})
	return err == nil && n == info.Size()
}

type analysisArtifactReader struct {
	ctx context.Context
	io.Reader
}

func (r analysisArtifactReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}

// cachedRead returns the cached value of op's copy or reads it, holding one
// of the analysis slots while it reads. A recording whose upload is waiting
// to be rolled back is unavailable, cached or not, as a read of it is. A
// value read from the position chunks, as the control and sides are, is
// read again once they change.
func cachedRead[T any](ctx context.Context, h *Handler, cache *recentCache[T], op Operation, chunks bool, read func(context.Context, Operation) (T, error)) (T, error) {
	release, err := takeAnalysisSlot(ctx)
	if err != nil {
		var zero T
		return zero, err
	}
	defer release()
	return cachedReadInSlot(ctx, h, cache, op, chunks, read)
}

// cachedReadInSlot lets a frame lookup share one slot across its manifest
// and position reads, including the content checks on a cache hit. The
// journal check, generation lookup and warm cache return execute under the
// recording's publication reservation; the lock is released before calling
// read because the worker acquires the same reservation.
func cachedReadInSlot[T any](ctx context.Context, h *Handler, cache *recentCache[T], op Operation, chunks bool, read func(context.Context, Operation) (T, error)) (T, error) {
	var zero T
	data := os.DirFS(h.setting.Data)
	checkCurrent := func() (bool, error) {
		var current bool
		paths := publicationPaths(op.Filename)
		err := h.repoOperation.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM operations WHERE id = ?4 AND filename = ?5
			AND NOT `+overlappingUploadSwap+`)`, paths[0], paths[1], paths[2], op.ID, op.Filename).Scan(&current)
		return current, err
	}
	releasePub := h.repoOperation.holdPublication(op.Filename)
	pending, err := h.repoOperation.uploadSwapPending(ctx, op.Filename)
	if err != nil {
		releasePub()
		return zero, err
	}
	if pending {
		releasePub()
		return zero, ErrRecordingUnavailable
	}
	current, err := checkCurrent()
	if err != nil {
		releasePub()
		return zero, err
	}
	if !current {
		releasePub()
		return zero, ErrRecordingUnavailable
	}
	generation, cacheable := recordingGeneration(ctx, data, op.Filename, h.recordingWorker.NativeManifestAvailable(ctx, op), chunks)
	cacheable = cacheable && ctx.Err() == nil
	key := analysisKey(op) + generation
	if cacheable {
		if cached, ok := cache.get(key); ok {
			releasePub()
			return cached, nil
		}
	}
	releasePub()

	value, err := read(ctx, op)
	if err != nil {
		return zero, err
	}
	if cacheable {
		// Re-check under the publication reservation so a concurrent repair or
		// replacement cannot store a value under the wrong generation key.
		releasePub = h.repoOperation.holdPublication(op.Filename)
		stillCurrent, checkErr := checkCurrent()
		if checkErr == nil && stillCurrent {
			if after, ok := recordingGeneration(ctx, data, op.Filename, h.recordingWorker.NativeManifestAvailable(ctx, op), chunks); ok && after == generation {
				cache.put(key, value)
			}
		}
		releasePub()
	}
	return value, nil
}

// takeAnalysisSlot waits for one of the analysis slots.
func takeAnalysisSlot(ctx context.Context) (func(), error) {
	select {
	case analysisSlots <- struct{}{}:
		return func() { <-analysisSlots }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
