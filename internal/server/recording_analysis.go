package server

import (
	"context"
	"errors"
	"fmt"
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
	// ConvertPending converts one recording that is waiting for conversion,
	// and reports false when it no longer was.
	ConvertPending(ctx context.Context, id int64, filename string) (bool, error)
	// ComputeStatsFor rebuilds a recording's dashboard stats and player index.
	ComputeStatsFor(ctx context.Context, op Operation) error
	// RecordingManifest reads a recording's entities and events.
	RecordingManifest(ctx context.Context, op Operation) (*storage.Manifest, error)
	// FrameStates reads every entity's state at one frame.
	FrameStates(ctx context.Context, op Operation, frame uint32) ([]storage.FrameState, error)
}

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
	Kills                  int             `json:"kills"`
	KillsByPlayers         int             `json:"killsByPlayers"`
	PlayerDeaths           int             `json:"playerDeaths"`
	Hits                   int             `json:"hits"`
	Shots                  int             `json:"shots"`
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
	return cachedRead(ctx, h.analyses, op, h.recordingWorker.AnalyzeRecording)
}

// recordingManifest returns op's manifest, from the cache when the same copy
// was read recently.
func (h *Handler) recordingManifest(ctx context.Context, op Operation) (*storage.Manifest, error) {
	return cachedRead(ctx, h.manifests, op, h.recordingWorker.RecordingManifest)
}

// cachedRead returns the cached value of op's copy or reads it, holding one
// of the analysis slots while it reads.
func cachedRead[T any](ctx context.Context, cache *recentCache[T], op Operation, read func(context.Context, Operation) (T, error)) (T, error) {
	key := analysisKey(op)
	if cached, ok := cache.get(key); ok {
		return cached, nil
	}
	var zero T
	release, err := takeAnalysisSlot(ctx)
	if err != nil {
		return zero, err
	}
	defer release()
	value, err := read(ctx, op)
	if err != nil {
		return zero, err
	}
	cache.put(key, value)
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
