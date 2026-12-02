package server

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"strings"
)

// CurrentPlayerIndexRevision is stored on each operation when its players were
// last indexed. Bump it when the indexed fields change so every completed
// recording is indexed again once.
const CurrentPlayerIndexRevision = 1

// OperationPlayer is one player's part in one recording. A player is
// identified by Steam UID when the recording has one and by in-game name
// otherwise (see PlayerKey): recordings from addons that sent no UID have
// none, and converted v1 protobuf without its JSON source keeps none.
type OperationPlayer struct {
	UID  string `json:"uid,omitempty"`
	Name string `json:"name"`
	// OtherNames are the other names the player used in the recording, as
	// a player with a Steam UID can.
	OtherNames   []string `json:"otherNames,omitempty"`
	Side         string   `json:"side"`
	Role         string   `json:"role"`
	Group        string   `json:"group"`
	Kills        int      `json:"kills"`
	VehicleKills int      `json:"vehicleKills"`
	TeamKills    int      `json:"teamKills"`
	Deaths       int      `json:"deaths"`
}

// PlayerSummary is one player in a search result. UID is empty for a player
// identified by name; Name is the one used in their latest recording.
type PlayerSummary struct {
	UID        string `json:"uid,omitempty"`
	Name       string `json:"name"`
	Missions   int    `json:"missions"`
	Kills      int    `json:"kills"`
	Deaths     int    `json:"deaths"`
	LastPlayed string `json:"lastPlayed"`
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

// PlayerProfile is a player's record across every indexed recording, newest
// recording first. Name is the one used in the latest recording; a player
// identified by Steam UID may have played under other names, in Aliases.
type PlayerProfile struct {
	UID          string          `json:"uid,omitempty"`
	Name         string          `json:"name"`
	Aliases      []string        `json:"aliases"`
	Missions     int             `json:"missions"`
	Kills        int             `json:"kills"`
	VehicleKills int             `json:"vehicleKills"`
	TeamKills    int             `json:"teamKills"`
	Deaths       int             `json:"deaths"`
	FirstPlayed  string          `json:"firstPlayed"`
	LastPlayed   string          `json:"lastPlayed"`
	Sides        map[string]int  `json:"sides"`
	Recordings   []PlayerMission `json:"recordings"`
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
	for _, table := range []string{"operation_players", "operation_player_names"} {
		if _, err := db.ExecContext(ctx, `DELETE FROM `+table+` WHERE operation_id `+condition, args...); err != nil {
			return err
		}
	}
	return nil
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

// ReplaceOperationPlayers replaces the player index rows of an operation and
// marks it indexed at CurrentPlayerIndexRevision. It returns ErrNotFound, and
// writes nothing, when the operation is gone: a job that read a recording
// before it was deleted or replaced, which gives the new one another id, must
// not leave its players searchable.
func (r *RepoOperation) ReplaceOperationPlayers(ctx context.Context, id int64, players []OperationPlayer) error {
	tx, err := dbBegin(r.db)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	// Marking first takes the write lock, so the operation cannot be deleted
	// before this commits, and tells whether it is still there.
	var live int64
	err = tx.QueryRowContext(ctx,
		`UPDATE operations SET player_index_revision = ? WHERE id = ? RETURNING id`, CurrentPlayerIndexRevision, id,
	).Scan(&live)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if err := deletePlayerIndex(ctx, tx, `= ?`, id); err != nil {
		return err
	}
	for _, p := range players {
		key := PlayerKey(p.UID, p.Name)
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO operation_players
				(operation_id, player_key, player_uid, name_key, name, side, role, group_name,
				 kills, vehicle_kills, team_kills, deaths)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id, key, strings.TrimSpace(p.UID), NameKey(p.Name), p.Name, p.Side, p.Role, p.Group,
			p.Kills, p.VehicleKills, p.TeamKills, p.Deaths); err != nil {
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

// SelectPlayerIndexBackfill returns completed operations whose players were
// never indexed, or were indexed by an older revision.
func (r *RepoOperation) SelectPlayerIndexBackfill(ctx context.Context) ([]Operation, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT `+operationColumns+`
		 FROM operations
		 WHERE conversion_status = 'completed' AND player_index_revision < ?
		 ORDER BY id ASC`, CurrentPlayerIndexRevision)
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
		SELECT player_uid, name, missions, kills, deaths, date
		FROM (
			SELECT p.player_key, p.player_uid, p.name, p.name_key, o.date,
				ROW_NUMBER() OVER latest AS recency,
				COUNT(*) OVER player AS missions,
				SUM(p.kills) OVER player AS kills,
				SUM(p.deaths) OVER player AS deaths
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
		if err := rows.Scan(&p.UID, &p.Name, &p.Missions, &p.Kills, &p.Deaths, &p.LastPlayed); err != nil {
			return nil, err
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
	rows, err := r.db.QueryContext(ctx, `
		SELECT o.id, o.mission_name, o.world_name, o.date, o.tag, o.filename, o.mission_duration,
			p.player_uid, p.name, p.side, p.role, p.group_name, p.kills, p.vehicle_kills, p.team_kills, p.deaths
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
		var m PlayerMission
		if err := rows.Scan(&m.OperationID, &m.MissionName, &m.WorldName, &m.Date, &m.Tag, &m.Filename, &m.MissionDuration,
			&m.UID, &m.Name, &m.Side, &m.Role, &m.Group, &m.Kills, &m.VehicleKills, &m.TeamKills, &m.Deaths); err != nil {
			return nil, err
		}
		profile.add(m)
	}
	err = rows.Err()
	if err == nil && profile.Missions == 0 {
		err = ErrNotFound
	}
	if err == nil {
		err = r.addPlayerNames(ctx, key, profile)
	}
	if err != nil {
		return nil, err
	}
	return profile, nil
}

// addPlayerNames adds the names the player used besides each recording's
// first: to that recording, and across recordings, newest first, as aliases.
func (r *RepoOperation) addPlayerNames(ctx context.Context, key string, profile *PlayerProfile) error {
	rows, err := r.db.QueryContext(ctx, `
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
