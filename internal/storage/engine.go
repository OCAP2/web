// server/storage/engine.go
package storage

import (
	"context"
)

// Manifest contains mission metadata loaded at playback start
type Manifest struct {
	Version          uint32      `json:"version"`
	WorldName        string      `json:"worldName"`
	MissionName      string      `json:"missionName"`
	MissionAuthor    string      `json:"missionAuthor,omitempty"`
	EndFrame         uint32      `json:"endFrame"`
	ChunkSize        uint32      `json:"chunkSize"`
	CaptureDelayMs   uint32      `json:"captureDelayMs"`
	ChunkCount       uint32      `json:"chunkCount"`
	Entities         []EntityDef `json:"entities"`
	Events           []Event     `json:"events,omitempty"`
	SnapshotUnitIDs  []uint32    `json:"snapshotUnitIds,omitempty"`
	ChunkSHA256      [][]byte    `json:"-"`
	ExtensionVersion string      `json:"extensionVersion,omitempty"`
	AddonVersion     string      `json:"addonVersion,omitempty"`
	ServerVersion    string      `json:"serverVersion,omitempty"`
	ServerCommit     string      `json:"serverCommit,omitempty"`
	// ChatEvents are a native v2 recording's chat. Events leaves them out,
	// as the player index and its repair evidence do not read chat.
	ChatEvents []Event `json:"-"`
	// TelemetryFPS are a native v2 recording's telemetry FPS averages, as
	// serverFps events. Replay and the v1 export use them only when the
	// recording has no serverFps events of its own, and so does analysis.
	TelemetryFPS []Event `json:"-"`

	indexManifestBytes []byte
	manifestDiskLength int
	manifestDiskSHA256 []byte
}

// Event represents a game event
type Event struct {
	FrameNum   uint32  `json:"frameNum"`
	Type       string  `json:"type"`
	SourceID   uint32  `json:"sourceId"`
	TargetID   uint32  `json:"targetId"`
	Message    string  `json:"message,omitempty"`
	Distance   float32 `json:"distance,omitempty"`
	Weapon     string  `json:"weapon,omitempty"`
	PosX       float32 `json:"posX,omitempty"`
	PosY       float32 `json:"posY,omitempty"`
	ObjectType string  `json:"objectType,omitempty"`
	UnitName   string  `json:"unitName,omitempty"`
	Side       string  `json:"side,omitempty"`
	// SourceVehicleID retains the vehicle involved in a mounted hit or kill
	// while SourceID continues to identify the soldier when ingestion knows it.
	SourceVehicleID uint32 `json:"sourceVehicleId,omitempty"`
	// PlayerUID is the Steam UID of a connected or disconnected player, when
	// the recording has one.
	PlayerUID string `json:"playerUid,omitempty"`
	// ProjectileHasFireLine marks a native v2 projectile already counted in
	// its soldier's FramesFired.
	ProjectileHasFireLine bool `json:"-"`
	// FiredFrameNum is the frame the projectile behind a native v2 hit was
	// fired on, when HasFiredFrame is set. The hit is recorded at impact, and
	// another player or the AI may have taken over the shooter by then.
	FiredFrameNum uint32 `json:"-"`
	HasFiredFrame bool   `json:"-"`
}

// ActorFrame is the frame on which the event's source acted: the firing frame
// of a hit linked to its projectile, otherwise the event's own frame.
func (e Event) ActorFrame() uint32 {
	if e.HasFiredFrame {
		return e.FiredFrameNum
	}
	return e.FrameNum
}

// EntityDef defines an entity's metadata
type EntityDef struct {
	ID           uint32       `json:"id"`
	Type         string       `json:"type"` // "unit" or "vehicle"
	Name         string       `json:"name"`
	Side         string       `json:"side"`
	Group        string       `json:"group"`
	Role         string       `json:"role"`
	StartFrame   uint32       `json:"startFrame"`
	EndFrame     uint32       `json:"endFrame"`
	IsPlayer     bool         `json:"isPlayer"`
	VehicleClass string       `json:"vehicleClass,omitempty"`
	FramesFired  []FiredFrame `json:"framesFired,omitempty"`
	// HasFramesFired preserves the v1 JSON distinction between a present empty
	// framesFired array (zero observed shots) and a missing field (unknown).
	HasFramesFired bool `json:"-"`
	// PlayerUID is the Steam UID of a player unit. v1 JSON, v2, and newly
	// converted v1 protobuf carry it when present; older converted v1 protobuf has none.
	PlayerUID string `json:"playerUid,omitempty"`
	// PlayerControlRecorded marks a unit whose v1 conversion records, per
	// state, whether its row carried the player-control flag, so a state with
	// the flag and without player control was AI. Protobuf converted before
	// loses the distinction between an AI state and a state without the flag.
	PlayerControlRecorded bool `json:"-"`
}

// FiredFrame represents a projectile fired at a specific frame
type FiredFrame struct {
	FrameNum uint32  `json:"frameNum"`
	PosX     float32 `json:"posX"`
	PosY     float32 `json:"posY"`
	PosZ     float32 `json:"posZ"`
}

// Engine defines the storage engine interface
type Engine interface {
	// GetManifest returns mission metadata and entity definitions
	GetManifest(ctx context.Context, filename string) (*Manifest, error)

	// Convert transforms from JSON to this engine's format
	Convert(ctx context.Context, jsonPath, outputPath string) error
}
