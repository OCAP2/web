// server/conversion/worker.go
package conversion

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
)

// OperationRepo defines the repository interface needed by the worker
type OperationRepo interface {
	SelectPending(ctx context.Context, limit int) ([]server.Operation, error)
	SelectByStatus(ctx context.Context, status string) ([]server.Operation, error)
	SelectStatsBackfill(ctx context.Context) ([]server.Operation, error)
	ResetConversionStatus(ctx context.Context, fromStatus, toStatus string) (int64, error)
	UpdateConversionStatus(ctx context.Context, id int64, status string) error
	UpdateStorageFormat(ctx context.Context, id int64, format string) error
	UpdateMissionDuration(ctx context.Context, id int64, duration float64) error
	UpdateSchemaVersion(ctx context.Context, id int64, version uint32) error
	UpdateChunkCount(ctx context.Context, id int64, count int) error
	UpdateOperationStats(ctx context.Context, id int64, playerCount, killCount, playerKillCount int, sideComposition server.SideComposition) error
	ReplaceOperationPlayers(ctx context.Context, id int64, players []server.OperationPlayer) error
	SelectPlayerIndexBackfill(ctx context.Context) ([]server.Operation, error)
}

// Worker handles background conversion of JSON recordings to protobuf format
type Worker struct {
	repo        OperationRepo
	dataDir     string
	engine      storage.Engine
	interval    time.Duration
	batchSize   int
	retryFailed bool
}

// Config holds worker configuration
type Config struct {
	DataDir     string
	Interval    time.Duration
	BatchSize   int
	ChunkSize   uint32
	RetryFailed bool
}

// DefaultConfig returns default worker configuration
func DefaultConfig() Config {
	return Config{
		Interval:  5 * time.Minute,
		BatchSize: 1,
		ChunkSize: storage.DefaultChunkSize,
	}
}

// NewWorker creates a new conversion worker
func NewWorker(repo OperationRepo, cfg Config) *Worker {
	if cfg.Interval == 0 {
		cfg.Interval = 5 * time.Minute
	}
	if cfg.BatchSize == 0 {
		cfg.BatchSize = 1
	}

	return &Worker{
		repo:        repo,
		dataDir:     cfg.DataDir,
		engine:      storage.NewProtobufEngine(cfg.DataDir),
		interval:    cfg.Interval,
		batchSize:   cfg.BatchSize,
		retryFailed: cfg.RetryFailed,
	}
}

// cleanupInterrupted resets interrupted conversions and removes partial output files.
// This should be called once at startup before the background loop.
//
// Streaming sessions interrupted by a shutdown are handled by
// server.FailInterruptedStreams: they have no JSON source to convert.
func (w *Worker) cleanupInterrupted(ctx context.Context) {
	// Always reset 'converting' status (these were interrupted by shutdown)
	ops, err := w.repo.SelectByStatus(ctx, server.ConversionStatusConverting)
	if err != nil {
		slog.Error("failed to select converting operations", "error", err)
	} else {
		for _, op := range ops {
			if m, err := w.engine.GetManifest(ctx, op.Filename); err == nil && m.Version >= 2 {
				continue
			}
			// Remove partial output directory only when outputPath is actually
			// a directory; a non-directory at that path may be a neighboring
			// recording's plain .json file.
			outputPath := filepath.Join(w.dataDir, op.Filename)
			if removed, err := removeOutputDir(outputPath); err != nil {
				slog.Warn("failed to remove partial conversion", "path", outputPath, "error", err)
			} else if removed {
				slog.Info("removed partial conversion", "path", outputPath)
			}
		}
		if count, err := w.repo.ResetConversionStatus(ctx, server.ConversionStatusConverting, server.ConversionStatusPending); err != nil {
			slog.Error("failed to reset converting status", "error", err)
		} else if count > 0 {
			slog.Info("reset interrupted conversions", "count", count)
		}
	}

	// Optionally reset 'failed' status
	if w.retryFailed {
		if count, err := w.repo.ResetConversionStatus(ctx, server.ConversionStatusFailed, server.ConversionStatusPending); err != nil {
			slog.Error("failed to reset failed status", "error", err)
		} else if count > 0 {
			slog.Info("reset failed conversions for retry", "count", count)
		}
	}
}

