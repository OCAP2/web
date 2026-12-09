package server

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"sort"
	"strings"

	"github.com/go-fuego/fuego"
)

const (
	defaultLeaderboardLimit = 50
	maxLeaderboardLimit     = 100
)

var leaderboardSorts = map[string]bool{
	"name": true, "missions": true, "shots": true, "hits": true,
	"kills": true, "deaths": true, "teamHits": true, "teamKills": true,
	"vehicleKills": true, "accuracy": true, "killRate": true, "kd": true,
	"killsPerMission": true,
}

// PlayerLeaderboardParams controls the tag-filtered, sortable player ranking.
type PlayerLeaderboardParams struct {
	Query  string   `query:"q" description:"Search in-game names and aliases"`
	Tags   []string `query:"tag" description:"Exact recording tags, repeat to select multiple"`
	Sort   string   `query:"sort" description:"name, missions, shots, hits, kills, deaths, teamHits, teamKills, vehicleKills, accuracy, killRate, kd or killsPerMission"`
	Dir    string   `query:"dir" description:"asc or desc"`
	Limit  int      `query:"limit" description:"Players to return, at most 100; default 50"`
	Offset int      `query:"offset" description:"Number of matching players to skip"`
}

// PlayerLeaderboardEntry keeps the established player summary fields and
// adds ratios derived from the observations that are available for this player.
type PlayerLeaderboardEntry struct {
	PlayerSummary
	Accuracy        *float64 `json:"accuracy,omitempty"`
	KillRate        *float64 `json:"killRate,omitempty"`
	KD              *float64 `json:"kd,omitempty"`
	KillsPerMission *float64 `json:"killsPerMission,omitempty"`
}

type PlayerLeaderboardPage struct {
	Players           []PlayerLeaderboardEntry `json:"players"`
	Total             int                      `json:"total"`
	Recordings        int                      `json:"recordings"`
	IndexedRecordings int                      `json:"indexedRecordings"`
}

