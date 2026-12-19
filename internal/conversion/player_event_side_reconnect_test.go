package conversion

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/extension/v5/pkg/streaming"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

func TestNativeCombatUsesEventSideAfterHistoricalReconnect(t *testing.T) {
	ctx := t.Context()
	a := newAgentServer(t)
	dir := a.data
	const filename = "reconnected-side"
	output := filepath.Join(dir, filename)
	flusher, err := ingestion.NewChunkFlusher(output, 10)
	require.NoError(t, err)
	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: "Reconnect side", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	session.SetChunkFlusher(flusher)
	session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Shooter", Side: "WEST", IsPlayer: true, PlayerUID: "76561190000000321"})
	session.HandleAddSoldier(core.Soldier{ID: 2, UnitName: "Target", Side: "WEST"})
	session.HandleSoldierState(core.SoldierState{CaptureFrame: 0, SoldierID: 1, UnitName: "Shooter", Side: "EAST", IsPlayer: true, Position: core.Position3D{X: 0}})
	session.HandleSoldierState(core.SoldierState{CaptureFrame: 5, SoldierID: 1, UnitName: "Shooter", Side: "EAST", IsPlayer: true, Position: core.Position3D{X: 5}})
	session.HandleSoldierState(core.SoldierState{CaptureFrame: 0, SoldierID: 2, UnitName: "Target", Side: "WEST"})
	shooterID, targetID := uint(1), uint(2)
	session.HandleHitEvent(core.HitEvent{
		CaptureFrame: 3, ShooterSoldierID: &shooterID, VictimSoldierID: &targetID,
		WeaponName: "Rifle", Distance: 40,
	})
	deletePayload := []byte(`{"ID":1,"Frame":7}`)
	require.NoError(t, session.HandleMessage(streaming.Envelope{Type: streaming.TypeDeleteSoldier, Payload: deletePayload}))
	session.HandleSoldierState(core.SoldierState{CaptureFrame: 20, SoldierID: 1, UnitName: "Shooter", Side: "EAST", IsPlayer: true, Position: core.Position3D{X: 50}})
	session.HandleSoldierState(core.SoldierState{CaptureFrame: 29, SoldierID: 2, UnitName: "Target", Side: "WEST"})
	session.HandleHitEvent(core.HitEvent{
		CaptureFrame: 25, ShooterSoldierID: &shooterID, VictimSoldierID: &targetID,
		WeaponName: "Rifle", Distance: 50,
	})
	require.NoError(t, session.Finalize(output))

	// This recording shape occurs in older archives with a later re-add
	// StartFrame (20) and an earlier deletion EndFrame (6) around two valid stints.
	manifestPath := filepath.Join(output, "manifest.pb")
	manifestData, err := os.ReadFile(manifestPath)
	require.NoError(t, err)
	var manifest pbv2.Manifest
	require.NoError(t, proto.Unmarshal(manifestData, &manifest))
	var shooterFound bool
	for _, soldier := range manifest.Soldiers {
		if soldier.Id == 1 {
			soldier.StartFrame = 20
			soldier.EndFrame = 6
			shooterFound = true
		}
	}
	require.True(t, shooterFound)
	manifestData, err = proto.Marshal(&manifest)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(manifestPath, manifestData, 0o600))

	repo := a.repo
	op := &server.Operation{
		WorldName: "altis", MissionName: "Reconnect side", Filename: filename, Date: "2026-03-01",
		StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: server.ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(ctx, op))
	require.NoError(t, NewWorker(repo, Config{DataDir: dir}).IndexPlayersFor(ctx, *op))

	timeline := a.identityTimeline(*op, map[string]any{"name": "Shooter"})
	require.Equal(t, "observed", timeline.Presence)
	require.Equal(t, "0:00", timeline.FirstSeen)
	require.Equal(t, "0:29", timeline.LastSeen)
	report, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.True(t, report.IndexReady)
	require.Len(t, report.Players, 1)
	require.NotNil(t, report.Players[0].Participation)
	require.NotNil(t, report.Players[0].Participation.PlayTimeSeconds)
	require.NotNil(t, report.Players[0].Participation.DistanceTraveledMeters)
	require.Equal(t, 17.0, *report.Players[0].Participation.PlayTimeSeconds, "both stints (0..6 and 20..29) count without the gap")
	require.Equal(t, 5.0, *report.Players[0].Participation.DistanceTraveledMeters, "first-stint movement before stale StartFrame must count")
	require.NotNil(t, report.Players[0].Combat)
	require.Equal(t, 2, report.Players[0].Combat.Hits)
	require.Zero(t, report.Players[0].Combat.TeamHits, "both first-stint and resumed hits use recorded EAST side")
	require.Len(t, report.Weapons, 1)
	require.Equal(t, "Rifle", report.Weapons[0].Name)
	require.Equal(t, 2, report.Weapons[0].Hits)
	require.Zero(t, report.Weapons[0].TeamHits)
	require.Len(t, report.Weapons[0].Players, 1)
	require.Equal(t, 2, report.Weapons[0].Players[0].Hits)
	require.Zero(t, report.Weapons[0].Players[0].TeamHits)
}