// removeOutputDir removes path only when it is a directory, returning whether
// a directory existed at path and any error stating or removing it. Missing
// paths and non-directories (such as a neighboring recording's plain .json
// file) are left untouched.
func removeOutputDir(path string) (bool, error) {
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	if !info.IsDir() {
		return false, nil
	}
	return true, os.RemoveAll(path)
}

// Start begins the background conversion loop
func (w *Worker) Start(ctx context.Context) {
	slog.Info("conversion worker started", "interval", w.interval, "batch", w.batchSize)

	// Clean up any interrupted conversions from previous run
	w.cleanupInterrupted(ctx)

	// Backfill stats for existing completed operations
	w.BackfillStats(ctx)

	// Run immediately on start
	w.processOnce(ctx)

	ticker := time.NewTicker(w.interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			slog.Info("conversion worker stopped")
			return
		case <-ticker.C:
			w.processOnce(ctx)
		}
	}
}

// processOnce runs a single conversion batch
func (w *Worker) processOnce(ctx context.Context) {
	ops, err := w.repo.SelectPending(ctx, w.batchSize)
	if err != nil {
		slog.Error("failed to fetch pending operations", "error", err)
		return
	}

	for _, op := range ops {
		select {
		case <-ctx.Done():
			return
		default:
		}

		if err := w.convertOperation(ctx, op); err != nil {
			slog.Error("conversion failed", "operation_id", op.ID, "filename", op.Filename, "error", err)
			if err := w.repo.UpdateConversionStatus(ctx, op.ID, server.ConversionStatusFailed); err != nil {
				slog.Error("failed to update status", "operation_id", op.ID, "error", err)
			}
		}
	}
}

// convertOperation converts a single operation from JSON to protobuf format
func (w *Worker) convertOperation(ctx context.Context, op server.Operation) error {
	if m, err := w.engine.GetManifest(ctx, op.Filename); err == nil && m.Version >= 2 {
		slog.Info("native v2 recording already finalized", "operation_id", op.ID)
		return w.repo.UpdateConversionStatus(ctx, op.ID, server.ConversionStatusCompleted)
	}
	slog.Info("converting", "operation_id", op.ID, "filename", op.Filename)

	// Update status to converting
	if err := w.repo.UpdateConversionStatus(ctx, op.ID, server.ConversionStatusConverting); err != nil {
		return fmt.Errorf("update status to converting: %w", err)
	}

	// Determine paths
	jsonPath := filepath.Join(w.dataDir, op.Filename+".json.gz")
	outputPath := filepath.Join(w.dataDir, op.Filename)

	// Check if JSON file exists
	if _, err := os.Stat(jsonPath); os.IsNotExist(err) {
		return fmt.Errorf("JSON file not found: %s", jsonPath)
	}

	// Run conversion using the storage engine
	if err := w.engine.Convert(ctx, jsonPath, outputPath); err != nil {
		if errors.Is(err, storage.ErrOutputNotDirectory) {
			return w.keepAsJSON(ctx, op, err)
		}
		return fmt.Errorf("conversion failed: %w", err)
	}

	// Read manifest to get duration info and compute stats
	manifest, err := w.engine.GetManifest(ctx, op.Filename)
	if err != nil {
		slog.Warn("failed to read manifest for duration", "error", err)
	} else {
		// Calculate duration: (endFrame + 1) * captureDelayMs / 1000 (to seconds)
		durationSeconds := float64(manifest.EndFrame+1) * float64(manifest.CaptureDelayMs) / 1000.0
		if err := w.repo.UpdateMissionDuration(ctx, op.ID, durationSeconds); err != nil {
			slog.Warn("failed to update mission duration", "error", err)
		}
		if err := w.repo.UpdateChunkCount(ctx, op.ID, int(manifest.ChunkCount)); err != nil {
			slog.Warn("failed to update chunk count", "error", err)
		}

		// Compute and store operation stats
		playerCount, killCount, playerKillCount, sides := computeStats(manifest)
		if err := w.repo.UpdateOperationStats(ctx, op.ID, playerCount, killCount, playerKillCount, sides); err != nil {
			slog.Warn("failed to update operation stats", "error", err)
		}
		// The v1 protobuf manifest has no Steam UIDs, so players are indexed
		// from the JSON source instead.
		if err := w.IndexPlayersFor(ctx, op.ID, op.Filename); err != nil {
			slog.Warn("failed to index operation players", "error", err)
		}
	}

	// Update database format
	if err := w.repo.UpdateStorageFormat(ctx, op.ID, "protobuf"); err != nil {
		return fmt.Errorf("update storage format: %w", err)
	}
	if err := w.repo.UpdateConversionStatus(ctx, op.ID, server.ConversionStatusCompleted); err != nil {
		return fmt.Errorf("update status to completed: %w", err)
	}

	slog.Info("conversion completed", "operation_id", op.ID, "filename", op.Filename)
	return nil
}

