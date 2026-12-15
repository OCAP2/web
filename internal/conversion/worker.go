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
	"sort"
	"strconv"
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
	ReplaceOperationPlayers(ctx context.Context, id int64, missionAuthor string, options server.PlayerIndexOptions, statistics server.IndexedMissionStatistics, players []server.OperationPlayer) error
	MarkPlayerIndexIncomplete(ctx context.Context, id int64) error
	SelectPlayerIndexBackfill(ctx context.Context) ([]server.Operation, error)
	SelectReadyPlayerIndexesForRepair(ctx context.Context) ([]server.Operation, error)
	PlayerIndexArtifacts(ctx context.Context, id int64) (server.PlayerIndexBaseline, error)
}

type recordingPublication interface {
	WithCurrentRecording(ctx context.Context, id int64, filename string, work func() error) error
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
	if cfg.Interval <= 0 {
		cfg.Interval = DefaultConfig().Interval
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
	w.RecoverInterrupted(ctx)

	// Optionally reset 'failed' status
	if w.retryFailed {
		if count, err := w.repo.ResetConversionStatus(ctx, server.ConversionStatusFailed, server.ConversionStatusPending); err != nil {
			slog.Error("failed to reset failed status", "error", err)
		} else if count > 0 {
			slog.Info("reset failed conversions for retry", "count", count)
		}
	}
}

// RecoverInterrupted returns the conversions a shutdown interrupted to
// pending, removing their partial output, so they can be converted again.
// The conversion loop runs it as it starts; a server without the loop, which
// still converts on request, runs it before it serves.
func (w *Worker) RecoverInterrupted(ctx context.Context) {
	ops, err := w.repo.SelectByStatus(ctx, server.ConversionStatusConverting)
	if err != nil {
		slog.Error("failed to select converting operations", "error", err)
	} else {
		for _, op := range ops {
			if err := w.withCurrentRecording(ctx, op, func() error {
				if m, err := w.engine.GetManifest(ctx, op.Filename); err == nil && m.Version >= 2 {
					return nil
				}
				outputPath := filepath.Join(w.dataDir, op.Filename)
				removed, err := removeOutputDir(outputPath)
				if removed && err == nil {
					slog.Info("removed partial conversion", "path", outputPath)
				}
				return err
			}); err != nil {
				slog.Warn("failed to remove partial conversion", "filename", op.Filename, "error", err)
			}
		}
		if count, err := w.repo.ResetConversionStatus(ctx, server.ConversionStatusConverting, server.ConversionStatusPending); err != nil {
			slog.Error("failed to reset converting status", "error", err)
		} else if count > 0 {
			slog.Info("reset interrupted conversions", "count", count)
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

	w.runPeriodic(ctx, func(ctx context.Context) {
		w.processOnce(ctx)
		w.BackfillStats(ctx)
	})
	slog.Info("conversion worker stopped")
}

// StartStatsBackfill updates statistics even when conversion is disabled.
func (w *Worker) StartStatsBackfill(ctx context.Context) {
	w.BackfillStats(ctx)
	w.runPeriodic(ctx, w.BackfillStats)
}

func (w *Worker) runPeriodic(ctx context.Context, run func(context.Context)) {
	ticker := time.NewTicker(w.interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			run(ctx)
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

		if _, err := w.convertPending(ctx, op); err != nil {
			slog.Error("conversion failed", "operation_id", op.ID, "filename", op.Filename, "error", err)
			if err := w.repo.UpdateConversionStatus(ctx, op.ID, server.ConversionStatusFailed); err != nil {
				slog.Error("failed to update status", "operation_id", op.ID, "error", err)
			}
		}
	}
}

// conversionClaimer takes a pending recording for one converter.
type conversionClaimer interface {
	ClaimConversion(ctx context.Context, id int64) (bool, error)
}

// convertPending converts op if it is still waiting for conversion, and
// reports whether it did: the background loop, an upload and the agent API
// can all reach the same row. The claim and the conversion share the
// publication reservation.
func (w *Worker) convertPending(ctx context.Context, op server.Operation) (converted bool, err error) {
	err = w.withCurrentRecording(ctx, op, func() error {
		if repo, ok := w.repo.(conversionClaimer); ok {
			claimed, err := repo.ClaimConversion(ctx, op.ID)
			if err != nil {
				return fmt.Errorf("claim conversion: %w", err)
			}
			if !claimed {
				return nil
			}
		}
		converted = true
		return w.convertCurrentOperation(ctx, op)
	})
	return converted, err
}

// ConvertPending converts one recording for the agent API, unless it stopped
// waiting for conversion since the call was accepted.
func (w *Worker) ConvertPending(ctx context.Context, id int64, filename string) (bool, error) {
	return w.convertPending(ctx, server.Operation{ID: id, Filename: filename})
}

// convertOperation converts a single operation from JSON to protobuf format
func (w *Worker) convertOperation(ctx context.Context, op server.Operation) error {
	return w.withCurrentRecording(ctx, op, func() error { return w.convertCurrentOperation(ctx, op) })
}

func (w *Worker) withCurrentRecording(ctx context.Context, op server.Operation, work func() error) error {
	if repo, ok := w.repo.(recordingPublication); ok {
		return repo.WithCurrentRecording(ctx, op.ID, op.Filename, work)
	}
	return work()
}

func (w *Worker) convertCurrentOperation(ctx context.Context, op server.Operation) error {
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
		durationSeconds := recordingDuration(manifest)
		if err := w.repo.UpdateMissionDuration(ctx, op.ID, durationSeconds); err != nil {
			slog.Warn("failed to update mission duration", "error", err)
		} else {
			op.MissionDuration = durationSeconds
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
		if err := w.indexCurrentPlayers(ctx, op); err != nil {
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
	manifest, jsonPath, err := storage.NewJSONEngine(w.dataDir).StreamManifestWithPath(ctx, op.Filename)
	if err != nil {
		return fmt.Errorf("conversion refused (%w) and JSON copy unreadable: %w", refused, err)
	}
	slog.Warn("conversion refused, recording kept as JSON", "operation_id", op.ID, "filename", op.Filename, "reason", refused)
	if err := w.repo.UpdateStorageFormat(ctx, op.ID, "json"); err != nil {
		return fmt.Errorf("update storage format: %w", err)
	}
	op.StorageFormat = "json"
	if err := w.storeStats(ctx, op, w.jsonSource(op, manifest, jsonPath)); err != nil {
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
	players, _ := computePlayersWithOwners(manifest)
	return players
}

type playerRoster struct {
	players  []*server.OperationPlayer
	owners   map[uint32]*server.OperationPlayer
	unitSide map[uint32]string
	vehicles map[uint32]bool
}

func computePlayersWithOwners(manifest *storage.Manifest) ([]server.OperationPlayer, map[uint32]*server.OperationPlayer) {
	roster := buildPlayerRoster(manifest)
	return applyPlayerStats(manifest, roster, storage.PlayerTelemetry{}), roster.owners
}

func buildPlayerRoster(manifest *storage.Manifest) playerRoster {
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
			assigned := player(uidOf(ent.Name, ent.PlayerUID), ent.Name, ent.Side, ent.Role, ent.Group)
			owner[ent.ID] = assigned
			if isCommanderRole(ent.Role) {
				if assigned.Participation == nil {
					assigned.Participation = &server.PlayerParticipation{}
				}
				assigned.Participation.Commander = true
			}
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

	return playerRoster{players: players, owners: owner, unitSide: unitSide, vehicles: vehicles}
}

// applyPlayerStats credits each player with what their units did under player
// control. A death counts against the unit's owner, since a dead unit is no
// longer reported as player-controlled.
func applyPlayerStats(manifest *storage.Manifest, roster playerRoster, telemetry storage.PlayerTelemetry) []server.OperationPlayer {
	for _, evt := range manifest.Events {
		switch evt.Type {
		case "killed":
			if victim := roster.owners[evt.TargetID]; victim != nil {
				victim.Deaths++
			}
			killer := creditedPlayer(roster.owners, telemetry.Control, evt.SourceID, evt.ActorFrame())
			if killer == nil || evt.SourceID == evt.TargetID {
				continue
			}
			if roster.vehicles[evt.TargetID] {
				killer.VehicleKills++
			} else if _, ok := roster.unitSide[evt.TargetID]; ok {
				killer.Kills++
				if sameKnownSideAtFrame(roster.unitSide, telemetry.EventSides, evt.SourceID, evt.TargetID, evt.FrameNum) {
					killer.TeamKills++
				}
			}
		}
	}

	addPlayerMedical(manifest.Events, roster.owners)
	addPlayerCombat(manifest, roster.owners, roster.unitSide, telemetry)
	addPlayerParticipation(manifest, roster.owners)
	result := make([]server.OperationPlayer, len(roster.players))
	for i, p := range roster.players {
		result[i] = *p
	}
	return result
}

func isCommanderRole(role string) bool {
	role, _, _ = strings.Cut(role, "@")
	switch strings.ToLower(strings.TrimSpace(role)) {
	case "pl", "sl", "platoon leader", "squad leader", "velitel čety", "velitel družstva", "mission commander":
		return true
	default:
		return false
	}
}

func addPlayerParticipation(manifest *storage.Manifest, owners map[uint32]*server.OperationPlayer) {
	if manifest == nil || manifest.CaptureDelayMs == 0 {
		return
	}
	type interval struct{ start, end uint32 }
	byPlayer := make(map[*server.OperationPlayer][]interval)
	for _, entity := range manifest.Entities {
		player := owners[entity.ID]
		if player == nil || entity.Type != "unit" || entity.EndFrame < entity.StartFrame {
			continue
		}
		end := entity.EndFrame
		if end > manifest.EndFrame {
			end = manifest.EndFrame
		}
		if end >= entity.StartFrame {
			byPlayer[player] = append(byPlayer[player], interval{start: entity.StartFrame, end: end})
		}
	}
	for player, intervals := range byPlayer {
		sort.Slice(intervals, func(i, j int) bool {
			if intervals[i].start == intervals[j].start {
				return intervals[i].end < intervals[j].end
			}
			return intervals[i].start < intervals[j].start
		})
		var frames uint64
		current := intervals[0]
		for _, next := range intervals[1:] {
			if next.start <= current.end {
				if next.end > current.end {
					current.end = next.end
				}
				continue
			}
			frames += uint64(current.end) - uint64(current.start) + 1
			current = next
		}
		frames += uint64(current.end) - uint64(current.start) + 1
		if player.Participation == nil {
			player.Participation = &server.PlayerParticipation{}
		}
		seconds := float64(frames) * float64(manifest.CaptureDelayMs) / 1000
		player.Participation.PlayTimeSeconds = &seconds
	}
}

// recordingCopy is a manifest read for stats and the player index, and the copy
// of the recording it was read from.
type recordingCopy struct {
	manifest *storage.Manifest
	// jsonPath is the JSON file the manifest was streamed from, which its
	// telemetry is read from too. It is empty for a protobuf manifest.
	jsonPath string
	source   server.PlayerIndexSource
	// fallback means that a better copy of the recording exists but could not
	// be read: the native manifest of a v2 recording, or a .json.gz beside the
	// plain .json that was read instead.
	fallback bool
}

// readManifest reads an operation's manifest for stats and the player index.
// Native v2 carries the author and player identities. For v1, stream the JSON
// whenever it exists: its Protobuf copy lacks Steam UIDs and author credits.
// If a JSON copy exists on disk but cannot be read, return that error instead
// of overwriting the index with degraded v1 Protobuf attribution so a later
// sweep retries once the source is restored. Without JSON the v1 Protobuf
// manifest still identifies players by name, and the error reading it, as
// for an empty or partial manifest, leaves the stored index for a later sweep.
func (w *Worker) readManifest(ctx context.Context, op server.Operation) (recordingCopy, error) {
	manifest, err := w.engine.GetManifest(ctx, op.Filename)
	if err == nil && manifest.Version >= 2 {
		if w.completeManifest(op, manifest) {
			return recordingCopy{manifest: manifest, source: server.PlayerIndexSourceNative}, nil
		}
		err = errors.New("native manifest is incomplete or does not match saved operation")
	}
	jsonEngine := storage.NewJSONEngine(w.dataDir)
	streamed, path, jsonErr := jsonEngine.StreamManifestWithPath(ctx, op.Filename)
	if jsonErr == nil {
		return w.jsonSource(op, streamed, path), nil
	}
	if jsonEngine.HasJSONSource(op.Filename) || errors.Is(err, fs.ErrNotExist) {
		return recordingCopy{}, jsonErr
	}
	if err != nil {
		// Without JSON, a manifest that cannot be read, such as an empty one,
		// is why the recording cannot be read.
		return recordingCopy{}, err
	}
	if !w.completeManifest(op, manifest) {
		return recordingCopy{}, errors.New("protobuf manifest is incomplete or does not match saved operation")
	}
	return recordingCopy{manifest: manifest, source: server.PlayerIndexSourceConvertedProtobuf}, nil
}

// completeManifest reports whether a decoded Protobuf manifest of either
// schema is a whole copy of the saved operation's recording. A manifest
// truncated at a field boundary still decodes.
func (w *Worker) completeManifest(op server.Operation, manifest *storage.Manifest) bool {
	return validManifest(op, manifest) && !w.undeclaredSnapshots(op.Filename, manifest)
}

// undeclaredSnapshots reports whether a Protobuf recording has snapshot
// sidecars on disk that its manifest does not declare. Writers store the
// sidecars before the manifest, and snapshot_unit_ids is a late packed
// manifest field. A manifest truncated before that field still
// decodes and passes the header checks but would erase every player's medical
// figures, so it is treated as a partial copy for a later sweep to retry.
func (w *Worker) undeclaredSnapshots(filename string, manifest *storage.Manifest) bool {
	if len(manifest.SnapshotUnitIDs) > 0 {
		return false
	}
	entries, err := os.ReadDir(filepath.Join(w.dataDir, filename, storage.SnapshotsDirName))
	if err != nil {
		return false
	}
	for _, entry := range entries {
		unitID, isSidecar := strings.CutSuffix(entry.Name(), ".pb")
		if _, err := strconv.ParseUint(unitID, 10, 32); isSidecar && err == nil && entry.Type().IsRegular() {
			return true
		}
	}
	return false
}

// validManifest checks that the header has its identifying metadata, then
// checks immutable world, chunk layout, and nonzero totals saved when the
// recording was finalized or converted. Mission names can be edited by an admin.
// Only a native producer saves the recording's world: an upload stores its
// form's map, which is "unknown" when left blank, so a converted manifest's
// world is not compared.
func validManifest(op server.Operation, manifest *storage.Manifest) bool {
	if manifest.Version >= 2 && op.WorldName != "" && !strings.EqualFold(manifest.WorldName, op.WorldName) {
		return false
	}
	if op.ChunkCount > 0 && int(manifest.ChunkCount) != op.ChunkCount {
		return false
	}
	// Older streams could commit completion before replacing the live count.
	// Only the derived-stats write makes that count a reliable lower bound.
	playerBound := op.PlayerCount
	if manifest.Version >= 2 && op.StatsRevision == 0 {
		playerBound = 0
	}
	if playerBound > 0 || op.KillCount > 0 || op.PlayerKillCount > 0 {
		players, kills, playerKills, _ := computeStats(manifest)
		if players < playerBound ||
			(op.KillCount > 0 && kills < op.KillCount) ||
			(op.PlayerKillCount > 0 && playerKills < op.PlayerKillCount) {
			return false
		}
	}
	if manifest.ChunkSize == 0 && manifest.CaptureDelayMs == 0 && manifest.ChunkCount == 0 &&
		len(manifest.Entities) == 0 && len(manifest.Events) == 0 {
		return false
	}
	return true
}

// jsonSource describes a manifest streamed from the JSON file at path.
func (w *Worker) jsonSource(op server.Operation, manifest *storage.Manifest, path string) recordingCopy {
	if strings.HasSuffix(path, ".json.gz") {
		return recordingCopy{manifest: manifest, jsonPath: path, source: server.PlayerIndexSourceGzipJSON, fallback: isNative(op)}
	}
	// The .json.gz is read first, so one that is there could not be read.
	return recordingCopy{manifest: manifest, jsonPath: path, source: server.PlayerIndexSourcePlainJSON, fallback: w.hasGzipJSON(op.Filename) || isNative(op)}
}

func (w *Worker) hasGzipJSON(filename string) bool {
	info, err := os.Stat(filepath.Join(w.dataDir, filename+".json.gz"))
	return err == nil && info.Mode().IsRegular()
}

// isNative reports whether op is stored as a native v2 recording, of which
// any JSON is a copy.
func isNative(op server.Operation) bool {
	return op.StorageFormat == "protobuf" && op.SchemaVersion >= uint32(storage.SchemaVersionV2)
}

// errStatsFromFallback reports that operation stats were not stored from a
// fallback copy of the recording; a later sweep stores them from the better one.
var errStatsFromFallback = errors.New("operation stats not stored from a fallback copy of the recording")

// ComputeStatsFor derives and stores the dashboard stats and the player index
// for one operation without converting it.
//
// This also works on unconverted recordings so deployments with conversion
// switched off still get dashboard statistics and player profiles.
//
// A row replaced since it was read, or one whose upload is being rolled
// back, is not reindexed and returns server.ErrRecordingUnavailable: nothing
// was rebuilt, which a nil would claim.
func (w *Worker) ComputeStatsFor(ctx context.Context, op server.Operation) error {
	return w.readCurrentRecording(ctx, op, func() error { return w.computeCurrentStats(ctx, op) })
}

func (w *Worker) computeCurrentStats(ctx context.Context, op server.Operation) error {
	src, err := w.readManifest(ctx, op)
	if err != nil {
		return errors.Join(fmt.Errorf("read manifest for stats: %w", err), w.repo.MarkPlayerIndexIncomplete(ctx, op.ID))
	}
	return w.storeStats(ctx, op, src)
}

// storeStats stores the dashboard stats and the player index derived from a
// copy of the recording. Totals already stored from a better copy are not
// replaced by a fallback's, which can be lower: the player index is kept, and
// stats still to be computed wait for a sweep that can read the better copy.
func (w *Worker) storeStats(ctx context.Context, op server.Operation, src recordingCopy) error {
	err := w.storePlayerIndex(ctx, op, src)
	if src.fallback && !errors.Is(err, server.ErrPlayerIndexKept) {
		return errors.Join(errStatsFromFallback, err)
	}
	return err
}

// IndexPlayersFor indexes the players of one operation for player search and
// profiles.
func (w *Worker) IndexPlayersFor(ctx context.Context, op server.Operation) error {
	return w.withCurrentRecording(ctx, op, func() error { return w.indexCurrentPlayers(ctx, op) })
}

func (w *Worker) indexCurrentPlayers(ctx context.Context, op server.Operation) error {
	src, err := w.readManifest(ctx, op)
	if err != nil {
		return errors.Join(fmt.Errorf("read manifest for players: %w", err), w.repo.MarkPlayerIndexIncomplete(ctx, op.ID))
	}
	return w.storePlayerIndex(ctx, op, src)
}

func recordingDuration(manifest *storage.Manifest) float64 {
	return (float64(manifest.EndFrame) + 1) * float64(manifest.CaptureDelayMs) / 1000
}

func (w *Worker) storePlayerIndex(ctx context.Context, op server.Operation, src recordingCopy) error {
	manifest, jsonPath := src.manifest, src.jsonPath
	var previousArtifacts []storage.PlayerIndexArtifact
	var trackers []*storage.PlayerIndexArtifacts
	if src.source == server.PlayerIndexSourceNative || src.source == server.PlayerIndexSourceConvertedProtobuf {
		baseline, err := w.repo.PlayerIndexArtifacts(ctx, op.ID)
		if err != nil {
			return err
		}
		if baseline.Source == src.source {
			previousArtifacts = baseline.Artifacts
		}
		tracker := storage.TrackPlayerIndexArtifacts(previousArtifacts)
		tracker.RecordManifest(manifest)
		trackers = append(trackers, tracker)
	}

	// Legacy JSON already includes its snapshots. Missing declared Protobuf
	// sidecars leave the rest of the player index usable while a retry waits.
	incomplete := false
	roster := buildPlayerRoster(manifest)
	preserveMedicalPlayers := make(map[string]struct{})
	filename := op.Filename
	protobuf := storage.NewProtobufEngine(w.dataDir)
	for _, unitID := range manifest.SnapshotUnitIDs {
		if err := ctx.Err(); err != nil {
			return err
		}
		events, err := protobuf.ReadPlayerMedicalSnapshots(filename, unitID, trackers...)
		if err != nil {
			incomplete = true
			if player := roster.owners[unitID]; player != nil {
				preserveMedicalPlayers[server.PlayerKey(player.UID, player.Name)] = struct{}{}
			}
			slog.Debug("skipping unavailable medical snapshots", "filename", filename, "unit_id", unitID, "error", err)
			continue
		}
		manifest.Events = append(manifest.Events, events...)
	}
	entityOwners := make(map[uint32]string, len(roster.owners))
	for entityID, player := range roster.owners {
		entityOwners[entityID] = server.PlayerKey(player.UID, player.Name)
	}
	var telemetry storage.PlayerTelemetry
	var telemetryErr error
	if jsonPath != "" {
		telemetry, telemetryErr = storage.ReadJSONPlayerTelemetry(ctx, jsonPath, manifest, entityOwners)
	} else {
		telemetry, telemetryErr = protobuf.ReadPlayerTelemetry(ctx, filename, manifest, entityOwners, trackers...)
	}
	if telemetryErr != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		// Missing telemetry can change which combat events are attributed to
		// players as well as movement totals. Keep the existing rows for the
		// retry, and say so: a reindex did not rebuild anything.
		slog.Debug("skipping player index with unavailable telemetry", "filename", filename, "error", telemetryErr)
		return errors.Join(server.ErrPlayerIndexIncomplete, fmt.Errorf("read control and position data: %w", telemetryErr),
			w.repo.MarkPlayerIndexIncomplete(ctx, op.ID))
	}
	players := applyPlayerStats(manifest, roster, telemetry)
	for _, player := range roster.owners {
		if stats, ok := telemetry.Movement[server.PlayerKey(player.UID, player.Name)]; ok {
			if stats.HasDistance {
				if player.Participation == nil {
					player.Participation = &server.PlayerParticipation{}
				}
				distance := stats.DistanceTraveledMeters
				player.Participation.DistanceTraveledMeters = &distance
			}
			if stats.HasPlayerControlStates {
				if player.Participation == nil {
					player.Participation = &server.PlayerParticipation{}
				}
				playTime := stats.PlayTimeSeconds
				player.Participation.PlayTimeSeconds = &playTime
			}
		}
	}
	participationByPlayer := make(map[string]*server.PlayerParticipation, len(roster.owners))
	for _, player := range roster.owners {
		participationByPlayer[server.PlayerKey(player.UID, player.Name)] = player.Participation
	}
	for i := range players {
		players[i].Participation = participationByPlayer[server.PlayerKey(players[i].UID, players[i].Name)]
	}
	statistics := buildIndexedMissionStatisticsWithTelemetry(manifest, telemetry, roster.owners)
	options := server.PlayerIndexOptions{
		Incomplete:             incomplete,
		PreserveMedicalPlayers: preserveMedicalPlayers,
		Source:                 src.source,
		Fallback:               src.fallback,
		Schema19Kills:          func() (int, int, int) { return schema19KillCounts(manifest, roster) },
		// A plain .json or converted protobuf can lack the author or Steam
		// UIDs of an index stored before its source was recorded.
		PreserveAttribution: src.source == server.PlayerIndexSourcePlainJSON || src.source == server.PlayerIndexSourceConvertedProtobuf,
	}
	if len(trackers) != 0 {
		artifacts, matches, extended := trackers[0].Result()
		if len(previousArtifacts) != 0 && !matches {
			return errors.Join(server.ErrPlayerIndexKept, w.repo.MarkPlayerIndexIncomplete(ctx, op.ID))
		}
		// Keep the evidence for the provisional figures as well. A complete
		// read can prove it adds data to those inputs and correct attribution.
		options.ArtifactSignatures = artifacts
		if incomplete && len(previousArtifacts) != 0 {
			// Preserved medical measurements still refer to the earlier files.
			options.ArtifactSignatures = previousArtifacts
		}
		options.ArtifactExtension = extended && !incomplete
	}
	if jsonPath != "" && manifest.CaptureDelayMs > 0 {
		options.MissionDuration = recordingDuration(manifest)
	}
	if !incomplete && !src.fallback {
		players, kills, playerKills, sides := computeStats(manifest)
		options.Totals = &server.OperationTotals{PlayerCount: players, KillCount: kills, PlayerKillCount: playerKills, SideComposition: sides}
	}
	if err := w.repo.ReplaceOperationPlayers(ctx, op.ID, manifest.MissionAuthor, options, statistics, players); err != nil {
		return fmt.Errorf("index players: %w", err)
	}
	return nil
}

// Schema 19 credited every kill to the unit owner and compared the recorded
// spawn sides. Replaying those rules identifies a counter correction during
// the first sweep of an archive with no stored index source.
func schema19KillCounts(manifest *storage.Manifest, roster playerRoster) (kills, vehicleKills, teamKills int) {
	for _, event := range manifest.Events {
		if event.Type != "killed" || roster.owners[event.SourceID] == nil || event.SourceID == event.TargetID {
			continue
		}
		if roster.vehicles[event.TargetID] {
			vehicleKills++
		} else if side, ok := roster.unitSide[event.TargetID]; ok {
			kills++
			if side != "" && side == roster.unitSide[event.SourceID] {
				teamKills++
			}
		}
	}
	return kills, vehicleKills, teamKills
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
		if err := w.ComputeStatsFor(ctx, op); err != nil {
			slog.Debug("skipping player index backfill", "operation_id", op.ID, "error", err)
			continue
		}
		indexed++
	}
	if indexed > 0 {
		slog.Info("player index backfill completed", "indexed", indexed, "total", len(ops))
	}
}

// refreshPlayerIndexes checks ready reports for repaired files or a returning
// higher-priority source. Routine sweeps verify path, length, and raw on-disk
// digest without decompressing or decoding unchanged artifacts.
func (w *Worker) refreshPlayerIndexes(ctx context.Context) {
	ops, err := w.repo.SelectReadyPlayerIndexesForRepair(ctx)
	if err != nil {
		slog.Error("failed to select player indexes for repair checks", "error", err)
		return
	}
	jsonEngine := storage.NewJSONEngine(w.dataDir)
	for _, op := range ops {
		if ctx.Err() != nil {
			return
		}
		if err := w.withCurrentRecording(ctx, op, func() error {
			baseline, err := w.repo.PlayerIndexArtifacts(ctx, op.ID)
			if err != nil || !baseline.Ready {
				return err
			}
			if baseline.Source == server.PlayerIndexSourcePlainJSON {
				if w.hasGzipJSON(op.Filename) {
					return w.computeCurrentStats(ctx, op)
				}
				return nil
			}
			preferredJSON := baseline.Source == server.PlayerIndexSourceConvertedProtobuf && jsonEngine.HasJSONSource(op.Filename)
			if preferredJSON || len(baseline.Artifacts) == 0 || storage.PlayerIndexArtifactsChanged(filepath.Join(w.dataDir, op.Filename), baseline.Artifacts) {
				return w.computeCurrentStats(ctx, op)
			}
			return nil
		}); err != nil {
			slog.Debug("skipping player index repair check", "operation_id", op.ID, "error", err)
		}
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
	w.refreshPlayerIndexes(ctx)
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

		if err := w.ComputeStatsFor(ctx, op); err != nil {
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
		if _, err := w.convertPending(ctx, server.Operation{ID: id, Filename: filename}); err != nil {
			slog.Error("async conversion failed", "operation_id", id, "filename", filename, "error", err)
			if err := w.repo.UpdateConversionStatus(ctx, id, server.ConversionStatusFailed); err != nil {
				slog.Error("failed to update status", "operation_id", id, "error", err)
			}
		}
	}()
}
