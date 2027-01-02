// server/storage/protobuf.go
package storage

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
)

// ErrManifestUnversioned reports a protobuf manifest that declares no schema
// version, such as an empty or truncated file.
var ErrManifestUnversioned = errors.New("unmarshal manifest: no schema version")

// ProtobufEngine reads chunked protobuf recordings
type ProtobufEngine struct {
	dataDir       string
	serverVersion string
	serverCommit  string
}

// NewProtobufEngine creates a protobuf engine for the given data directory
func NewProtobufEngine(dataDir string) *ProtobufEngine {
	return &ProtobufEngine{dataDir: dataDir}
}

// SetServerBuildInfo configures the web server release version and commit hash
// stamped onto manifests produced by Convert.
func (e *ProtobufEngine) SetServerBuildInfo(version, commit string) {
	e.serverVersion = version
	e.serverCommit = commit
}

func (e *ProtobufEngine) GetManifest(ctx context.Context, filename string) (*Manifest, error) {
	path := filepath.Join(e.dataDir, filename, "manifest.pb")
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("read manifest: %w", err)
	}
	defer f.Close()

	data, err := io.ReadAll(f)
	if err != nil {
		return nil, fmt.Errorf("read manifest data: %w", err)
	}
	return parseManifestBytes(data)
}

func parseManifestBytes(data []byte) (*Manifest, error) {
	if protobufVersion(data) == 2 {
		return readV2Manifest(data)
	}

	var pbManifest pbv1.Manifest
	if err := proto.Unmarshal(data, &pbManifest); err != nil {
		return nil, fmt.Errorf("unmarshal manifest: %w", err)
	}
	// Every converter declared version 1. A manifest that declares none, such
	// as an empty file, decodes as an empty recording and cannot be read.
	if pbManifest.Version == 0 {
		return nil, ErrManifestUnversioned
	}

	// Convert protobuf to storage types
	canonical, _ := proto.MarshalOptions{Deterministic: true}.Marshal(&pbManifest) // the decoded message is already valid
	diskSum := sha256.Sum256(data)
	manifest := &Manifest{
		Version:          pbManifest.Version,
		WorldName:        pbManifest.WorldName,
		MissionName:      pbManifest.MissionName,
		EndFrame:         pbManifest.EndFrame,
		ChunkSize:        pbManifest.ChunkSize,
		CaptureDelayMs:   pbManifest.CaptureDelayMs,
		ChunkCount:       pbManifest.ChunkCount,
		SnapshotUnitIDs:  pbManifest.SnapshotUnitIds,
		ExtensionVersion: pbManifest.ExtensionVersion,
		AddonVersion:     pbManifest.AddonVersion,
		ServerVersion:    pbManifest.ServerVersion,
		ServerCommit:     pbManifest.ServerCommit,

		indexManifestBytes: canonical,
		manifestDiskLength: len(data),
		manifestDiskSHA256: diskSum[:],
	}

	for _, ent := range pbManifest.Entities {
		manifest.Entities = append(manifest.Entities, EntityDef{
			ID:             ent.Id,
			Type:           entityTypeToString(ent.Type),
			Name:           ent.Name,
			Side:           sideToString(ent.Side),
			Group:          ent.GroupName,
			Role:           ent.Role,
			StartFrame:     ent.StartFrame,
			EndFrame:       ent.EndFrame,
			IsPlayer:       ent.IsPlayer,
			VehicleClass:   ent.VehicleClass,
			FramesFired:    firedFramesV1(ent.FramesFired),
			HasFramesFired: len(ent.FramesFired) > 0,

			PlayerControlRecorded: ent.PlayerControlRecorded,
			PlayerUID:             ent.PlayerUid,
		})
	}

	for _, evt := range pbManifest.Events {
		manifest.Events = append(manifest.Events, Event{
			FrameNum:   evt.FrameNum,
			Type:       evt.Type,
			SourceID:   evt.SourceId,
			TargetID:   evt.TargetId,
			Message:    evt.Message,
			Distance:   evt.Distance,
			Weapon:     evt.Weapon,
			PosX:       evt.PosX,
			PosY:       evt.PosY,
			ObjectType: evt.ObjectType,
			UnitName:   evt.UnitName,
			Side:       evt.Side,
		})
	}

	return manifest, nil
}

func firedFramesV1(frames []*pbv1.FiredFrame) []FiredFrame {
	if len(frames) == 0 {
		return nil
	}
	result := make([]FiredFrame, 0, len(frames))
	for _, frame := range frames {
		if frame == nil {
			continue
		}
		result = append(result, FiredFrame{FrameNum: frame.FrameNum, PosX: frame.PosX, PosY: frame.PosY, PosZ: frame.PosZ})
	}
	return result
}

// ManifestVersion returns the schema version a protobuf manifest declares, 1
// for a converted recording and 2 for a native one, or 0 when it declares none.
func ManifestVersion(data []byte) uint64 {
	return protobufVersion(data)
}

func protobufVersion(data []byte) uint64 {
	for len(data) > 0 {
		num, typ, n := protowire.ConsumeTag(data)
		if n < 0 {
			return 0
		}
		data = data[n:]
		if num == 1 && typ == protowire.VarintType {
			v, _ := protowire.ConsumeVarint(data)
			return v
		}
		n = protowire.ConsumeFieldValue(num, typ, data)
		if n < 0 {
			return 0
		}
		data = data[n:]
	}
	return 0
}

func (e *ProtobufEngine) Convert(ctx context.Context, jsonPath, outputPath string) error {
	if data, err := os.ReadFile(filepath.Join(outputPath, "manifest.pb")); err == nil && protobufVersion(data) >= 2 {
		return fmt.Errorf("cannot replace a native v2 recording with legacy conversion")
	}
	converter := NewConverter(DefaultChunkSize)
	converter.ServerVersion = e.serverVersion
	converter.ServerCommit = e.serverCommit
	return converter.Convert(ctx, jsonPath, outputPath)
}
