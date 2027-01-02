package server

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"

	"github.com/OCAP2/web/internal/storage"
)

// CurrentPlayerIndexRevision is stored on each operation when its players were
// last indexed. Bump it when the indexed fields change so every completed
// recording is indexed again once.
const CurrentPlayerIndexRevision = 12

// OperationPlayer is one player's part in one recording. A player is
// identified by Steam UID when the recording has one and by in-game name
// otherwise (see PlayerKey): recordings from addons that sent no UID have
// none, and historical converted v1 protobuf without its JSON source keeps none.
type OperationPlayer struct {
	UID  string `json:"uid,omitempty"`
	Name string `json:"name"`
	// OtherNames are the other names the player used in the recording, as
	// a player with a Steam UID can.
	OtherNames    []string             `json:"otherNames,omitempty"`
	Side          string               `json:"side"`
	Role          string               `json:"role"`
	Group         string               `json:"group"`
	Kills         int                  `json:"kills"`
	VehicleKills  int                  `json:"vehicleKills"`
	TeamKills     int                  `json:"teamKills"`
	Deaths        int                  `json:"deaths"`
	Medical       *PlayerMedical       `json:"medical,omitempty"`
	Combat        *PlayerCombat        `json:"combat,omitempty"`
	Participation *PlayerParticipation `json:"participation,omitempty"`
}

// PlayerMedical counts observations from the player's recorded medical state.
type PlayerMedical struct {
	Samples         int `json:"samples"`
	Incapacitations int `json:"incapacitations"`
}

// PlayersSummary covers the whole player index, independent of the search limit.
type PlayersSummary struct {
	Players        int `json:"players"`
	Recordings     int `json:"recordings"`
	Participations int `json:"participations"`
	Kills          int `json:"kills"`
	Deaths         int `json:"deaths"`
}

// PlayerSummary is one player in a search result. UID is empty for a player
// identified by name; Name is the one used in their latest recording. Kill
// and death counts are always measured, so a zero is reported as one.
type PlayerSummary struct {
	UID          string        `json:"uid,omitempty"`
	Name         string        `json:"name"`
	Missions     int           `json:"missions"`
	Kills        int           `json:"kills"`
	Deaths       int           `json:"deaths"`
	LastPlayed   string        `json:"lastPlayed"`
	TeamKills    int           `json:"teamKills"`
	VehicleKills int           `json:"vehicleKills"`
	Combat       *PlayerCombat `json:"combat,omitempty"`
}

// PlayerMission is one recording in a player's profile.
type PlayerMission struct {
	OperationID     int64   `json:"operationId"`
	MissionName     string  `json:"missionName"`
	WorldName       string  `json:"worldName"`
	Date            string  `json:"date"`
	Tag             string  `json:"tag"`
	Filename        string  `json:"filename"`
	MissionDuration float64 `json:"missionDuration"`
	OperationPlayer
}

// PlayerAuthoredRecording is a completed replay whose author credit matches
// one of the player's in-game names.
type PlayerAuthoredRecording struct {
	OperationID     int64   `json:"operationId"`
	MissionName     string  `json:"missionName"`
	WorldName       string  `json:"worldName"`
	Date            string  `json:"date"`
	Tag             string  `json:"tag"`
	Filename        string  `json:"filename"`
	MissionDuration float64 `json:"missionDuration"`
	PlayerCount     int     `json:"playerCount"`
}

// PlayerProfile is a player's record across every indexed recording, newest
// recording first. Name is the one used in the latest recording; a player
// identified by Steam UID may have played under other names, in Aliases.
type PlayerProfile struct {
	UID                string                    `json:"uid,omitempty"`
	Name               string                    `json:"name"`
	Aliases            []string                  `json:"aliases"`
	Missions           int                       `json:"missions"`
	Kills              int                       `json:"kills"`
	VehicleKills       int                       `json:"vehicleKills"`
	TeamKills          int                       `json:"teamKills"`
	Deaths             int                       `json:"deaths"`
	FirstPlayed        string                    `json:"firstPlayed"`
	LastPlayed         string                    `json:"lastPlayed"`
	Sides              map[string]int            `json:"sides"`
	Recordings         []PlayerMission           `json:"recordings"`
	AuthoredRecordings []PlayerAuthoredRecording `json:"authoredRecordings"`
}

// OperationsSummary describes every stored recording, for the recording list
// header and filters, which no longer see the whole list once it is paged.
type OperationsSummary struct {
	Total      int      `json:"total"`
	Worlds     []string `json:"worlds"`
	Tags       []string `json:"tags"`
	MaxPlayers int      `json:"maxPlayers"`
	TotalKills int      `json:"totalKills"`
}

// playerRecencyOrder orders a player's recordings, joined as o, newest first:
// by the instant of their date, then by id for recordings of the same date,
// as streamed recordings with a calendar date have.
const playerRecencyOrder = `julianday(o.date) DESC, o.id DESC`

// NameKey is how player names are matched: in any case, ignoring surrounding
// whitespace.
func NameKey(name string) string {
	return strings.ToLower(strings.TrimSpace(name))
}

// AddName records another name the player used in the recording, once in any
// case. A blank name is no name.
func (p *OperationPlayer) AddName(name string) {
	key := NameKey(name)
	if key == "" || key == NameKey(p.Name) || slices.ContainsFunc(p.OtherNames, func(other string) bool { return NameKey(other) == key }) {
		return
	}
	p.OtherNames = append(p.OtherNames, strings.TrimSpace(name))
}