// keepAsJSON finishes an operation whose conversion was refused because a
// neighboring recording's regular file holds its protobuf output path.
// Conversion is optional: the recording list only launches completed rows, so
// a JSON copy that reads to the end is listed as completed, as with conversion
// switched off. Only a copy that cannot be read leaves the operation failed.
func (w *Worker) keepAsJSON(ctx context.Context, op server.Operation, refused error) error {
	manifest, err := storage.NewJSONEngine(w.dataDir).StreamManifest(ctx, op.Filename)
	if err != nil {
		return fmt.Errorf("conversion refused (%w) and JSON copy unreadable: %w", refused, err)
	}
	slog.Warn("conversion refused, recording kept as JSON", "operation_id", op.ID, "filename", op.Filename, "reason", refused)
	if err := w.repo.UpdateStorageFormat(ctx, op.ID, "json"); err != nil {
		return fmt.Errorf("update storage format: %w", err)
	}
	if err := w.storeStats(ctx, op.ID, manifest); err != nil {
		slog.Warn("failed to store stats for JSON recording", "operation_id", op.ID, "error", err)
	}
	if err := w.repo.UpdateConversionStatus(ctx, op.ID, server.ConversionStatusCompleted); err != nil {
		return fmt.Errorf("update status to completed: %w", err)
	}
	return nil
}

// ConvertOne converts a single operation by ID (for CLI/manual use)
func (w *Worker) ConvertOne(ctx context.Context, id int64, filename string) error {
	return w.convertOperation(ctx, server.Operation{ID: id, Filename: filename})
}

