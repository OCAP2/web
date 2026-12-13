package conversion

import (
	"math"
	"sort"
	"strings"

	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
)

// creditedPlayer is the player credited with what a unit did at frame: its
// owner, unless the recording shows no player controlled the unit then, as
// for AI fire before a player took over the slot.
func creditedPlayer(owners map[uint32]*server.OperationPlayer, control storage.PlayerControl, entityID, frame uint32) *server.OperationPlayer {
	player := owners[entityID]
	if player == nil {
		return nil
	}
	if controlled, known := control.At(entityID, frame); known && !controlled {
		return nil
	}
	return player
}

// addPlayerCombat derives combat observations without replacing indexed kill
// counts. Event ownership is limited to credited player units under player
// control when they acted, which for a projectile hit is when it was fired;
// unknown sides never produce a team-hit credit. Event-frame sides take
// precedence over spawn sides when available.
func addPlayerCombat(manifest *storage.Manifest, owners map[uint32]*server.OperationPlayer, unitSide map[uint32]string, telemetry storage.PlayerTelemetry) {
	if manifest == nil {
		return
	}
	eventSides := telemetry.EventSides
	countedUnits := make(map[uint32]bool)
	for _, entity := range manifest.Entities {
		player := owners[entity.ID]
		if player == nil || entity.Type != "unit" {
			continue
		}
		if !entity.HasFramesFired || countedUnits[entity.ID] {
			continue
		}
		countedUnits[entity.ID] = true
		// A fire log measures the unit's shots, even none; the player's are
		// those fired under player control.
		shots := 0
		for _, fired := range entity.FramesFired {
			if creditedPlayer(owners, telemetry.Control, entity.ID, fired.FrameNum) != nil {
				shots++
			}
		}
		addShots(observedCombat(player), shots)
	}

	for _, event := range manifest.Events {
		player := creditedPlayer(owners, telemetry.Control, event.SourceID, event.ActorFrame())
		if player == nil {
			continue
		}
		switch event.Type {
		case "projectile":
			if !event.ProjectileHasFireLine {
				addShots(observedCombat(player), 1)
			}
		case "hit":
			if event.SourceID == event.TargetID {
				continue
			}
			combat := observedCombat(player)
			combat.Hits++
			if sameKnownSideAtFrame(unitSide, eventSides, event.SourceID, event.TargetID, event.FrameNum) {
				combat.TeamHits++
			}
		case "killed":
			distance := float64(event.Distance)
			if event.SourceID == event.TargetID || !validDistance(distance) {
				continue
			}
			combat := observedCombat(player)
			if combat.LongestKillDistance == nil || distance > *combat.LongestKillDistance {
				combat.LongestKillDistance = &distance
			}
		}
	}
}

func observedCombat(player *server.OperationPlayer) *server.PlayerCombat {
	if player.Combat == nil {
		player.Combat = &server.PlayerCombat{}
	}
	return player.Combat
}

func addShots(combat *server.PlayerCombat, count int) {
	if combat.Shots == nil {
		combat.Shots = new(int)
	}
	*combat.Shots += count
}

// buildIndexedMissionStatistics folds event and vehicle-definition records into
// stable, name-sorted values for the mission's statistics endpoint.
func buildIndexedMissionStatistics(manifest *storage.Manifest, ownerSets ...map[uint32]*server.OperationPlayer) server.IndexedMissionStatistics {
	return buildIndexedMissionStatisticsWithTelemetry(manifest, storage.PlayerTelemetry{}, ownerSets...)
}

