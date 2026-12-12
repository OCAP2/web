package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"
)

// ArchiveStatistics contains aggregate counters and ranked dimensions for all
// completed recordings in the repository.
type ArchiveStatistics struct {
	Recordings        int                `json:"recordings"`
	IndexedRecordings int                `json:"indexedRecordings"`
	PlayerRecordings  int                `json:"playerRecordings"`
	Players           int                `json:"players"`
	Appearances       int                `json:"appearances"`
	CombatRecordings  int                `json:"combatRecordings"`
	ShotRecordings    int                `json:"shotRecordings"`
	Shots             int                `json:"shots"`
	Hits              int                `json:"hits"`
	Kills             int                `json:"kills"`
	Deaths            int                `json:"deaths"`
	TeamHits          int                `json:"teamHits"`
	TeamKills         int                `json:"teamKills"`
	MedicalRecordings int                `json:"medicalRecordings"`
	Incapacitations   int                `json:"incapacitations"`
	DurationSeconds   float64            `json:"durationSeconds"`
	Maps              []StatisticsCount  `json:"maps"`
	Roles             []StatisticsCount  `json:"roles"`
	Groups            []StatisticsCount  `json:"groups"`
	Authors           []StatisticsCount  `json:"authors"`
	Months            []StatisticsCount  `json:"months"`
	Assets            []StatisticsAsset  `json:"assets"`
	Weapons           []StatisticsWeapon `json:"weapons"`
}

type StatisticsCount struct {
	Name  string `json:"name"`
	Count int    `json:"count"`
}

type StatisticsAsset struct {
	Name      string `json:"name"`
	ClassName string `json:"className"`
	Count     int    `json:"count"`
}

type StatisticsWeapon struct {
	Name                string                `json:"name"`
	Hits                int                   `json:"hits"`
	Kills               int                   `json:"kills"`
	TeamHits            int                   `json:"teamHits"`
	TeamKills           int                   `json:"teamKills"`
	AverageHitDistance  *float64              `json:"averageHitDistance,omitempty"`
	AverageKillDistance *float64              `json:"averageKillDistance,omitempty"`
	Players             []IndexedWeaponPlayer `json:"players,omitempty"`
}

type MissionStatistics struct {
	OperationID     int64              `json:"operationId"`
	MissionName     string             `json:"missionName"`
	WorldName       string             `json:"worldName"`
	Date            string             `json:"date"`
	Tag             string             `json:"tag"`
	Filename        string             `json:"filename"`
	Author          string             `json:"author,omitempty"`
	MissionDuration float64            `json:"missionDuration"`
	IndexReady      bool               `json:"indexReady"`
	PlaybackReady   bool               `json:"playbackReady"`
	Players         []PlayerMission    `json:"players"`
	Weapons         []StatisticsWeapon `json:"weapons"`
	Assets          []StatisticsAsset  `json:"assets"`
}

type countAccumulator struct {
	name  string
	count int
}

type weaponAccumulator struct {
	name              string
	hits, kills       int
	teamHits          int
	teamKills         int
	hitDistanceCount  int
	killDistanceCount int
	hitDistanceTotal  float64
	killDistanceTotal float64
}

type assetAccumulator struct {
	name, className string
	count           int
}

type archiveOperation struct {
	id         int64
	world      string
	date       string
	author     string
	duration   float64
	statistics string
	revision   int
}