// deletePlayerIndex deletes the player index rows of the operations whose id
// matches the condition, such as "= ?".
func deletePlayerIndex(ctx context.Context, db execer, condition string, args ...any) error {
	for _, table := range []string{"operation_players", "operation_player_names", "player_index_artifacts"} {
		if _, err := db.ExecContext(ctx, `DELETE FROM `+table+` WHERE operation_id `+condition, args...); err != nil {
			return err
		}
	}
	return nil
}

// PlayerIndexBaseline describes the source and artifact evidence of an index.
type PlayerIndexBaseline struct {
	Artifacts []storage.PlayerIndexArtifact
	Ready     bool
	Source    PlayerIndexSource
}

// PlayerIndexArtifacts returns the saved file baselines and the index status.
func (r *RepoOperation) PlayerIndexArtifacts(ctx context.Context, id int64) (PlayerIndexBaseline, error) {
	rows, err := r.db.QueryContext(ctx, `SELECT o.player_index_revision = ? AND o.player_index_incomplete = 0,
		o.player_index_source, COALESCE(a.path, ''), COALESCE(a.disk_path, ''), COALESCE(a.disk_length, 0), a.disk_sha256, COALESCE(a.byte_length, 0), a.sha256
		FROM operations o LEFT JOIN player_index_artifacts a ON a.operation_id = o.id WHERE o.id = ?`, CurrentPlayerIndexRevision, id)
	if err != nil {
		return PlayerIndexBaseline{}, err
	}
	defer rows.Close()
	var baseline PlayerIndexBaseline
	for rows.Next() {
		var artifact storage.PlayerIndexArtifact
		if err := rows.Scan(&baseline.Ready, &baseline.Source, &artifact.Path, &artifact.DiskPath, &artifact.DiskLength, &artifact.DiskSHA256, &artifact.ByteLength, &artifact.SHA256); err != nil {
			return PlayerIndexBaseline{}, err
		}
		if artifact.Path != "" {
			baseline.Artifacts = append(baseline.Artifacts, artifact)
		}
	}
	return baseline, rows.Err()
}