// computeStats derives player count, kill count, player kill count, and side composition from a manifest.
func computeStats(manifest *storage.Manifest) (playerCount, killCount, playerKillCount int, sides server.SideComposition) {
	sides = make(server.SideComposition)

	// Build entity lookups
	// Deduplicate players by name: respawns/JIPs create new entities for the same player.
	entityIsPlayer := make(map[uint32]bool)
	entitySide := make(map[uint32]string)
	seenPlayerName := make(map[string]bool)
	seenPlayerSide := make(map[string]map[string]bool) // name -> set of sides already counted
	for _, ent := range manifest.Entities {
		if ent.Type == "unit" {
			if ent.IsPlayer {
				entityIsPlayer[ent.ID] = true
				if ent.Name == "" || !seenPlayerName[ent.Name] {
					seenPlayerName[ent.Name] = true
					playerCount++
				}
			}
			if ent.Side != "" && ent.Side != "UNKNOWN" && ent.Side != "GLOBAL" {
				entitySide[ent.ID] = ent.Side
				sc := sides[ent.Side]
				sc.Units++
				if ent.IsPlayer {
					if ent.Name == "" {
						sc.Players++
					} else {
						if seenPlayerSide[ent.Name] == nil {
							seenPlayerSide[ent.Name] = make(map[string]bool)
						}
						if !seenPlayerSide[ent.Name][ent.Side] {
							seenPlayerSide[ent.Name][ent.Side] = true
							sc.Players++
						}
					}
				}
				sides[ent.Side] = sc
			}
		}
	}

	// Zeus operators are not unit entities — they arrive as zeusEntity events
	// and play back on the VIRTUAL side. Count unique curatorIds so the
	// recording-selector dashboard can show that faction.
	seenZeus := make(map[uint32]struct{})
	for _, evt := range manifest.Events {
		if evt.Type == "zeusEntity" {
			var payload struct {
				CuratorID uint32 `json:"curatorId"`
				Name      string `json:"name"`
			}
			if err := json.Unmarshal([]byte(evt.Message), &payload); err != nil {
				continue
			}
			if _, dup := seenZeus[payload.CuratorID]; dup {
				continue
			}
			seenZeus[payload.CuratorID] = struct{}{}
			sc := sides["VIRTUAL"]
			sc.Units++
			sc.Players++
			sides["VIRTUAL"] = sc
			if payload.Name == "" || !seenPlayerName[payload.Name] {
				if payload.Name != "" {
					seenPlayerName[payload.Name] = true
				}
				playerCount++
			}
			continue
		}
		if evt.Type == "killed" {
			killCount++
			if entityIsPlayer[evt.SourceID] {
				playerKillCount++
			}
			// Per-side kill attribution
			if sourceSide, ok := entitySide[evt.SourceID]; ok {
				sc := sides[sourceSide]
				sc.Kills++
				sides[sourceSide] = sc
			}
			// Per-side death tracking
			if targetSide, ok := entitySide[evt.TargetID]; ok {
				sc := sides[targetSide]
				sc.Dead++
				sides[targetSide] = sc
			}
		}
	}
	return
}

