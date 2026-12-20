package server

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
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
	After  string   `query:"after" description:"nextCursor of the previous page, with the same filters and order: continues right after its last player, in the recordings the first page ranked"`
	Offset int      `query:"offset" description:"Number of matching players to skip, counted when the request runs; ignored with after"`
}

// PlayerLeaderboardEntry keeps the established player summary fields and
// adds ratios derived from the observations that are available for this player.
// KD is always present: kills per death, counting no deaths as one, as the
// player profile shows it.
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
	// NextCursor continues after the last player; empty on the last page.
	NextCursor string `json:"nextCursor,omitempty"`
}

// leaderboardCursor is the position after the last player of a page. Through
// is the newest recording the first page ranked: the later pages rank no newer
// one, so an upload between two pages moves nobody past the reader.
type leaderboardCursor struct {
	Through int64           `json:"through"`
	Sort    string          `json:"sort"`
	Dir     string          `json:"dir"`
	Last    leaderboardRank `json:"last"`
}

func (c leaderboardCursor) encode() string {
	data, _ := json.Marshal(c) // strings and finite numbers always encode
	return base64.RawURLEncoding.EncodeToString(data)
}

func decodeLeaderboardCursor(encoded, sortBy, dir string) (leaderboardCursor, error) {
	var cursor leaderboardCursor
	data, err := base64.RawURLEncoding.DecodeString(encoded)
	if err == nil {
		err = json.Unmarshal(data, &cursor)
	}
	if err == nil && (cursor.Sort != sortBy || cursor.Dir != dir) {
		err = errors.New("the page it follows was ordered differently")
	}
	if err != nil {
		return cursor, fmt.Errorf("%w: %w", ErrInvalidCursor, err)
	}
	return cursor, nil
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
	page, err := h.repoOperation.PlayerLeaderboard(c.Context(), leaderboardQuery{Query: query, Tags: c.QueryParamArr("tag"),
		Sort: sortBy, Dir: dir, Limit: limit, Offset: offset, After: c.QueryParam("after")})
	if errors.Is(err, ErrInvalidCursor) {
		return nil, badLeaderboardRequest("after is not a cursor this server returned for this order")
	}
	return page, err
}

// leaderboardQuery selects a page of the ranking. Sort and Dir are validated
// by the caller. After, a page's NextCursor, takes precedence over Offset.
type leaderboardQuery struct {
	Query         string
	Tags          []string
	Sort, Dir     string
	Limit, Offset int
	After         string
}

// PlayerLeaderboard ranks the players of completed recordings with one of the
// tags, or all of them, and returns the page q selects.
func (r *RepoOperation) PlayerLeaderboard(ctx context.Context, q leaderboardQuery) (*PlayerLeaderboardPage, error) {
	cursor := leaderboardCursor{Sort: q.Sort, Dir: q.Dir}
	if q.After != "" {
		var err error
		if cursor, err = decodeLeaderboardCursor(q.After, q.Sort, q.Dir); err != nil {
			return nil, err
		}
	}
	tx, err := r.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	page := &PlayerLeaderboardPage{Players: []PlayerLeaderboardEntry{}}
	if q.After == "" {
		if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(id), 0) FROM operations`).Scan(&cursor.Through); err != nil {
			return nil, err
		}
	}
	filter, args := leaderboardRecordingsFilter(q.Tags, cursor.Through)
	countArgs := append([]any{CurrentPlayerIndexRevision}, args...)
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(*), COUNT(CASE WHEN o.player_index_revision = ? AND o.player_index_incomplete = 0 THEN 1 END)
		FROM operations o WHERE `+filter, countArgs...).Scan(&page.Recordings, &page.IndexedRecordings); err != nil {
		return nil, err
	}
	if page.Recordings == 0 {
		return page, nil
	}
	players, err := playerLeaderboard(ctx, tx, q.Query, filter, args)
	if err != nil {
		return nil, err
	}
	page.Total = len(players)
	sortLeaderboard(players, q.Sort, q.Dir)
	start := min(q.Offset, page.Total)
	if q.After != "" {
		start = sort.Search(page.Total, func(i int) bool {
			return cursor.Last.before(rankOf(players[i], q.Sort), q.Sort, q.Dir)
		})
	}
	end := min(start+q.Limit, page.Total)
	page.Players = players[start:end]
	if start < end && end < page.Total {
		cursor.Last = rankOf(players[end-1], q.Sort)
		page.NextCursor = cursor.encode()
	}
	return page, nil
}

func badLeaderboardRequest(detail string) error {
	return fuego.BadRequestError{Err: fmt.Errorf("%s", detail), Detail: detail}
}

func leaderboardRecordingsFilter(tags []string, through int64) (string, []any) {
	filter := "o.conversion_status = ? AND o.id <= ?"
	args := []any{ConversionStatusCompleted, through}
	pinned := len(args)
	seen := make(map[string]bool, len(tags))
	for _, tag := range tags {
		key := NameKey(tag)
		if key != "" && !seen[key] {
			seen[key] = true
			args = append(args, key)
		}
	}
	if tagged := len(args) - pinned; tagged > 0 {
		filter += " AND ocap_fold(TRIM(o.tag)) IN (" + strings.Repeat("?,", tagged-1) + "?)"
	}
	return filter, args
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
		entry.KD = ratio(float64(entry.Kills), math.Max(float64(entry.Deaths), 1), 1)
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

// leaderboardRank is what places a player in the ranking by one field. Value
// is nil when the player has no observation of the field, which ranks last in
// both directions.
type leaderboardRank struct {
	Value      *float64 `json:"value,omitempty"`
	Missions   int      `json:"missions"`
	Name       string   `json:"name"`
	UID        string   `json:"uid,omitempty"`
	LastPlayed string   `json:"lastPlayed"`
}

func rankOf(player PlayerLeaderboardEntry, field string) leaderboardRank {
	rank := leaderboardRank{Missions: player.Missions, Name: player.Name, UID: player.UID, LastPlayed: player.LastPlayed}
	if value, ok := leaderboardValue(player, field); ok {
		rank.Value = &value
	}
	return rank
}

func sortLeaderboard(players []PlayerLeaderboardEntry, field, direction string) {
	sort.Slice(players, func(i, j int) bool {
		return rankOf(players[i], field).before(rankOf(players[j], field), field, direction)
	})
}

// before reports whether left ranks ahead of right.
func (left leaderboardRank) before(right leaderboardRank, field, direction string) bool {
	if field == "name" {
		if strings.ToLower(left.Name) != strings.ToLower(right.Name) {
			return compareString(left.Name, right.Name, direction)
		}
		return leaderboardTie(left, right)
	}
	if (left.Value != nil) != (right.Value != nil) {
		return left.Value != nil
	}
	if left.Value != nil && *left.Value != *right.Value {
		if direction == "asc" {
			return *left.Value < *right.Value
		}
		return *left.Value > *right.Value
	}
	if left.Missions != right.Missions {
		return left.Missions > right.Missions
	}
	return leaderboardTie(left, right)
}

func leaderboardTie(left, right leaderboardRank) bool {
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