// ArchiveStatistics returns archive-wide totals and ranked dimensions. All
// queries share a read transaction so counters and rankings describe one
// consistent view while conversion workers update indexes.
func (r *RepoOperation) ArchiveStatistics(ctx context.Context) (*ArchiveStatistics, error) {
	tx, err := r.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	result := &ArchiveStatistics{
		Maps: []StatisticsCount{}, Roles: []StatisticsCount{}, Groups: []StatisticsCount{},
		Authors: []StatisticsCount{}, Months: []StatisticsCount{}, Assets: []StatisticsAsset{},
		Weapons: []StatisticsWeapon{},
	}
	counts := map[string]map[string]*countAccumulator{
		"maps": {}, "authors": {}, "months": {}, "roles": {}, "groups": {},
	}
	assets := map[string]*assetAccumulator{}
	weapons := map[string]*weaponAccumulator{}
	players := map[string]struct{}{}
	playerOps := map[int64]struct{}{}
	medicalOps := map[int64]struct{}{}
	combatOps := map[int64]struct{}{}
	shotOps := map[int64]struct{}{}

	rows, err := tx.QueryContext(ctx, `
		SELECT id, world_name, date, mission_duration, mission_author, statistics_json,
		       CASE WHEN player_index_incomplete = 0 THEN player_index_revision ELSE 0 END
		FROM operations WHERE conversion_status = ? ORDER BY id`, ConversionStatusCompleted)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var op archiveOperation
		if err := rows.Scan(&op.id, &op.world, &op.date, &op.duration, &op.author, &op.statistics, &op.revision); err != nil {
			return nil, err
		}
		result.Recordings++
		if op.revision == CurrentPlayerIndexRevision {
			result.IndexedRecordings++
		}
		result.DurationSeconds += finiteDuration(op.duration)
		addStatisticsCount(counts["maps"], op.world, 1)
		addStatisticsCount(counts["authors"], op.author, 1)
		if month := statisticsMonth(op.date); month != "" {
			addStatisticsCount(counts["months"], month, 1)
		}
		var indexed IndexedMissionStatistics
		if err := json.Unmarshal([]byte(op.statistics), &indexed); err != nil {
			return nil, fmt.Errorf("decode statistics for operation %d: %w", op.id, err)
		}
		mergeIndexedStatistics(weapons, assets, indexed)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	playerRows, err := tx.QueryContext(ctx, `
		SELECT p.operation_id, p.player_key, p.role, p.group_name, p.kills, p.team_kills, p.deaths,
			p.medical_samples, p.incapacitations, p.combat_json
		FROM operation_players p JOIN operations o ON o.id = p.operation_id
		WHERE o.conversion_status = ? ORDER BY o.id, p.role, p.group_name, p.player_key`, ConversionStatusCompleted)
	if err != nil {
		return nil, err
	}
	defer playerRows.Close()
	for playerRows.Next() {
		var opID int64
		var key, role, group string
		var kills, teamKills, deaths, medicalSamples, incapacitations int
		var combatData []byte
		if err := playerRows.Scan(&opID, &key, &role, &group, &kills, &teamKills, &deaths,
			&medicalSamples, &incapacitations, &combatData); err != nil {
			return nil, err
		}
		players[key] = struct{}{}
		playerOps[opID] = struct{}{}
		result.Appearances++
		result.Kills += kills
		result.TeamKills += teamKills
		result.Deaths += deaths
		addStatisticsCount(counts["roles"], role, 1)
		addStatisticsCount(counts["groups"], group, 1)
		if medicalSamples > 0 {
			medicalOps[opID] = struct{}{}
		}
		result.Incapacitations += incapacitations
		if len(combatData) > 0 {
			combat, err := decodePlayerCombat(combatData)
			if err != nil {
				return nil, fmt.Errorf("decode combat stats for operation %d: %w", opID, err)
			}
			if combat != nil {
				combatOps[opID] = struct{}{}
				if combat.Shots != nil {
					result.Shots += *combat.Shots
					shotOps[opID] = struct{}{}
				}
				result.Hits += combat.Hits
				result.TeamHits += combat.TeamHits
			}
		}
	}
	if err := playerRows.Err(); err != nil {
		return nil, err
	}
	result.Players = len(players)
	result.PlayerRecordings = len(playerOps)
	result.CombatRecordings = len(combatOps)
	result.ShotRecordings = len(shotOps)
	result.MedicalRecordings = len(medicalOps)
	result.Maps = sortedStatisticsCounts(counts["maps"], true)
	result.Authors = sortedStatisticsCounts(counts["authors"], true)
	result.Months = sortedStatisticsCounts(counts["months"], false)
	result.Roles = sortedStatisticsCounts(counts["roles"], true)
	result.Groups = sortedStatisticsCounts(counts["groups"], true)
	result.Assets = sortedStatisticsAssets(assets)
	result.Weapons = sortedStatisticsWeapons(weapons)
	return result, nil
}