// computePlayers derives each player's part in a recording from its manifest.
// A player is their Steam UID when the recording has one and their name
// otherwise (see server.PlayerKey), one player across respawns; side, role and
// group come from their first unit, and every other name they used is kept,
// on a unit, a Zeus slot or a connection. Kills count like the playback stats tab:
// a team kill is also a kill, a vehicle kill is not, and a suicide is a death
// but no kill. Zeus operators take part on the VIRTUAL side.
func computePlayers(manifest *storage.Manifest) []server.OperationPlayer {
	var players []*server.OperationPlayer
	byKey := make(map[string]*server.OperationPlayer)
	player := func(uid, name, side, role, group string) *server.OperationPlayer {
		key := server.PlayerKey(uid, name)
		p := byKey[key]
		if p == nil {
			p = &server.OperationPlayer{UID: uid, Name: strings.TrimSpace(name), Side: side, Role: role, Group: group}
			byKey[key] = p
			players = append(players, p)
		} else {
			p.AddName(name)
		}
		return p
	}

	// Player units, connections and Zeus slots each may carry the Steam UID.
	// A name seen with a single UID anywhere in the recording takes it, so a
	// unit or Zeus slot recorded without one still joins its player. A name
	// two UIDs share stays ambiguous and is kept by name.
	uids := make(map[string]string)
	ambiguous := make(map[string]bool)
	learn := func(name, uid string) {
		key, uid := server.NameKey(name), strings.TrimSpace(uid)
		if key == "" || uid == "" {
			return
		}
		if known, ok := uids[key]; ok && known != uid {
			ambiguous[key] = true
		}
		uids[key] = uid
	}
	uidOf := func(name, uid string) string {
		if uid = strings.TrimSpace(uid); uid != "" {
			return uid
		}
		key := server.NameKey(name)
		if ambiguous[key] {
			return ""
		}
		return uids[key]
	}

	type zeusSlot struct{ name, uid string }
	var zeus []zeusSlot
	for _, ent := range manifest.Entities {
		if ent.Type == "unit" && ent.IsPlayer {
			learn(ent.Name, ent.PlayerUID)
		}
	}
	for _, evt := range manifest.Events {
		switch evt.Type {
		case "connected", "disconnected":
			learn(evt.Message, evt.PlayerUID)
		case "zeusEntity":
			var payload struct {
				Name      string `json:"name"`
				PlayerUID string `json:"playerUid"`
			}
			if json.Unmarshal([]byte(evt.Message), &payload) == nil && server.NameKey(payload.Name) != "" {
				learn(payload.Name, payload.PlayerUID)
				zeus = append(zeus, zeusSlot{payload.Name, payload.PlayerUID})
			}
		}
	}

	owner := make(map[uint32]*server.OperationPlayer) // player unit id -> player
	unitSide := make(map[uint32]string)
	vehicles := make(map[uint32]bool)
	for _, ent := range manifest.Entities {
		if ent.Type != "unit" {
			vehicles[ent.ID] = true
			continue
		}
		unitSide[ent.ID] = ent.Side
		if ent.IsPlayer && server.NameKey(ent.Name) != "" {
			owner[ent.ID] = player(uidOf(ent.Name, ent.PlayerUID), ent.Name, ent.Side, ent.Role, ent.Group)
		}
	}
	for _, slot := range zeus {
		player(uidOf(slot.name, slot.uid), slot.name, "VIRTUAL", "Zeus", "")
	}
	// A connection can carry another name of a player who took part. It adds
	// that name, but takes no part on its own: a connection alone is an
	// observer, or someone who left before taking a slot.
	for _, evt := range manifest.Events {
		if evt.Type == "connected" || evt.Type == "disconnected" {
			if p := byKey[server.PlayerKey(uidOf(evt.Message, evt.PlayerUID), evt.Message)]; p != nil {
				p.AddName(evt.Message)
			}
		}
	}

	for _, evt := range manifest.Events {
		switch evt.Type {
		case "killed":
			if victim := owner[evt.TargetID]; victim != nil {
				victim.Deaths++
			}
			killer := owner[evt.SourceID]
			if killer == nil || evt.SourceID == evt.TargetID {
				continue
			}
			if vehicles[evt.TargetID] {
				killer.VehicleKills++
			} else if victimSide, ok := unitSide[evt.TargetID]; ok {
				killer.Kills++
				if victimSide != "" && victimSide == unitSide[evt.SourceID] {
					killer.TeamKills++
				}
			}
		}
	}

	result := make([]server.OperationPlayer, len(players))
	for i, p := range players {
		result[i] = *p
	}
	return result
}

// readManifest reads an operation's manifest for stats and the player index.
// A native v2 manifest has everything. A v1 recording is streamed from its
// JSON whenever that is still there, converted or not: the converted v1
// protobuf manifest has no Steam UIDs, and streaming keeps a large recording
// out of memory. Without the JSON the v1 protobuf manifest still serves, with
// players identified by name.
func (w *Worker) readManifest(ctx context.Context, filename string) (*storage.Manifest, error) {
	manifest, err := w.engine.GetManifest(ctx, filename)
	if err == nil && manifest.Version >= 2 {
		return manifest, nil
	}
	streamed, jsonErr := storage.NewJSONEngine(w.dataDir).StreamManifest(ctx, filename)
	if jsonErr == nil {
		return streamed, nil
	}
	if err != nil {
		return nil, jsonErr
	}
	return manifest, nil
}

// ComputeStatsFor derives and stores the dashboard stats and the player index
// for one operation without converting it.
//
// Both are read out of the manifest and have nothing to do with the protobuf
// format, so this deliberately works on an unconverted recording too. That is
// what lets a deployment with conversion switched off still show force
// composition, kill counts and player profiles.
func (w *Worker) ComputeStatsFor(ctx context.Context, id int64, filename string) error {
	manifest, err := w.readManifest(ctx, filename)
	if err != nil {
		return fmt.Errorf("read manifest for stats: %w", err)
	}
	return w.storeStats(ctx, id, manifest)
}

