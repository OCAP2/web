package conversion

import (
	"encoding/json"
	"math"
	"path/filepath"
	"testing"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	"github.com/stretchr/testify/require"
)

func TestNativeBackfillDistinguishesUnidentifiedKillerFromSoldierZero(t *testing.T) {
	for _, trial := range []struct {
		name   string
		killer *uint
		kills  int
		source uint32
	}{
		{name: "unidentified", source: math.MaxUint32},
		{name: "soldier zero", killer: new(uint), kills: 1},
	} {
		t.Run(trial.name, func(t *testing.T) {
			ctx := t.Context()
			dir := t.TempDir()
			const filename = "native-killer-presence"
			output := filepath.Join(dir, filename)
			flusher, err := ingestion.NewChunkFlusher(output, 10)
			require.NoError(t, err)
			session := ingestion.NewSession()
			session.SetMission(&core.Mission{MissionName: "Killer presence", CaptureDelay: 1}, &core.World{WorldName: "altis"})
			session.SetChunkFlusher(flusher)
			session.HandleAddSoldier(core.Soldier{ID: 0, UnitName: "Shooter", Side: "WEST", IsPlayer: true})
			session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Victim", Side: "WEST", IsPlayer: true})
			session.HandleSoldierState(core.SoldierState{SoldierID: 0, UnitName: "Shooter", Side: "WEST", IsPlayer: true})
			session.HandleSoldierState(core.SoldierState{SoldierID: 1, UnitName: "Victim", Side: "WEST", IsPlayer: true})
			session.HandleKillEvent(core.KillEvent{
				CaptureFrame: 1, VictimSoldierID: new(uint(1)), KillerSoldierID: trial.killer,
				WeaponName: "Test rifle", EventText: "Test rifle", Distance: 20,
			})
			require.NoError(t, session.Finalize(output))
			finalTotals := session.Stats()
			require.Equal(t, trial.kills, finalTotals.PlayerKillCount)

			repo := openRepairTestRepo(t, dir)
			op := server.Operation{
				Filename: filename, WorldName: "altis", MissionName: "Killer presence", StorageFormat: "protobuf",
				SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: server.ConversionStatusCompleted,
			}
			require.NoError(t, repo.Store(ctx, &op))
			require.NoError(t, repo.UpdateOperationStats(ctx, op.ID, finalTotals.PlayerCount, finalTotals.KillCount, finalTotals.PlayerKillCount, nil))
			NewWorker(repo, Config{DataDir: dir}).BackfillStats(ctx)
			report, err := repo.MissionStatistics(ctx, op.ID)
			require.NoError(t, err)
			require.True(t, report.IndexReady)
			require.Len(t, report.Players, 2)
			require.Equal(t, "Shooter", report.Players[0].Name)
			require.Equal(t, trial.kills, report.Players[0].Kills)
			require.Equal(t, trial.kills, report.Players[0].TeamKills)
			require.Equal(t, "Victim", report.Players[1].Name)
			require.Equal(t, 1, report.Players[1].Deaths)
			require.Len(t, report.Weapons, 1)
			require.Len(t, report.Weapons[0].Players, trial.kills)
			require.Equal(t, trial.kills, report.Weapons[0].TeamKills)
			require.Equal(t, trial.kills, getRepairTestOperation(t, repo, op.ID).PlayerKillCount)

			// Both the live JSON fallback and the on-demand native download
			// must keep an unidentified source distinct from soldier ID zero.
			exported, err := ingestion.ExportV2AsV1JSON(ctx, output)
			require.NoError(t, err)
			for name, document := range map[string]map[string]any{
				"live-fallback": session.ToV1JSON(), "native-download": exported,
			} {
				data, err := json.Marshal(document)
				require.NoError(t, err)
				writeRecording(t, dir, name, string(data))
				manifest, err := storage.NewJSONEngine(dir).StreamManifest(ctx, name)
				require.NoError(t, err)
				require.Len(t, manifest.Events, 1)
				require.Equal(t, trial.source, manifest.Events[0].SourceID, name)
			}
		})
	}
}