// MissionStatistics returns the indexed summary for one operation together
// with its player rows from the same SQLite snapshot.
func (r *RepoOperation) MissionStatistics(ctx context.Context, id int64) (*MissionStatistics, error) {
	tx, err := r.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	result := &MissionStatistics{Players: []PlayerMission{}, Weapons: []StatisticsWeapon{}, Assets: []StatisticsAsset{}}
	var statistics, status string
	var revision int
	err = tx.QueryRowContext(ctx, `
		SELECT id, mission_name, world_name, date, tag, filename, mission_author, mission_duration,
		       statistics_json, conversion_status, CASE WHEN player_index_incomplete = 0 THEN player_index_revision ELSE 0 END
		FROM operations WHERE id = ?`, id).Scan(
		&result.OperationID, &result.MissionName, &result.WorldName, &result.Date, &result.Tag, &result.Filename,
		&result.Author, &result.MissionDuration, &statistics, &status, &revision)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	result.MissionDuration = finiteDuration(result.MissionDuration)
	result.IndexReady = status == ConversionStatusCompleted && revision == CurrentPlayerIndexRevision
	result.PlaybackReady = status == ConversionStatusCompleted

	var indexed IndexedMissionStatistics
	if err := json.Unmarshal([]byte(statistics), &indexed); err != nil {
		return nil, fmt.Errorf("decode statistics for operation %d: %w", id, err)
	}
	weaponMap := map[string]*weaponAccumulator{}
	assetMap := map[string]*assetAccumulator{}
	mergeIndexedStatistics(weaponMap, assetMap, indexed)
	result.Weapons = sortedStatisticsWeapons(weaponMap)
	shooters := make(map[string][]IndexedWeaponPlayer, len(indexed.Weapons))
	for _, weapon := range indexed.Weapons {
		key := NameKey(weapon.Name)
		shooters[key] = append(shooters[key], weapon.Players...)
	}
	for i := range result.Weapons {
		result.Weapons[i].Players = shooters[NameKey(result.Weapons[i].Name)]
	}
	result.Assets = sortedStatisticsAssets(assetMap)

	rows, err := tx.QueryContext(ctx, `
		SELECT `+playerMissionColumns+`
		FROM operation_players p JOIN operations o ON o.id = p.operation_id
		WHERE p.operation_id = ? ORDER BY p.name_key, p.player_key`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		player, err := scanPlayerMission(rows)
		if err != nil {
			return nil, err
		}
		result.Players = append(result.Players, player)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return result, nil
}

func finiteDuration(duration float64) float64 {
	if math.IsNaN(duration) || math.IsInf(duration, 0) || duration < 0 {
		return 0
	}
	return duration
}

func mergeIndexedStatistics(weapons map[string]*weaponAccumulator, assets map[string]*assetAccumulator, indexed IndexedMissionStatistics) {
	for _, weapon := range indexed.Weapons {
		key := strings.ToLower(strings.TrimSpace(weapon.Name))
		if key == "" {
			continue
		}
		acc := weapons[key]
		if acc == nil {
			acc = &weaponAccumulator{name: strings.TrimSpace(weapon.Name)}
			weapons[key] = acc
		}
		acc.hits += weapon.Hits
		acc.kills += weapon.Kills
		acc.teamHits += weapon.TeamHits
		acc.teamKills += weapon.TeamKills
		acc.hitDistanceCount += weapon.HitDistanceCount
		acc.killDistanceCount += weapon.KillDistanceCount
		acc.hitDistanceTotal += weapon.HitDistanceTotal
		acc.killDistanceTotal += weapon.KillDistanceTotal
	}
	for _, asset := range indexed.Assets {
		name := strings.TrimSpace(asset.Name)
		className := strings.TrimSpace(asset.ClassName)
		if name == "" && className == "" {
			continue
		}
		key := strings.ToLower(name) + "\x00" + strings.ToLower(className)
		acc := assets[key]
		if acc == nil {
			acc = &assetAccumulator{name: name, className: className}
			assets[key] = acc
		}
		acc.count += asset.Count
	}
}

func addStatisticsCount(counts map[string]*countAccumulator, name string, n int) {
	name = strings.TrimSpace(name)
	if name == "" {
		return
	}
	key := strings.ToLower(name)
	if counts[key] == nil {
		counts[key] = &countAccumulator{name: name}
	}
	counts[key].count += n
}

func sortedStatisticsCounts(counts map[string]*countAccumulator, rankByCount bool) []StatisticsCount {
	result := make([]StatisticsCount, 0, len(counts))
	for _, item := range counts {
		result = append(result, StatisticsCount{Name: item.name, Count: item.count})
	}
	sort.Slice(result, func(i, j int) bool {
		if rankByCount && result[i].Count != result[j].Count {
			return result[i].Count > result[j].Count
		}
		return strings.ToLower(result[i].Name) < strings.ToLower(result[j].Name)
	})
	return result
}

func sortedStatisticsAssets(assets map[string]*assetAccumulator) []StatisticsAsset {
	result := make([]StatisticsAsset, 0, len(assets))
	for _, asset := range assets {
		result = append(result, StatisticsAsset{Name: asset.name, ClassName: asset.className, Count: asset.count})
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].Count != result[j].Count {
			return result[i].Count > result[j].Count
		}
		if strings.ToLower(result[i].Name) != strings.ToLower(result[j].Name) {
			return strings.ToLower(result[i].Name) < strings.ToLower(result[j].Name)
		}
		return strings.ToLower(result[i].ClassName) < strings.ToLower(result[j].ClassName)
	})
	return result
}

func sortedStatisticsWeapons(weapons map[string]*weaponAccumulator) []StatisticsWeapon {
	result := make([]StatisticsWeapon, 0, len(weapons))
	for _, weapon := range weapons {
		item := StatisticsWeapon{
			Name: weapon.name, Hits: weapon.hits, Kills: weapon.kills,
			TeamHits: weapon.teamHits, TeamKills: weapon.teamKills,
		}
		if weapon.hitDistanceCount > 0 {
			average := weapon.hitDistanceTotal / float64(weapon.hitDistanceCount)
			item.AverageHitDistance = &average
		}
		if weapon.killDistanceCount > 0 {
			average := weapon.killDistanceTotal / float64(weapon.killDistanceCount)
			item.AverageKillDistance = &average
		}
		result = append(result, item)
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].Kills != result[j].Kills {
			return result[i].Kills > result[j].Kills
		}
		if result[i].Hits != result[j].Hits {
			return result[i].Hits > result[j].Hits
		}
		return strings.ToLower(result[i].Name) < strings.ToLower(result[j].Name)
	})
	return result
}

func statisticsMonth(value string) string {
	value = strings.TrimSpace(value)
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02 15:04:05", "2006-01-02", "2006-01"} {
		if parsed, err := time.Parse(layout, value); err == nil {
			return parsed.Format("2006-01")
		}
	}
	return ""
}