// storeStats stores the dashboard stats and the player index derived from
// manifest.
func (w *Worker) storeStats(ctx context.Context, id int64, manifest *storage.Manifest) error {
	playerCount, killCount, playerKillCount, sides := computeStats(manifest)
	if err := w.repo.UpdateOperationStats(ctx, id, playerCount, killCount, playerKillCount, sides); err != nil {
		return fmt.Errorf("store stats: %w", err)
	}
	if err := w.repo.ReplaceOperationPlayers(ctx, id, computePlayers(manifest)); err != nil {
		return fmt.Errorf("index players: %w", err)
	}
	return nil
}

// IndexPlayersFor indexes the players of one operation for player search and
// profiles.
func (w *Worker) IndexPlayersFor(ctx context.Context, id int64, filename string) error {
	manifest, err := w.readManifest(ctx, filename)
	if err != nil {
		return fmt.Errorf("read manifest for players: %w", err)
	}
	if err := w.repo.ReplaceOperationPlayers(ctx, id, computePlayers(manifest)); err != nil {
		return fmt.Errorf("index players: %w", err)
	}
	return nil
}

// backfillPlayerIndex indexes the players of completed operations stored
// before the player index existed or by an older revision of it.
func (w *Worker) backfillPlayerIndex(ctx context.Context) {
	ops, err := w.repo.SelectPlayerIndexBackfill(ctx)
	if err != nil {
		slog.Error("failed to select operations for player index backfill", "error", err)
		return
	}
	indexed := 0
	for _, op := range ops {
		if ctx.Err() != nil {
			return
		}
		if err := w.IndexPlayersFor(ctx, op.ID, op.Filename); err != nil {
			slog.Debug("skipping player index backfill", "operation_id", op.ID, "error", err)
			continue
		}
		indexed++
	}
	if indexed > 0 {
		slog.Info("player index backfill completed", "indexed", indexed, "total", len(ops))
	}
}

// BackfillStats populates stats and the player index for completed operations
// that don't have them yet. Exported because it has to run whether or not
// conversion is enabled -- with conversion off it is the only thing that ever
// fills in stats for recordings uploaded before the fix that added the
// upload-time path. Stats go first: computing them indexes players too.
func (w *Worker) BackfillStats(ctx context.Context) {
	w.backfillStats(ctx)
	w.backfillPlayerIndex(ctx)
}

func (w *Worker) backfillStats(ctx context.Context) {
	ops, err := w.repo.SelectStatsBackfill(ctx)
	if err != nil {
		slog.Error("failed to select operations for stats backfill", "error", err)
		return
	}
	if len(ops) == 0 {
		return
	}

	slog.Info("backfilling operation stats", "count", len(ops))
	filled := 0
	for _, op := range ops {
		select {
		case <-ctx.Done():
			return
		default:
		}

		if err := w.ComputeStatsFor(ctx, op.ID, op.Filename); err != nil {
			slog.Debug("skipping stats backfill", "operation_id", op.ID, "error", err)
			continue
		}
		filled++
	}
	if filled > 0 {
		slog.Info("stats backfill completed", "filled", filled, "total", len(ops))
	}
}

// TriggerConversion starts an async conversion for the given operation.
// This is called immediately after upload for event-driven conversion.
// It spawns a goroutine and returns immediately (non-blocking).
func (w *Worker) TriggerConversion(id int64, filename string) {
	go func() {
		ctx := context.Background()
		if err := w.convertOperation(ctx, server.Operation{ID: id, Filename: filename}); err != nil {
			slog.Error("async conversion failed", "operation_id", id, "filename", filename, "error", err)
			if err := w.repo.UpdateConversionStatus(ctx, id, server.ConversionStatusFailed); err != nil {
				slog.Error("failed to update status", "operation_id", id, "error", err)
			}
		}
	}()
}
