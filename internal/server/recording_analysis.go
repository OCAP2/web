package server

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"os"
	"path"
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
	// RecordingTimeline reads a recording's manifest and, from the same copy,
	// what its position samples tell about the players' units.
	RecordingTimeline(ctx context.Context, op Operation) (*RecordingTimeline, error)
	// FrameStates reads every entity's state at the frame pick chooses, given
	// the manifest of the copy the states are then read from.
	FrameStates(ctx context.Context, op Operation, pick func(*storage.Manifest) uint32) (*RecordingFrame, error)
}

// RecordingTimeline is a recording's manifest with what the position samples
// of the same copy add to it. Resolution is nil when they could not be read.
type RecordingTimeline struct {
	Manifest   *storage.Manifest
	Resolution *EventResolution
}

// RecordingFrame is the state of every entity at one frame, with the manifest
// of the copy it was read from: another copy can number its frames otherwise.
type RecordingFrame struct {
	Manifest *storage.Manifest
	Frame    uint32
	States   []storage.FrameState
}

// EventResolution is what a recording's position samples tell beyond the
// units' definitions. The statistics credit kills and team kills by a player
// unit's control and a unit's side at the frame of each event, which an AI
// takeover or a reconnect on another side changes from what the unit spawned
// with. Sightings are when each player was seen in their units.
type EventResolution struct {
	Control   storage.PlayerControl
	Sides     storage.EventSides
	Sightings storage.PlayerSightings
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

// Presence values: how it was told when a player was in a recording.
const (
	// PresenceObserved is from the positions recorded while the player had
	// the unit.
	PresenceObserved = "observed"
	// PresenceRecorded is from the bounds in the unit's definition, when its
	// positions tell nothing.
	PresenceRecorded = "recorded"
	// PresenceUnknown has no first and last frame.
	PresenceUnknown = "unknown"
)

// PlayerPresence is when a player was in a recording, and how that was told.
type PlayerPresence struct {
	storage.FrameSpan
	Source string
}

// Frames returns the first and the last frame, nil when they are unknown.
func (p PlayerPresence) Frames() (first, last *uint32) {
	if p.Source == PresenceUnknown {
		return nil, nil
	}
	return &p.First, &p.Last
}

// Presence is when the player was seen in unit. The positions decide: AI can
// have had the unit before or after the player, and older recordings store a
// later start or an earlier end for a unit that reconnected. Those bounds
// stand in for a unit without positions, unless they contradict each other.
func (r *EventResolution) Presence(unit storage.EntityDef) PlayerPresence {
	if span, seen := r.Sightings[unit.ID]; seen {
		return PlayerPresence{FrameSpan: span, Source: PresenceObserved}
	}
	if len(r.Control[unit.ID]) > 0 || unit.StartFrame > unit.EndFrame {
		return PlayerPresence{Source: PresenceUnknown}
	}
	return PlayerPresence{FrameSpan: storage.FrameSpan{First: unit.StartFrame, Last: unit.EndFrame}, Source: PresenceRecorded}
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
	ServerVersion       string              `json:"serverVersion,omitempty"`
	ServerCommit        string              `json:"serverCommit,omitempty"`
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
// respawned has several units, so DistinctPlayers can be below PlayerUnits. It
// counts the players of the statistics who had a unit: one without a name is
// nobody's, and a game master without one is in AnalysisZeus.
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

// AnalysisPlayer is one player unit. StartFrame and EndFrame are when the
// player was seen in it, null when unknown, and Presence how that was told.
type AnalysisPlayer struct {
	EntityID   uint32  `json:"entityId"`
	Name       string  `json:"name"`
	UID        string  `json:"uid,omitempty"`
	Side       string  `json:"side"`
	Group      string  `json:"group,omitempty"`
	Role       string  `json:"role,omitempty"`
	StartFrame *uint32 `json:"startFrame"`
	EndFrame   *uint32 `json:"endFrame"`
	Presence   string  `json:"presence"`
	Shots      int     `json:"shots"`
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

// manifestCacheSize is how many recent manifests the event tool keeps, and
// the timeline tool with the samples it adds to them. A manifest holds every
// event of a mission, so fewer are kept than analyses.
const manifestCacheSize = 4

// readAttempts is how often a read is started on a recording whose files keep
// changing while it runs.
const readAttempts = 3

// recentCache keeps the most recent values keyed by what identifies a stored
// copy: a reconverted, reindexed or replaced recording changes the key. A nil
// cache keeps nothing.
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
	if c == nil {
		var zero T
		return zero, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	v, ok := c.entries[key]
	return v, ok
}

func (c *recentCache[T]) put(key string, value T) {
	if c == nil {
		return
	}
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
	return cachedRead(ctx, h, h.analyses, op, chunksHashed, h.recordingWorker.AnalyzeRecording)
}

// recordingTimeline returns op's manifest and event resolution, from the
// cache when the same copy was read recently.
func (h *Handler) recordingTimeline(ctx context.Context, op Operation) (*RecordingTimeline, error) {
	return cachedRead(ctx, h, h.timelines, op, chunksHashed, h.recordingWorker.RecordingTimeline)
}

// recordingManifest returns op's manifest, from the cache when the same copy
// was read recently.
func (h *Handler) recordingManifest(ctx context.Context, op Operation) (*storage.Manifest, error) {
	return cachedRead(ctx, h, h.manifests, op, chunksUnread, h.recordingWorker.RecordingManifest)
}

// recordingFrame returns the state of every entity at the frame pick chooses.
func (h *Handler) recordingFrame(ctx context.Context, op Operation, pick func(*storage.Manifest) uint32) (*RecordingFrame, error) {
	return cachedRead(ctx, h, nil, op, chunksListed, func(ctx context.Context, op Operation) (*RecordingFrame, error) {
		return h.recordingWorker.FrameStates(ctx, op, pick)
	})
}

// chunkCheck is what a recording's generation tells about its position chunks.
type chunkCheck int

const (
	// chunksUnread leaves them out of a value that does not depend on them.
	chunksUnread chunkCheck = iota
	// chunksListed has their sizes and times: enough to notice a change
	// during one read, without reading every chunk for a single frame.
	chunksListed
	// chunksHashed has their contents too. A value that is kept needs them, as
	// a repair can preserve both size and time.
	chunksHashed
)

// generation identifies the bytes a recording is read from.
type generation struct {
	hash string
	// whole is false when a file could not be read. Its repair still changes
	// the generation, but what the worker got from it is not known, so no value
	// is kept.
	whole bool
}

// recordingGeneration identifies the files the worker reads a recording from:
// the native manifest, else the JSON copies, else the converted manifest, and
// beside either manifest the position chunks. Both JSON copies count, as the
// plain one is read when the other is damaged. What the worker passes over,
// another copy or the sidecar of a file that is there, does not: writing it
// changes no answer. It fails only when ctx ends.
func recordingGeneration(ctx context.Context, data fs.FS, filename string, nativeManifest bool, chunks chunkCheck) (generation, error) {
	sum := sha256.New()
	fmt.Fprintf(sum, "native:%t;", nativeManifest)
	var files []string
	if !nativeManifest {
		for _, name := range []string{filename + ".json.gz", filename + ".json"} {
			// A directory there is the native copy of a recording by that name.
			if info, err := fs.Stat(data, name); err == nil && info.Mode().IsRegular() {
				files = append(files, name)
			}
		}
	}
	whole := true
	if len(files) == 0 {
		files = append(files, path.Join(filename, "manifest.pb"))
		if chunks != chunksUnread {
			names, err := chunkFiles(data, path.Join(filename, "chunks"))
			whole = err == nil
			for _, name := range names {
				info, err := fs.Stat(data, name)
				if err != nil {
					whole = false
					continue
				}
				fmt.Fprintf(sum, "%q:%d:%d;", name, info.Size(), info.ModTime().UnixNano())
				if chunks == chunksHashed {
					files = append(files, name)
				}
			}
		}
	}
	for _, name := range files {
		read, err := hashArtifact(ctx, data, name, sum)
		if err != nil {
			return generation{}, err
		}
		whole = whole && read
	}
	return generation{hash: fmt.Sprintf("|%x", sum.Sum(nil)), whole: whole}, nil
}

// chunkFiles lists the files a recording's position chunks are read from: the
// raw chunk, or in its absence the best sidecar of it.
func chunkFiles(data fs.FS, dir string) ([]string, error) {
	entries, err := fs.ReadDir(data, dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	present := make(map[string]bool, len(entries))
	for _, entry := range entries {
		present[entry.Name()] = true
	}
	var names []string
	for _, entry := range entries {
		chunk := strings.TrimSuffix(strings.TrimSuffix(entry.Name(), ".gz"), ".zst")
		if !strings.HasSuffix(chunk, ".pb") {
			continue
		}
		used := chunk
		for _, encoding := range storage.PrecompressEncodings {
			if !present[used] {
				used = chunk + storage.PrecompressSuffix[encoding]
			}
		}
		if entry.Name() == used {
			names = append(names, path.Join(dir, used))
		}
	}
	return names, nil
}

// hashArtifact adds the named file to sum and reports whether it was read
// whole. Its only error is that ctx ended.
func hashArtifact(ctx context.Context, data fs.FS, name string, sum hash.Hash) (bool, error) {
	var size int64
	f, err := data.Open(name)
	if err == nil {
		size, err = io.Copy(sum, analysisArtifactReader{ctx: ctx, Reader: f})
		_ = f.Close()
	}
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	fmt.Fprintf(sum, "%q:%d:%t;", name, size, err == nil)
	return err == nil || errors.Is(err, fs.ErrNotExist), nil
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

// currentGeneration identifies the files op is read from now. A recording
// replaced since op was read, or one whose upload is waiting to be rolled
// back, is unavailable.
func (h *Handler) currentGeneration(ctx context.Context, op Operation, chunks chunkCheck) (generation, error) {
	var current generation
	checked := false
	err := h.repoOperation.WithCurrentRecording(ctx, op.ID, op.Filename, func() (err error) {
		checked = true
		native := h.recordingWorker.NativeManifestAvailable(ctx, op)
		current, err = recordingGeneration(ctx, os.DirFS(h.setting.Data), op.Filename, native, chunks)
		return err
	})
	if err == nil && !checked {
		err = ErrRecordingUnavailable
	}
	return current, err
}

// cachedRead returns the cached value of op's copy or reads it, holding one
// of the analysis slots. A value comes from one generation of op's files.
// When a copy is restored, repaired or replaced while read runs, what it read
// first and last can belong to copies that number frames and entities
// otherwise, so it starts over. A recording whose upload is waiting to be
// rolled back is unavailable, cached or not, as a read of it is. chunks tells
// how the value depends on the position chunks.
func cachedRead[T any](ctx context.Context, h *Handler, cache *recentCache[T], op Operation, chunks chunkCheck, read func(context.Context, Operation) (T, error)) (T, error) {
	var zero T
	release, err := takeAnalysisSlot(ctx)
	if err != nil {
		return zero, err
	}
	defer release()
	before, err := h.currentGeneration(ctx, op, chunks)
	if err != nil {
		return zero, err
	}
	for range readAttempts {
		key := analysisKey(op) + before.hash
		if cached, ok := cache.get(key); ok {
			return cached, nil
		}
		value, readErr := read(ctx, op)
		after, err := h.currentGeneration(ctx, op, chunks)
		if err != nil {
			return zero, err
		}
		if after == before {
			if readErr == nil && before.whole {
				cache.put(key, value)
			}
			return value, readErr
		}
		before = after
	}
	return zero, ErrRecordingUnavailable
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