// RecordStructureImport updates the recording's server build metadata after an
// in-place structure import and, when manifest.pb was rewritten, aligns any
// existing manifest.pb row in player_index_artifacts whose saved baseline
// matched the pre-import manifest so routine repair sweeps keep a valid
// player index ready without bypassing a deliberately kept baseline.
func (r *RepoOperation) RecordStructureImport(ctx context.Context, id int64, version, commit string, oldManifestArtifact, newManifestArtifact *storage.PlayerIndexArtifact) error {
	tx, err := dbBegin(r.db)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `UPDATE operations SET server_version = ?, server_commit = ? WHERE id = ?`, version, commit, id); err != nil {
		return err
	}
	if oldManifestArtifact != nil && newManifestArtifact != nil {
		if _, err := tx.ExecContext(ctx,
			`UPDATE player_index_artifacts
			 SET disk_path = ?, disk_length = ?, disk_sha256 = ?, byte_length = ?, sha256 = ?
			 WHERE operation_id = ? AND path = ? AND byte_length = ? AND sha256 = ?`,
			newManifestArtifact.DiskPath, newManifestArtifact.DiskLength, newManifestArtifact.DiskSHA256,
			newManifestArtifact.ByteLength, newManifestArtifact.SHA256,
			id, newManifestArtifact.Path, oldManifestArtifact.ByteLength, oldManifestArtifact.SHA256,
		); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// PlayerKey is the identity a player is indexed and looked up under: the Steam
// UID when there is one, otherwise the name as NameKey matches it. It is empty
// when there is neither. The prefixes keep a name that happens to look like a
// UID from matching that player.
func PlayerKey(uid, name string) string {
	if uid = strings.TrimSpace(uid); uid != "" {
		return "uid:" + uid
	}
	if key := NameKey(name); key != "" {
		return "name:" + key
	}
	return ""
}

// PlayerIndexSource ranks the copy of a recording its player index was read
// from, worst first. A native v2 recording has every raw projectile and
// control state; its v1 copy and an uploaded .json.gz have neither but keep
// the Steam UIDs and author; a plain .json beside them may be a less complete
// copy; and a converted v1 protobuf omits author credits and connected-event
// UIDs (and historical conversions omit entity UIDs too).
type PlayerIndexSource int

const (
	// PlayerIndexSourceUnknown is an index stored before sources were recorded.
	PlayerIndexSourceUnknown PlayerIndexSource = iota
	PlayerIndexSourceConvertedProtobuf
	PlayerIndexSourcePlainJSON
	PlayerIndexSourceGzipJSON
	PlayerIndexSourceNative
)

// OperationTotals are the mission-list counters derived from a recording.
type OperationTotals struct {
	PlayerCount, KillCount, PlayerKillCount int
	SideComposition                         SideComposition
}

type PlayerIndexOptions struct {
	// Incomplete stores the index but leaves the recording to be indexed
	// again, as when a declared sidecar is missing.
	Incomplete bool
	// PreserveMedicalPlayers identifies players whose Protobuf snapshot sidecar
	// was unavailable during this refresh, so their last verified figures stay.
	PreserveMedicalPlayers map[string]struct{}
	// Source is the copy of the recording the index was read from.
	Source PlayerIndexSource
	// Fallback means that a better copy of the recording exists but could not
	// be read, such as a native manifest or a .json.gz.
	Fallback bool
	// PreserveAttribution keeps a stored index that has an author or Steam
	// UIDs the new one lacks when the stored index has no recorded source.
	PreserveAttribution bool
	// Schema19Kills recounts kills using the recording's spawn sides and unit
	// owners, if a first-sweep comparison needs the old indexer's rules.
	Schema19Kills func() (kills, vehicleKills, teamKills int)
	// MissionDuration is the duration inferred from this copy. It fills a
	// missing duration and can be corrected by a later preferred copy while the
	// stored duration remains inferred, without overwriting a producer-supplied
	// duration.
	MissionDuration float64
	// An artifact extension proves this copy has everything the previous read
	// contained, plus additional observations from a restored file.
	ArtifactSignatures []storage.PlayerIndexArtifact
	ArtifactExtension  bool
	// Totals update the mission list in the same commit as a complete index.
	Totals *OperationTotals
}

// Values of player_index_incomplete. An index is read again unless it is
// complete. A kept index holds figures read from a whole copy that a later
// read, from a copy that was not whole, did not replace.
const (
	playerIndexComplete = 0
	playerIndexPartial  = 1
	playerIndexKept     = 2
)

// ErrPlayerIndexKept reports that ReplaceOperationPlayers kept the stored
// index, read from a better copy of the recording, and left the recording to
// be indexed again once that copy can be read.
var ErrPlayerIndexKept = errors.New("player index kept until a better copy of the recording can be read")

// ErrPlayerIndexIncomplete means the recording needs another indexing pass.
// Missing telemetry keeps the old rows. Missing medical snapshots allow
// provisional rows while preserving previously indexed measurements.
var ErrPlayerIndexIncomplete = errors.New("player index incomplete")

// ReplaceOperationPlayers replaces the player index rows of an operation and
// marks it indexed at CurrentPlayerIndexRevision. It returns ErrNotFound, and
// writes nothing, when the operation is gone: a job that read a recording
// before it was deleted or replaced, which gives the new one another id, must
// not leave its players searchable.
//
// An index read from a fallback, or from a copy ranked below the one the
// stored index came from, does not replace a stored index: its measurements
// can be lower even where its players and author match. The stored index
// stays searchable and the recording is indexed again later, and
// ErrPlayerIndexKept is returned. A fallback still indexes a recording that
// was never indexed, for another attempt once the better copy is readable.
func (r *RepoOperation) ReplaceOperationPlayers(ctx context.Context, id int64, missionAuthor string, options PlayerIndexOptions, statistics IndexedMissionStatistics, players []OperationPlayer) error {
	statsJSON, err := json.Marshal(statistics)
	if err != nil {
		return err
	}
	tx, err := dbBegin(r.db)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	// Reading the stored index through an update takes the write lock first,
	// so the operation cannot be deleted or indexed by another job before this
	// commits, and tells whether it is still there.
	var storedRevision int
	var storedSource PlayerIndexSource
	var storedIncomplete int
	err = tx.QueryRowContext(ctx,
		`UPDATE operations SET player_index_revision = player_index_revision
		 WHERE id = ? RETURNING player_index_revision, player_index_source, player_index_incomplete`, id,
	).Scan(&storedRevision, &storedSource, &storedIncomplete)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	fallback := options.Fallback || options.Source < storedSource
	if fallback && storedRevision > 0 {
		return keepPlayerIndex(ctx, tx, id)
	}
	missionAuthor = strings.TrimSpace(missionAuthor)
	if options.PreserveAttribution {
		lost, err := losesPlayerAttribution(ctx, tx, id, missionAuthor, players)
		if err != nil {
			return err
		}
		if lost {
			return keepPlayerIndex(ctx, tx, id)
		}
		if storedSource == PlayerIndexSourceUnknown && storedRevision > 0 {
			stored, err := storedPlayerCounts(ctx, tx, id)
			if err != nil {
				return err
			}
			current := playerCounts(players)
			if storedRevision == 1 && options.Schema19Kills != nil &&
				(current[1] < stored[1] || current[2] < stored[2] || current[3] < stored[3]) {
				current[1], current[2], current[3] = options.Schema19Kills()
			}
			if playerCountsDecreased(stored, current) {
				return keepPlayerIndex(ctx, tx, id)
			}
		}
	}
	var storedMedical map[string]PlayerMedical
	if len(options.PreserveMedicalPlayers) > 0 {
		storedMedical = make(map[string]PlayerMedical, len(options.PreserveMedicalPlayers))
		for key := range options.PreserveMedicalPlayers {
			var medical PlayerMedical
			err := tx.QueryRowContext(ctx, `SELECT medical_samples, incapacitations
				FROM operation_players WHERE operation_id = ? AND player_key = ?`, id, key).
				Scan(&medical.Samples, &medical.Incapacitations)
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			storedMedical[key] = medical
		}
	}
	players = withMedical(players, storedMedical)
	// Read with the same rules from the same copy, an index differs from one
	// read from the whole copy only if the copy is partial now: a Protobuf file
	// cut at a field boundary still decodes, and can measure less, or more
	// where the cut drops the state that ends a player's control. Figures read
	// from the whole copy stay until a read matches them; partial figures stay
	// against a read that measures less. A newer revision may change what is
	// measured.
	verified := false
	if storedRevision == CurrentPlayerIndexRevision && options.Source == storedSource && !options.ArtifactExtension {
		verified = storedIncomplete != playerIndexPartial
		lower, differs, err := compareMeasures(ctx, tx, id, statistics, statsJSON, players, verified)
		if err != nil {
			return err
		}
		if lower || verified && differs {
			return keepPlayerIndex(ctx, tx, id)
		}
	}

	// Commit the usable data, but index again once the rest is readable.
	incomplete := playerIndexComplete
	if options.Incomplete || fallback {
		incomplete = playerIndexPartial
		if verified {
			incomplete = playerIndexKept
		}
	}
	duration := options.MissionDuration
	if fallback {
		duration = 0
	}
	replaceInferred := 0
	if options.Source > storedSource || options.ArtifactExtension {
		replaceInferred = 1
	}
	if _, err := tx.ExecContext(ctx,
		`UPDATE operations SET player_index_revision = ?, player_index_incomplete = ?, player_index_source = ?, mission_author_key = ?, mission_author = ?, statistics_json = ?,
		 mission_duration_inferred = CASE WHEN ? > 0 AND (`+finiteDurationSQL+` <= 0 OR (? = 1 AND mission_duration_inferred != 0)) THEN 1 ELSE mission_duration_inferred END,
		 mission_duration = CASE WHEN ? > 0 AND (`+finiteDurationSQL+` <= 0 OR (? = 1 AND mission_duration_inferred != 0)) THEN ? ELSE mission_duration END
		 WHERE id = ?`,
		CurrentPlayerIndexRevision, incomplete, options.Source, NameKey(missionAuthor), missionAuthor, string(statsJSON), duration, replaceInferred, duration, replaceInferred, duration, id,
	); err != nil {
		return err
	}
	if totals := options.Totals; totals != nil && incomplete == playerIndexComplete {
		if err := updateOperationStats(ctx, tx, id, totals.PlayerCount, totals.KillCount, totals.PlayerKillCount, totals.SideComposition); err != nil {
			return fmt.Errorf("store mission totals: %w", err)
		}
	}
	if err := deletePlayerIndex(ctx, tx, `= ?`, id); err != nil {
		return err
	}
	for _, artifact := range options.ArtifactSignatures {
		if _, err := tx.ExecContext(ctx, `INSERT INTO player_index_artifacts(operation_id, path, disk_path, disk_length, disk_sha256, byte_length, sha256)
			VALUES (?, ?, ?, ?, ?, ?, ?)`, id, artifact.Path, artifact.DiskPath, artifact.DiskLength, artifact.DiskSHA256, artifact.ByteLength, artifact.SHA256); err != nil {
			return err
		}
	}
	for _, p := range players {
		key := PlayerKey(p.UID, p.Name)
		var medical PlayerMedical
		if p.Medical != nil {
			medical = *p.Medical
		}
		var combat *string
		if p.Combat != nil || p.Participation != nil {
			encoded, err := json.Marshal(struct {
				*PlayerCombat
				Participation *PlayerParticipation `json:"participation,omitempty"`
			}{PlayerCombat: p.Combat, Participation: p.Participation})
			if err != nil {
				return err
			}
			value := string(encoded)
			combat = &value
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO operation_players
				(operation_id, player_key, player_uid, name_key, name, side, role, group_name,
				 kills, vehicle_kills, team_kills, deaths, medical_samples, incapacitations, combat_json)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id, key, strings.TrimSpace(p.UID), NameKey(p.Name), p.Name, p.Side, p.Role, p.Group,
			p.Kills, p.VehicleKills, p.TeamKills, p.Deaths, medical.Samples, medical.Incapacitations, combat); err != nil {
			return err
		}
		for ordinal, name := range append([]string{p.Name}, p.OtherNames...) {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO operation_player_names (operation_id, player_key, ordinal, name_key, name)
				VALUES (?, ?, ?, ?, ?)`,
				id, key, ordinal, NameKey(name), name); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

func (r *RepoOperation) PlayersSummary(ctx context.Context) (*PlayersSummary, error) {
	var summary PlayersSummary
	err := r.db.QueryRowContext(ctx, `
		SELECT COUNT(DISTINCT p.player_key), COUNT(DISTINCT p.operation_id), COUNT(*),
		       COALESCE(SUM(p.kills), 0), COALESCE(SUM(p.deaths), 0)
		FROM operation_players p JOIN operations o ON o.id = p.operation_id`,
	).Scan(&summary.Players, &summary.Recordings, &summary.Participations, &summary.Kills, &summary.Deaths)
	if err != nil {
		return nil, err
	}
	return &summary, nil
}

// MarkPlayerIndexIncomplete keeps the existing index searchable while making
// the operation eligible for backfill once its telemetry is readable again.
func (r *RepoOperation) MarkPlayerIndexIncomplete(ctx context.Context, id int64) error {
	return markPlayerIndexIncomplete(ctx, r.db, id)
}

// keepPlayerIndex commits a transaction that leaves the stored index as it is
// but marks the recording to be indexed again.
func keepPlayerIndex(ctx context.Context, tx *sql.Tx, id int64) error {
	if err := markPlayerIndexIncomplete(ctx, tx, id); err != nil {
		return err
	}
	return cmp.Or(tx.Commit(), ErrPlayerIndexKept)
}

func markPlayerIndexIncomplete(ctx context.Context, db interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, id int64) error {
	var live int64
	err := db.QueryRowContext(ctx, `UPDATE operations
		SET player_index_incomplete = CASE WHEN player_index_incomplete = ? THEN ? ELSE player_index_incomplete END
		WHERE id = ? RETURNING id`, playerIndexComplete, playerIndexKept, id).Scan(&live)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	return err
}

func losesPlayerAttribution(ctx context.Context, tx *sql.Tx, id int64, author string, players []OperationPlayer) (bool, error) {
	uids := make([]string, 0, len(players))
	for _, player := range players {
		uids = append(uids, strings.TrimSpace(player.UID))
	}
	// An array containing only strings can always be marshaled as JSON.
	encoded, _ := json.Marshal(uids)
	var lost bool
	err := tx.QueryRowContext(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM operations WHERE id = ? AND mission_author != '' AND mission_author != ?
			UNION ALL
			SELECT 1 FROM operation_players WHERE operation_id = ? AND player_uid != ''
			AND player_uid NOT IN (SELECT value FROM json_each(?))
		)`, id, author, id, string(encoded)).Scan(&lost)
	return lost, err
}

func storedPlayerCounts(ctx context.Context, tx *sql.Tx, id int64) ([10]int, error) {
	var stored [10]int
	err := tx.QueryRowContext(ctx, `
		SELECT COUNT(*), COALESCE(SUM(kills), 0), COALESCE(SUM(vehicle_kills), 0), COALESCE(SUM(team_kills), 0),
		       COALESCE(SUM(deaths), 0), COALESCE(SUM(medical_samples), 0), COALESCE(SUM(incapacitations), 0),
		       COALESCE(SUM(json_extract(combat_json, '$.shots')), 0), COALESCE(SUM(json_extract(combat_json, '$.hits')), 0),
		       COALESCE(SUM(json_extract(combat_json, '$.teamHits')), 0)
		FROM operation_players WHERE operation_id = ?`, id,
	).Scan(&stored[0], &stored[1], &stored[2], &stored[3], &stored[4], &stored[5], &stored[6], &stored[7], &stored[8], &stored[9])
	return stored, err
}

// withMedical returns players with the medical figures given for some of them.
func withMedical(players []OperationPlayer, medical map[string]PlayerMedical) []OperationPlayer {
	if len(medical) == 0 {
		return players
	}
	players = slices.Clone(players)
	for i := range players {
		if figures, ok := medical[PlayerKey(players[i].UID, players[i].Name)]; ok {
			players[i].Medical = &figures
		}
	}
	return players
}

// compareMeasures reports whether a new index measures less than the stored
// one, and whether it measures differently: its players, kills, deaths,
// medical observations, shots and hits, play time and distance, and weapon
// events and assets.
func compareMeasures(ctx context.Context, tx *sql.Tx, id int64, statistics IndexedMissionStatistics, statisticsJSON []byte, players []OperationPlayer, verified bool) (lower, differs bool, err error) {
	counts, err := storedPlayerCounts(ctx, tx, id)
	if err != nil {
		return false, false, err
	}
	currentCounts := playerCounts(players)
	if playerCountsDecreased(counts, currentCounts) {
		return true, true, nil
	}
	differs = counts != currentCounts
	playerDiffers := false
	if verified {
		playerDiffers, err = comparePlayerMeasures(ctx, tx, id, players)
		if err != nil {
			return false, false, err
		}
	}
	var stored [5]float64
	var storedStatisticsJSON string
	if err := tx.QueryRowContext(ctx, `
		SELECT
			o.statistics_json,
			(SELECT COALESCE(SUM(json_extract(combat_json, '$.participation.playTimeSeconds')), 0) FROM operation_players WHERE operation_id = o.id),
			(SELECT COALESCE(SUM(json_extract(combat_json, '$.participation.distanceTraveledMeters')), 0) FROM operation_players WHERE operation_id = o.id),
			(SELECT COALESCE(SUM(json_extract(value, '$.hits')), 0) FROM json_each(o.statistics_json, '$.weapons')),
			(SELECT COALESCE(SUM(json_extract(value, '$.kills')), 0) FROM json_each(o.statistics_json, '$.weapons')),
			(SELECT COALESCE(SUM(json_extract(value, '$.count')), 0) FROM json_each(o.statistics_json, '$.assets'))
		FROM operations o WHERE o.id = ?`, id,
	).Scan(&storedStatisticsJSON, &stored[0], &stored[1], &stored[2], &stored[3], &stored[4]); err != nil {
		return false, false, err
	}
	differs = differs || verified && (playerDiffers || storedStatisticsJSON != string(statisticsJSON))
	var current [5]float64
	for _, player := range players {
		if player.Participation != nil {
			current[0] += ptrValue(player.Participation.PlayTimeSeconds)
			current[1] += ptrValue(player.Participation.DistanceTraveledMeters)
		}
	}
	for _, weapon := range statistics.Weapons {
		current[2] += float64(weapon.Hits)
		current[3] += float64(weapon.Kills)
	}
	for _, asset := range statistics.Assets {
		current[4] += float64(asset.Count)
	}
	for i, total := range stored {
		// Sums of the same samples can differ in their last bits.
		tolerance := 1e-9 * math.Max(1, total)
		lower = lower || current[i] < total-tolerance
		differs = differs || math.Abs(current[i]-total) > tolerance
	}
	return lower, lower || differs, nil
}

func comparePlayerMeasures(ctx context.Context, tx *sql.Tx, id int64, players []OperationPlayer) (bool, error) {
	rows, err := tx.QueryContext(ctx, `SELECT player_key, kills, vehicle_kills, team_kills, deaths,
		medical_samples, incapacitations,
		COALESCE(json_extract(combat_json, '$.shots'), 0),
		COALESCE(json_extract(combat_json, '$.hits'), 0),
		COALESCE(json_extract(combat_json, '$.teamHits'), 0),
		COALESCE(json_extract(combat_json, '$.longestKillDistance'), 0),
		COALESCE(json_extract(combat_json, '$.participation.playTimeSeconds'), 0),
		COALESCE(json_extract(combat_json, '$.participation.distanceTraveledMeters'), 0)
		FROM operation_players WHERE operation_id = ?`, id)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	current := make(map[string]OperationPlayer, len(players))
	for _, player := range players {
		current[PlayerKey(player.UID, player.Name)] = player
	}
	for rows.Next() {
		var key string
		var oldValues [12]float64
		if err := rows.Scan(&key, &oldValues[0], &oldValues[1], &oldValues[2], &oldValues[3],
			&oldValues[4], &oldValues[5], &oldValues[6], &oldValues[7], &oldValues[8], &oldValues[9], &oldValues[10], &oldValues[11]); err != nil {
			return false, err
		}
		player, ok := current[key]
		if !ok {
			return true, nil
		}
		newValues := operationPlayerMeasureValues(player)
		for i, oldValue := range oldValues {
			tolerance := 1e-9 * math.Max(1, oldValue)
			if math.Abs(newValues[i]-oldValue) > tolerance {
				return true, nil
			}
		}
	}
	return false, rows.Err()
}

func operationPlayerMeasureValues(player OperationPlayer) [12]float64 {
	values := [12]float64{float64(player.Kills), float64(player.VehicleKills), float64(player.TeamKills), float64(player.Deaths)}
	if player.Medical != nil {
		values[4] = float64(player.Medical.Samples)
		values[5] = float64(player.Medical.Incapacitations)
	}
	if player.Combat != nil {
		if player.Combat.Shots != nil {
			values[6] = float64(*player.Combat.Shots)
		}
		values[7] = float64(player.Combat.Hits)
		values[8] = float64(player.Combat.TeamHits)
		if player.Combat.LongestKillDistance != nil {
			values[9] = *player.Combat.LongestKillDistance
		}
	}
	if player.Participation != nil {
		values[10] = ptrValue(player.Participation.PlayTimeSeconds)
		values[11] = ptrValue(player.Participation.DistanceTraveledMeters)
	}
	return values
}

func ptrValue(value *float64) float64 {
	if value == nil {
		return 0
	}
	return *value
}

func playerCountsDecreased(stored, current [10]int) bool {
	for i, count := range current {
		if count < stored[i] {
			return true
		}
	}
	return false
}

func playerCounts(players []OperationPlayer) [10]int {
	counts := [10]int{len(players)}
	for _, player := range players {
		counts[1] += player.Kills
		counts[2] += player.VehicleKills
		counts[3] += player.TeamKills
		counts[4] += player.Deaths
		if player.Medical != nil {
			counts[5] += player.Medical.Samples
			counts[6] += player.Medical.Incapacitations
		}
		if player.Combat != nil {
			if player.Combat.Shots != nil {
				counts[7] += *player.Combat.Shots
			}
			counts[8] += player.Combat.Hits
			counts[9] += player.Combat.TeamHits
		}
	}
	return counts
}

// SelectPlayerIndexBackfill returns completed operations that need indexing.
func (r *RepoOperation) SelectPlayerIndexBackfill(ctx context.Context) ([]Operation, error) {
	return r.selectPlayerIndexOperations(ctx, `(player_index_revision < ? OR player_index_incomplete != 0)`, CurrentPlayerIndexRevision)
}

// SelectReadyPlayerIndexesForRepair finds indexes whose artifacts or preferred source can return.
func (r *RepoOperation) SelectReadyPlayerIndexesForRepair(ctx context.Context) ([]Operation, error) {
	return r.selectPlayerIndexOperations(ctx, `player_index_revision = ? AND player_index_incomplete = 0 AND player_index_source IN (?, ?, ?)`,
		CurrentPlayerIndexRevision, PlayerIndexSourceNative, PlayerIndexSourceConvertedProtobuf, PlayerIndexSourcePlainJSON)
}

func (r *RepoOperation) selectPlayerIndexOperations(ctx context.Context, condition string, args ...any) ([]Operation, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT `+operationColumns+`
		 FROM operations
		 WHERE conversion_status = 'completed' AND `+condition+` ORDER BY id ASC`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	return r.scan(ctx, rows)
}

// SearchPlayers returns up to limit players who used a name containing query
// in any recording, or whose Steam UID is query, most active first. An empty
// query lists the most active players.
func (r *RepoOperation) SearchPlayers(ctx context.Context, query string, limit int) ([]PlayerSummary, error) {
	// The subquery picks the players, by any name they used in any recording,
	// so every recording of a match counts, not only those under the name
	// searched for, and none counts twice. Name and date are those of the
	// player's latest recording in the order GetPlayerProfile lists them, by
	// instant and then id, so the two agree when dates tie.
	rows, err := r.db.QueryContext(ctx, `
		SELECT player_uid, name, missions, kills, deaths, date, team_kills, vehicle_kills,
			combat_count, shots, hits, team_hits, longest_kill
		FROM (
			SELECT p.player_key, p.player_uid, p.name, p.name_key, o.date,
				ROW_NUMBER() OVER latest AS recency,
				COUNT(*) OVER player AS missions,
				SUM(p.kills) OVER player AS kills,
				SUM(p.deaths) OVER player AS deaths,
				SUM(p.team_kills) OVER player AS team_kills,
				SUM(p.vehicle_kills) OVER player AS vehicle_kills,
				COUNT(json_extract(p.combat_json, '$.hits')) OVER player AS combat_count,
				SUM(json_extract(p.combat_json, '$.shots')) OVER player AS shots,
				COALESCE(SUM(json_extract(p.combat_json, '$.hits')) OVER player, 0) AS hits,
				COALESCE(SUM(json_extract(p.combat_json, '$.teamHits')) OVER player, 0) AS team_hits,
				MAX(json_extract(p.combat_json, '$.longestKillDistance')) OVER player AS longest_kill
			FROM operation_players p
			JOIN operations o ON o.id = p.operation_id
			WHERE p.player_key IN (
				SELECT player_key FROM operation_player_names WHERE name_key LIKE '%' || ? || '%' ESCAPE '\'
				UNION
				SELECT player_key FROM operation_players WHERE player_uid = ?)
			WINDOW player AS (PARTITION BY p.player_key),
				latest AS (PARTITION BY p.player_key ORDER BY `+playerRecencyOrder+`)
		)
		WHERE recency = 1
		ORDER BY missions DESC, name_key ASC, player_key ASC
		LIMIT ?`, escapeLike(NameKey(query)), strings.TrimSpace(query), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	players := []PlayerSummary{}
	for rows.Next() {
		var p PlayerSummary
		var combat PlayerCombat
		var combatCount int
		if err := rows.Scan(&p.UID, &p.Name, &p.Missions, &p.Kills, &p.Deaths, &p.LastPlayed, &p.TeamKills, &p.VehicleKills,
			&combatCount, &combat.Shots, &combat.Hits, &combat.TeamHits, &combat.LongestKillDistance); err != nil {
			return nil, err
		}
		if combatCount > 0 {
			p.Combat = &combat
		}
		players = append(players, p)
	}
	return players, rows.Err()
}

// GetPlayerProfile returns the profile of the player with this Steam UID or,
// without one, of the player recorded without a UID under this name, matched
// in any case. It returns ErrNotFound when no indexed recording has them.
func (r *RepoOperation) GetPlayerProfile(ctx context.Context, uid, name string) (*PlayerProfile, error) {
	key := PlayerKey(uid, name)
	// A backfill may update the aliases that qualify a credit while this
	// profile loads. Read the mission rows, aliases and credits together.
	tx, err := r.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT `+playerMissionColumns+`
		FROM operation_players p
		JOIN operations o ON o.id = p.operation_id
		WHERE p.player_key = ?
		ORDER BY `+playerRecencyOrder, key)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	profile := &PlayerProfile{Aliases: []string{}, Sides: map[string]int{}, Recordings: []PlayerMission{}}
	for rows.Next() {
		m, err := scanPlayerMission(rows)
		if err != nil {
			return nil, err
		}
		profile.add(m)
	}
	err = rows.Err()
	if err == nil && profile.Missions == 0 {
		err = ErrNotFound
	}
	if err == nil {
		err = addPlayerNames(ctx, tx, key, profile)
	}
	if err != nil {
		return nil, err
	}
	profile.AuthoredRecordings, err = authoredRecordings(ctx, tx, key)
	if err != nil {
		return nil, err
	}
	return profile, nil
}

const playerMissionColumns = `o.id, o.mission_name, o.world_name, o.date, o.tag, o.filename, o.mission_duration,
	p.player_uid, p.name, p.side, p.role, p.group_name, p.kills, p.vehicle_kills, p.team_kills, p.deaths,
	p.medical_samples, p.incapacitations, p.combat_json`

func scanPlayerMission(row interface{ Scan(...any) error }) (PlayerMission, error) {
	var m PlayerMission
	var medical PlayerMedical
	var combat []byte
	err := row.Scan(&m.OperationID, &m.MissionName, &m.WorldName, &m.Date, &m.Tag, &m.Filename, &m.MissionDuration,
		&m.UID, &m.Name, &m.Side, &m.Role, &m.Group, &m.Kills, &m.VehicleKills, &m.TeamKills, &m.Deaths,
		&medical.Samples, &medical.Incapacitations, &combat)
	if err != nil {
		return m, err
	}
	m.MissionDuration = finiteDuration(m.MissionDuration)
	if medical.Samples > 0 {
		m.Medical = &medical
	}
	m.Combat, m.Participation, err = decodePlayerMetrics(combat)
	return m, err
}

func decodePlayerCombat(data []byte) (*PlayerCombat, error) {
	combat, _, err := decodePlayerMetrics(data)
	return combat, err
}

func decodePlayerMetrics(data []byte) (*PlayerCombat, *PlayerParticipation, error) {
	if len(data) == 0 {
		return nil, nil, nil
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return nil, nil, err
	}
	var combat *PlayerCombat
	if _, ok := fields["hits"]; ok {
		combat = new(PlayerCombat)
		if err := json.Unmarshal(data, combat); err != nil {
			return nil, nil, err
		}
	}
	var participation *PlayerParticipation
	if raw, ok := fields["participation"]; ok {
		participation = new(PlayerParticipation)
		if err := json.Unmarshal(raw, participation); err != nil {
			return nil, nil, err
		}
	}
	return combat, participation, nil
}

// Match entire author credits to unambiguous in-game names. The recording
// gives no author UID, and a shared name cannot identify the maker.
func authoredRecordings(ctx context.Context, tx *sql.Tx, key string) ([]PlayerAuthoredRecording, error) {
	rows, err := tx.QueryContext(ctx, `
		SELECT o.id, o.mission_name, o.world_name, o.date, o.tag, o.filename, o.mission_duration, o.player_count
		FROM operations o
		WHERE o.conversion_status = 'completed' AND o.mission_author_key != '' AND o.mission_author_key IN (
			SELECT n.name_key FROM operation_player_names n WHERE n.player_key = ?
			AND NOT EXISTS (
				SELECT 1 FROM operation_player_names other
				WHERE other.name_key = n.name_key AND other.player_key != n.player_key
			)
		)
		ORDER BY `+playerRecencyOrder, key)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []PlayerAuthoredRecording{}
	for rows.Next() {
		var m PlayerAuthoredRecording
		if err := rows.Scan(&m.OperationID, &m.MissionName, &m.WorldName, &m.Date, &m.Tag, &m.Filename, &m.MissionDuration, &m.PlayerCount); err != nil {
			return nil, err
		}
		m.MissionDuration = finiteDuration(m.MissionDuration)
		result = append(result, m)
	}
	return result, rows.Err()
}

// addPlayerNames adds the names the player used besides each recording's
// first: to that recording, and across recordings, newest first, as aliases.
func addPlayerNames(ctx context.Context, tx *sql.Tx, key string, profile *PlayerProfile) error {
	rows, err := tx.QueryContext(ctx, `
		SELECT n.operation_id, n.ordinal, n.name
		FROM operation_player_names n
		JOIN operations o ON o.id = n.operation_id
		WHERE n.player_key = ?
		ORDER BY `+playerRecencyOrder+`, n.ordinal`, key)
	if err != nil {
		return err
	}
	defer rows.Close()

	recordings := make(map[int64]*PlayerMission, len(profile.Recordings))
	for i := range profile.Recordings {
		recordings[profile.Recordings[i].OperationID] = &profile.Recordings[i]
	}
	for rows.Next() {
		var id int64
		var ordinal int
		var name string
		if err := rows.Scan(&id, &ordinal, &name); err != nil {
			return err
		}
		if m := recordings[id]; m != nil && ordinal > 0 {
			m.OtherNames = append(m.OtherNames, name)
		}
		if !profile.usedName(name) {
			profile.Aliases = append(profile.Aliases, name)
		}
	}
	return rows.Err()
}

// add folds one recording, newer ones first, into the profile.
func (p *PlayerProfile) add(m PlayerMission) {
	if p.Missions == 0 {
		p.UID = m.UID
		p.Name = m.Name
		p.LastPlayed = m.Date
	}
	p.FirstPlayed = m.Date
	p.Missions++
	p.Kills += m.Kills
	p.VehicleKills += m.VehicleKills
	p.TeamKills += m.TeamKills
	p.Deaths += m.Deaths
	if m.Side != "" {
		p.Sides[m.Side]++
	}
	p.Recordings = append(p.Recordings, m)
}

// usedName reports whether the profile already lists this name, as its name or
// an alias, in any case.
func (p *PlayerProfile) usedName(name string) bool {
	key := NameKey(name)
	if NameKey(p.Name) == key {
		return true
	}
	for _, alias := range p.Aliases {
		if NameKey(alias) == key {
			return true
		}
	}
	return false
}

// Summary describes every stored recording.
func (r *RepoOperation) Summary(ctx context.Context) (*OperationsSummary, error) {
	s := &OperationsSummary{}
	if err := r.db.QueryRowContext(ctx,
		`SELECT COUNT(*), COALESCE(MAX(player_count), 0), COALESCE(SUM(kill_count), 0) FROM operations`,
	).Scan(&s.Total, &s.MaxPlayers, &s.TotalKills); err != nil {
		return nil, err
	}
	var err error
	if s.Worlds, err = r.distinct(ctx, "world_name"); err != nil {
		return nil, err
	}
	if s.Tags, err = r.distinct(ctx, "tag"); err != nil {
		return nil, err
	}
	return s, nil
}

// distinct returns the distinct non-empty values of an operations column, sorted.
func (r *RepoOperation) distinct(ctx context.Context, column string) ([]string, error) {
	rows, err := r.db.QueryContext(ctx, `SELECT DISTINCT `+column+` FROM operations ORDER BY `+column)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	values := []string{}
	for rows.Next() {
		var v string
		if err := rows.Scan(&v); err != nil {
			return nil, err
		}
		if v != "" {
			values = append(values, v)
		}
	}
	return values, rows.Err()
}