// PlayerLeaderboard returns the selected player page and the full result count.
func (h *Handler) GetPlayerLeaderboard(c fuego.Context[any, PlayerLeaderboardParams]) (*PlayerLeaderboardPage, error) {
	query := strings.TrimSpace(c.QueryParam("q"))
	sortBy := c.QueryParam("sort")
	if sortBy == "" {
		sortBy = "kills"
	}
	if !leaderboardSorts[sortBy] {
		return nil, badLeaderboardRequest("sort must be name, missions, shots, hits, kills, deaths, teamHits, teamKills, vehicleKills, accuracy, killRate, kd or killsPerMission")
	}
	dir := c.QueryParam("dir")
	if dir == "" {
		dir = "desc"
	}
	if dir != "asc" && dir != "desc" {
		return nil, badLeaderboardRequest("dir must be asc or desc")
	}
	limit, err := queryInt(c, "limit", maxLeaderboardLimit)
	if err != nil {
		return nil, badLeaderboardRequest(err.Error())
	}
	if limit == 0 {
		limit = defaultLeaderboardLimit
	}
	offset, err := queryInt(c, "offset", math.MaxInt32)
	if err != nil {
		return nil, badLeaderboardRequest(err.Error())
	}

	ctx := c.Context()
	tx, err := h.repoOperation.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	tags, unknownTag, err := normalizeLeaderboardTags(ctx, tx, c.QueryParamArr("tag"))
	if err != nil {
		return nil, err
	}
	page := &PlayerLeaderboardPage{Players: []PlayerLeaderboardEntry{}}
	if unknownTag {
		return page, nil
	}
	filter, args := leaderboardRecordingsFilter(tags)
	countArgs := append([]any{CurrentPlayerIndexRevision}, args...)
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(*), COUNT(CASE WHEN o.player_index_revision = ? THEN 1 END)
		FROM operations o WHERE `+filter, countArgs...).Scan(&page.Recordings, &page.IndexedRecordings); err != nil {
		return nil, err
	}
	players, err := playerLeaderboard(ctx, tx, query, filter, args)
	if err != nil {
		return nil, err
	}
	page.Total = len(players)
	if offset < page.Total {
		sortLeaderboard(players, sortBy, dir)
		page.Players = players[offset:min(offset+limit, page.Total)]
	}
	return page, nil
}

func badLeaderboardRequest(detail string) error {
	return fuego.BadRequestError{Err: fmt.Errorf("%s", detail), Detail: detail}
}

func normalizeLeaderboardTags(ctx context.Context, tx *sql.Tx, requested []string) ([]string, bool, error) {
	if len(requested) == 0 {
		return nil, false, nil
	}
	knownRows, err := tx.QueryContext(ctx,
		`SELECT DISTINCT tag FROM operations
		 WHERE conversion_status = ? AND TRIM(tag) != '' ORDER BY LOWER(tag), tag`,
		ConversionStatusCompleted)
	if err != nil {
		return nil, false, err
	}
	defer knownRows.Close()

	known := make(map[string][]string)
	for knownRows.Next() {
		var tag string
		if err := knownRows.Scan(&tag); err != nil {
			return nil, false, err
		}
		known[NameKey(tag)] = append(known[NameKey(tag)], strings.TrimSpace(tag))
	}
	if err := knownRows.Err(); err != nil {
		return nil, false, err
	}

	normalized := make([]string, 0, len(requested))
	seen := make(map[string]bool, len(requested))
	hasFilter := false
	for _, raw := range requested {
		key := NameKey(raw)
		if key == "" {
			continue
		}
		hasFilter = true
		for _, tag := range known[key] {
			if seen[tag] {
				continue
			}
			normalized = append(normalized, tag)
			seen[tag] = true
		}
	}
	return normalized, hasFilter && len(normalized) == 0, nil
}

func leaderboardRecordingsFilter(tags []string) (string, []any) {
	var filter strings.Builder
	filter.WriteString("o.conversion_status = ?")
	args := []any{ConversionStatusCompleted}
	if len(tags) > 0 {
		filter.WriteString(" AND TRIM(o.tag) IN (")
		for i, tag := range tags {
			if i > 0 {
				filter.WriteByte(',')
			}
			filter.WriteByte('?')
			args = append(args, tag)
		}
		filter.WriteByte(')')
	}
	return filter.String(), args
}

func playerLeaderboard(ctx context.Context, tx *sql.Tx, query, filter string, args []any) ([]PlayerLeaderboardEntry, error) {
	args = append(args, query, escapeLike(NameKey(query)))

	rows, err := tx.QueryContext(ctx, `
		WITH filtered AS (
			SELECT p.operation_id, p.player_key, p.player_uid, p.name, p.name_key,
				p.kills, p.deaths, p.team_kills, p.vehicle_kills, p.combat_json,
				o.date, o.id
			FROM operation_players p JOIN operations o ON o.id = p.operation_id
			WHERE `+filter+`
		), matched AS (
			SELECT DISTINCT f.player_key
			FROM filtered f
			WHERE ? = '' OR EXISTS (
				SELECT 1 FROM operation_player_names n
				WHERE n.operation_id = f.operation_id AND n.player_key = f.player_key
					AND n.name_key LIKE '%' || ? || '%' ESCAPE '\'
			)
		), totals AS (
			SELECT f.player_key, f.player_uid, f.name, f.name_key, f.date,
				COUNT(*) OVER player AS missions,
				SUM(f.kills) OVER player AS kills,
				SUM(f.deaths) OVER player AS deaths,
				SUM(f.team_kills) OVER player AS team_kills,
				SUM(f.vehicle_kills) OVER player AS vehicle_kills,
				COUNT(json_extract(f.combat_json, '$.hits')) OVER player AS combat_count,
				SUM(json_extract(f.combat_json, '$.shots')) OVER player AS shots,
				COUNT(json_extract(f.combat_json, '$.shots')) OVER player AS shot_count,
				COALESCE(SUM(CASE WHEN json_extract(f.combat_json, '$.shots') IS NOT NULL
					THEN json_extract(f.combat_json, '$.hits') ELSE 0 END) OVER player, 0) AS shot_hits,
				COALESCE(SUM(CASE WHEN json_extract(f.combat_json, '$.shots') IS NOT NULL
					THEN f.kills ELSE 0 END) OVER player, 0) AS shot_kills,
				COALESCE(SUM(json_extract(f.combat_json, '$.hits')) OVER player, 0) AS hits,
				COALESCE(SUM(json_extract(f.combat_json, '$.teamHits')) OVER player, 0) AS team_hits,
				ROW_NUMBER() OVER latest AS latest
			FROM filtered f JOIN matched m ON m.player_key = f.player_key
			WINDOW player AS (PARTITION BY f.player_key),
				latest AS (PARTITION BY f.player_key ORDER BY julianday(f.date) DESC, f.id DESC)
		)
			SELECT player_uid, name, missions, kills, deaths, date,
			team_kills, vehicle_kills, combat_count, shots, shot_count, shot_hits, shot_kills, hits, team_hits
		FROM totals WHERE latest = 1`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	players := []PlayerLeaderboardEntry{}
	for rows.Next() {
		var entry PlayerLeaderboardEntry
		var uid, name string
		var combatCount, shotCount int
		var shots, shotHits, shotKills sql.NullInt64
		var combat PlayerCombat
		if err := rows.Scan(&uid, &name, &entry.Missions, &entry.Kills, &entry.Deaths, &entry.LastPlayed,
			&entry.TeamKills, &entry.VehicleKills, &combatCount, &shots, &shotCount, &shotHits, &shotKills, &combat.Hits, &combat.TeamHits); err != nil {
			return nil, err
		}
		if combatCount > 0 {
			if shotCount > 0 && shots.Valid {
				count := int(shots.Int64)
				combat.Shots = &count
				entry.Accuracy = ratio(float64(shotHits.Int64), float64(count), 100)
				entry.KillRate = ratio(float64(shotKills.Int64), float64(count), 100)
			}
			entry.Combat = &combat
		}
		entry.KD = ratio(float64(entry.Kills), float64(entry.Deaths), 1)
		entry.KillsPerMission = ratio(float64(entry.Kills), float64(entry.Missions), 1)
		entry.PlayerSummary = PlayerSummary{UID: uid, Name: name, Missions: entry.Missions, Kills: entry.Kills,
			Deaths: entry.Deaths, LastPlayed: entry.LastPlayed, TeamKills: entry.TeamKills,
			VehicleKills: entry.VehicleKills, Combat: entry.Combat}
		players = append(players, entry)
	}
	return players, rows.Err()
}

func ratio(numerator, denominator, scale float64) *float64 {
	if denominator <= 0 {
		return nil
	}
	value := numerator / denominator * scale
	return &value
}

func sortLeaderboard(players []PlayerLeaderboardEntry, field, direction string) {
	sort.Slice(players, func(i, j int) bool {
		left, right := players[i], players[j]
		if field == "name" {
			if strings.ToLower(left.Name) != strings.ToLower(right.Name) {
				return compareString(left.Name, right.Name, direction)
			}
			return leaderboardTie(left, right)
		}
		leftValue, leftPresent := leaderboardValue(left, field)
		rightValue, rightPresent := leaderboardValue(right, field)
		if leftPresent != rightPresent {
			return leftPresent
		}
		if leftPresent && leftValue != rightValue {
			if direction == "asc" {
				return leftValue < rightValue
			}
			return leftValue > rightValue
		}
		if left.Missions != right.Missions {
			return left.Missions > right.Missions
		}
		return leaderboardTie(left, right)
	})
}

func leaderboardTie(left, right PlayerLeaderboardEntry) bool {
	if strings.ToLower(left.Name) != strings.ToLower(right.Name) {
		return strings.ToLower(left.Name) < strings.ToLower(right.Name)
	}
	if left.UID != right.UID {
		return left.UID < right.UID
	}
	if left.Name != right.Name {
		return left.Name < right.Name
	}
	return left.LastPlayed > right.LastPlayed
}

func compareString(left, right, direction string) bool {
	if direction == "asc" {
		return strings.ToLower(left) < strings.ToLower(right)
	}
	return strings.ToLower(left) > strings.ToLower(right)
}

func leaderboardValue(player PlayerLeaderboardEntry, field string) (float64, bool) {
	switch field {
	case "missions":
		return float64(player.Missions), true
	case "shots":
		if player.Combat != nil && player.Combat.Shots != nil {
			return float64(*player.Combat.Shots), true
		}
	case "hits":
		if player.Combat != nil {
			return float64(player.Combat.Hits), true
		}
	case "kills":
		return float64(player.Kills), true
	case "deaths":
		return float64(player.Deaths), true
	case "teamHits":
		if player.Combat != nil {
			return float64(player.Combat.TeamHits), true
		}
	case "teamKills":
		return float64(player.TeamKills), true
	case "vehicleKills":
		return float64(player.VehicleKills), true
	case "accuracy":
		return optionalRatio(player.Accuracy)
	case "killRate":
		return optionalRatio(player.KillRate)
	case "kd":
		return optionalRatio(player.KD)
	case "killsPerMission":
		return optionalRatio(player.KillsPerMission)
	}
	return 0, false
}

func optionalRatio(value *float64) (float64, bool) {
	if value == nil {
		return 0, false
	}
	return *value, true
}