// buildIndexedMissionStatisticsWithTelemetry credits a player in a weapon's
// breakdown only for what their unit did under player control, judged for a
// projectile hit when it was fired. The weapon's own totals count every event.
func buildIndexedMissionStatisticsWithTelemetry(manifest *storage.Manifest, telemetry storage.PlayerTelemetry, ownerSets ...map[uint32]*server.OperationPlayer) server.IndexedMissionStatistics {
	eventSides := telemetry.EventSides
	var owners map[uint32]*server.OperationPlayer
	if len(ownerSets) > 0 {
		owners = ownerSets[0]
	}
	weaponByName := make(map[string]*server.IndexedWeapon)
	weaponPlayers := make(map[string]map[*server.OperationPlayer]*server.IndexedWeaponPlayer)
	assetCounts := make(map[[2]string]*server.StatisticsAsset)
	if manifest == nil {
		return server.IndexedMissionStatistics{Weapons: []server.IndexedWeapon{}, Assets: []server.StatisticsAsset{}}
	}
	unitSides := make(map[uint32]string, len(manifest.Entities))
	for _, entity := range manifest.Entities {
		if entity.Type == "unit" {
			unitSides[entity.ID] = normalizedSide(entity.Side)
		}
	}
	for _, event := range manifest.Events {
		if event.Type != "hit" && event.Type != "killed" {
			continue
		}
		name := strings.TrimSpace(event.Weapon)
		if name == "" {
			continue
		}
		weaponKey := server.NameKey(name)
		weapon := weaponByName[weaponKey]
		if weapon == nil {
			weapon = &server.IndexedWeapon{Name: name}
			weaponByName[weaponKey] = weapon
		} else if name < weapon.Name {
			weapon.Name = name
		}
		var shooter *server.OperationPlayer
		if event.SourceID != event.TargetID {
			shooter = creditedPlayer(owners, telemetry.Control, event.SourceID, event.ActorFrame())
		}
		if event.Type == "hit" {
			weapon.Hits++
			if shooter != nil {
				addWeaponPlayer(weaponPlayers, weaponKey, shooter).Hits++
			}
			if event.SourceID != event.TargetID && sameKnownSideAtFrame(unitSides, eventSides, event.SourceID, event.TargetID, event.FrameNum) {
				weapon.TeamHits++
				if shooter != nil {
					addWeaponPlayer(weaponPlayers, weaponKey, shooter).TeamHits++
				}
			}
			if validDistance(float64(event.Distance)) {
				weapon.HitDistanceCount++
				weapon.HitDistanceTotal += float64(event.Distance)
			}
		} else {
			weapon.Kills++
			isTeamKill := event.SourceID != event.TargetID && sameKnownSideAtFrame(unitSides, eventSides, event.SourceID, event.TargetID, event.FrameNum)
			if isTeamKill {
				weapon.TeamKills++
			}
			if shooter != nil {
				weaponPlayer := addWeaponPlayer(weaponPlayers, weaponKey, shooter)
				weaponPlayer.Kills++
				if isTeamKill {
					weaponPlayer.TeamKills++
				}
			}
			if validDistance(float64(event.Distance)) {
				weapon.KillDistanceCount++
				weapon.KillDistanceTotal += float64(event.Distance)
			}
		}
	}
	for _, entity := range manifest.Entities {
		if entity.Type == "unit" || (entity.Type != "vehicle" && entity.VehicleClass == "") || placeholderName(entity.Name) {
			continue
		}
		name := strings.TrimSpace(entity.Name)
		className := strings.TrimSpace(entity.VehicleClass)
		key := [2]string{name, className}
		asset := assetCounts[key]
		if asset == nil {
			asset = &server.StatisticsAsset{Name: name, ClassName: className}
			assetCounts[key] = asset
		}
		asset.Count++
	}

	result := server.IndexedMissionStatistics{Weapons: make([]server.IndexedWeapon, 0, len(weaponByName)), Assets: make([]server.StatisticsAsset, 0, len(assetCounts))}
	for weaponKey, weapon := range weaponByName {
		for _, player := range weaponPlayers[weaponKey] {
			weapon.Players = append(weapon.Players, *player)
		}
		sort.Slice(weapon.Players, func(i, j int) bool {
			if weapon.Players[i].Name != weapon.Players[j].Name {
				return weapon.Players[i].Name < weapon.Players[j].Name
			}
			return weapon.Players[i].PlayerKey < weapon.Players[j].PlayerKey
		})
		result.Weapons = append(result.Weapons, *weapon)
	}
	sort.Slice(result.Weapons, func(i, j int) bool { return result.Weapons[i].Name < result.Weapons[j].Name })
	for _, asset := range assetCounts {
		result.Assets = append(result.Assets, *asset)
	}
	sort.Slice(result.Assets, func(i, j int) bool {
		if result.Assets[i].Name == result.Assets[j].Name {
			return result.Assets[i].ClassName < result.Assets[j].ClassName
		}
		return result.Assets[i].Name < result.Assets[j].Name
	})
	return result
}

func addWeaponPlayer(players map[string]map[*server.OperationPlayer]*server.IndexedWeaponPlayer, weapon string, player *server.OperationPlayer) *server.IndexedWeaponPlayer {
	byPlayer := players[weapon]
	if byPlayer == nil {
		byPlayer = make(map[*server.OperationPlayer]*server.IndexedWeaponPlayer)
		players[weapon] = byPlayer
	}
	item := byPlayer[player]
	if item == nil {
		item = &server.IndexedWeaponPlayer{
			Name:      strings.TrimSpace(player.Name),
			PlayerKey: server.PlayerKey(player.UID, player.Name),
		}
		byPlayer[player] = item
	}
	return item
}

func sideAtFrame(unitSides map[uint32]string, eventSides storage.EventSides, entityID, frameNum uint32) string {
	if atFrame := eventSides[frameNum]; atFrame != nil {
		if side := normalizedSide(atFrame[entityID]); side != "" {
			return side
		}
	}
	return normalizedSide(unitSides[entityID])
}

func sameKnownSideAtFrame(unitSides map[uint32]string, eventSides storage.EventSides, sourceID, targetID, frameNum uint32) bool {
	if _, sourceExists := unitSides[sourceID]; !sourceExists {
		return false
	}
	if _, targetExists := unitSides[targetID]; !targetExists {
		return false
	}
	source := sideAtFrame(unitSides, eventSides, sourceID, frameNum)
	target := sideAtFrame(unitSides, eventSides, targetID, frameNum)
	return source != "" && source == target
}

func validDistance(distance float64) bool {
	// Both stored formats also use zero when a distance was not supplied.
	return distance > 0 && !math.IsInf(distance, 0)
}

func normalizedSide(side string) string {
	side = strings.ToUpper(strings.TrimSpace(side))
	switch side {
	case "WEST", "EAST", "GUER", "CIV":
		return side
	default:
		return ""
	}
}

func placeholderName(name string) bool {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "", "unknown", "unnamed", "<unknown>", "unknown vehicle", "vehicle":
		return true
	default:
		return false
	}
}
