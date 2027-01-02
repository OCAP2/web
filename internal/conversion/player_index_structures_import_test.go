package conversion

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const testBackfillSQM = `version=54;
class Mission
{
	class Entities
	{
		items=1;
		class Item0
		{
			dataType="Object";
			class PositionInfo
			{
				position[]={1000.5, 42.25, 2000.75};
			};
			side="Empty";
			type="Land_BagBunker_Tower_F";
		};
	};
};
`

func TestStructureImportKeepsPlayerIndexReady(t *testing.T) {
	for _, tc := range []struct {
		name string
		v2   bool
	}{
		{name: "converted v1 protobuf", v2: false},
		{name: "native v2 protobuf", v2: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			root := t.TempDir()
			dataDir := filepath.Join(root, "data")
			require.NoError(t, os.MkdirAll(dataDir, 0o755))
			require.NoError(t, os.MkdirAll(filepath.Join(root, "markers"), 0o755))
			require.NoError(t, os.MkdirAll(filepath.Join(root, "ammo"), 0o755))

			repo, err := server.NewRepoOperation(filepath.Join(root, "operations.db"))
			require.NoError(t, err)
			t.Cleanup(func() { _ = repo.Close() })
			repoMarker, err := server.NewRepoMarker(filepath.Join(root, "markers"))
			require.NoError(t, err)
			repoAmmo, err := server.NewRepoAmmo(filepath.Join(root, "ammo"))
			require.NoError(t, err)

			const filename = "indexed-structure-op"
			output := filepath.Join(dataDir, filename)
			var schemaVersion uint32
			if tc.v2 {
				schemaVersion = uint32(storage.SchemaVersionV2)
				flusher, err := ingestion.NewChunkFlusher(output, 300)
				require.NoError(t, err)
				session := ingestion.NewSession()
				session.SetMission(&core.Mission{MissionName: "Indexed V2", CaptureDelay: 1}, &core.World{WorldName: "altis"})
				session.SetChunkFlusher(flusher)
				session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Alice", Side: "WEST", IsPlayer: true, PlayerUID: "76561190000000201"})
				session.HandleAddSoldier(core.Soldier{ID: 2, UnitName: "Target", Side: "EAST"})
				session.HandleKillEvent(core.KillEvent{CaptureFrame: 2, KillerSoldierID: new(uint(1)), VictimSoldierID: new(uint(2)), WeaponName: "Rifle"})
				require.NoError(t, session.Finalize(output))
			} else {
				schemaVersion = uint32(storage.SchemaVersionV1)
				writeRecording(t, dataDir, filename, `{"worldName":"altis","missionName":"Indexed V1","captureDelay":1,"endFrame":2,
					"entities":[
					{"id":1,"type":"unit","name":"Alice","side":"WEST","isPlayer":1,"positions":[[[0,0],0,1,0,"Alice",1],[[5,0],0,1,0,"Alice",1],[[10,0],0,1,0,"Alice",1]]},
					{"id":2,"type":"unit","name":"Target","side":"EAST","isPlayer":0,"positions":[[[20,0],0,1,0,"Target",0],[[20,0],0,1,0,"Target",0],[[20,0],0,0,0,"Target",0]]}],
					"events":[[2,"killed",2,[1,"Rifle"],10]]}`)
				jsonPath := filepath.Join(dataDir, filename+".json.gz")
				require.NoError(t, storage.NewProtobufEngine(dataDir).Convert(ctx, jsonPath, output))
				require.NoError(t, os.Remove(jsonPath))
			}

			op := server.Operation{
				Filename:         filename,
				WorldName:        "altis",
				MissionName:      "Indexed Op",
				Date:             "2026-06-10",
				StorageFormat:    "protobuf",
				SchemaVersion:    schemaVersion,
				ConversionStatus: server.ConversionStatusCompleted,
			}
			require.NoError(t, repo.Store(ctx, &op))

			worker := NewWorker(repo, Config{DataDir: dataDir})
			worker.BackfillStats(ctx)

			beforeStats, err := repo.MissionStatistics(ctx, op.ID)
			require.NoError(t, err)
			require.True(t, beforeStats.IndexReady, "initial backfill must mark player index ready")
			beforeBaseline, err := repo.PlayerIndexArtifacts(ctx, op.ID)
			require.NoError(t, err)
			require.True(t, beforeBaseline.Ready)
			require.NotEmpty(t, beforeBaseline.Artifacts)

			setting := server.Setting{
				PrefixURL: "/ocap",
				Secret:    "synthetic-secret",
				Data:      dataDir,
				Auth:      server.Auth{Mode: "password", SessionTTL: time.Hour, SessionSecret: "0123456789abcdef0123456789abcdef"},
			}
			srv := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(server.OpenAPISecuritySchemes))
			_ = server.NewHandler(srv, repo, repoMarker, repoAmmo, setting)
			jwt := server.NewJWTManager(setting.Auth.SessionSecret, setting.Auth.SessionTTL)
			adminToken, err := jwt.Create("admin-user", server.WithRole("admin"))
			require.NoError(t, err)

			for _, mode := range []string{"replace", "merge"} {
				endpoint := fmt.Sprintf("/ocap/api/v1/operations/%d/structures?mode=%s", op.ID, mode)
				req := httptest.NewRequest(http.MethodPost, endpoint, strings.NewReader(testBackfillSQM))
				req.Header.Set("Authorization", "Bearer "+adminToken)
				rec := httptest.NewRecorder()
				srv.Mux.ServeHTTP(rec, req)
				require.Equal(t, http.StatusOK, rec.Code, "mode=%s body=%s", mode, rec.Body.String())

				// Routine BackfillStats sweep must keep the player index ready.
				worker.BackfillStats(ctx)
				afterStats, err := repo.MissionStatistics(ctx, op.ID)
				require.NoError(t, err)
				assert.True(t, afterStats.IndexReady, "BackfillStats must not mark player index incomplete after %s import", mode)

				afterBaseline, err := repo.PlayerIndexArtifacts(ctx, op.ID)
				require.NoError(t, err)
				assert.True(t, afterBaseline.Ready, "baseline must remain ready after %s import", mode)

				// Even a forced reindex (as on a later chunk/snapshot repair) must
				// accept the updated manifest baseline without marking incomplete.
				require.NoError(t, worker.ComputeStatsFor(ctx, op))
				reindexedStats, err := repo.MissionStatistics(ctx, op.ID)
				require.NoError(t, err)
				assert.True(t, reindexedStats.IndexReady, "forced reindex must keep player index ready after %s import", mode)
			}
		})
	}
}
