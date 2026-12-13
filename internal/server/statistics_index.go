package server

// PlayerCombat holds events attributable to a player's unit in one recording.
// Shots is only present when the producer supplied observable firing data.
type PlayerCombat struct {
	Shots               *int     `json:"shots,omitempty"`
	Hits                int      `json:"hits"`
	TeamHits            int      `json:"teamHits"`
	LongestKillDistance *float64 `json:"longestKillDistance,omitempty"`
}

// PlayerParticipation holds recorded slot lifetime and sampled movement,
// independently of combat observations.
type PlayerParticipation struct {
	PlayTimeSeconds        *float64 `json:"playTimeSeconds,omitempty"`
	DistanceTraveledMeters *float64 `json:"distanceTraveledMeters,omitempty"`
	Commander              bool     `json:"commander,omitempty"`
}

// IndexedWeapon retains the measured sample counts so archive distance
// averages weight individual events instead of averaging mission averages.
type IndexedWeapon struct {
	Name              string                `json:"name"`
	Hits              int                   `json:"hits"`
	Kills             int                   `json:"kills"`
	TeamHits          int                   `json:"teamHits,omitempty"`
	TeamKills         int                   `json:"teamKills,omitempty"`
	Players           []IndexedWeaponPlayer `json:"players,omitempty"`
	HitDistanceCount  int                   `json:"hitDistanceCount"`
	KillDistanceCount int                   `json:"killDistanceCount"`
	HitDistanceTotal  float64               `json:"hitDistanceTotal"`
	KillDistanceTotal float64               `json:"killDistanceTotal"`
}

// IndexedWeaponPlayer counts events attributed to one in-game name.
type IndexedWeaponPlayer struct {
	Name      string `json:"name"`
	Hits      int    `json:"hits"`
	Kills     int    `json:"kills"`
	TeamHits  int    `json:"teamHits,omitempty"`
	TeamKills int    `json:"teamKills,omitempty"`
	PlayerKey string `json:"-"`
}

// IndexedMissionStatistics is written atomically with the player index.
type IndexedMissionStatistics struct {
	Weapons []IndexedWeapon   `json:"weapons,omitempty"`
	Assets  []StatisticsAsset `json:"assets,omitempty"`
}
