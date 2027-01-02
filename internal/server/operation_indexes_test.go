package server

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/mattn/go-sqlite3"
	"github.com/stretchr/testify/require"
)

func TestMigrationV16OperationsIndexes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "operations.db")
	repo, err := NewRepoOperation(path)
	require.NoError(t, err)
	_, err = repo.db.Exec(`
		DELETE FROM version WHERE db >= 16;
		DROP INDEX idx_operations_date;
		DROP INDEX idx_operations_conversion_status_id;
		WITH RECURSIVE ids(id) AS (
			SELECT 1 UNION ALL SELECT id + 1 FROM ids WHERE id < 4096
		)
		INSERT INTO operations (world_name, mission_name, mission_duration, filename, date, tag, conversion_status)
		  SELECT 'altis', 'Mission ' || id, 100, 'recording-' || id,
		    date('2010-01-01', '+' || (4096 - id) || ' days'), 'TvT',
		    CASE WHEN id % 128 = 0 THEN 'pending' ELSE 'completed' END
		    FROM ids;
		CREATE TRIGGER block_v16 BEFORE INSERT ON version WHEN NEW.db = 16
		  BEGIN SELECT RAISE(ABORT, 'blocked migration'); END;
	`)
	require.NoError(t, err)
	require.ErrorContains(t, repo.migration(), "blocked migration")
	var count int
	require.NoError(t, repo.db.QueryRow("SELECT count(*) FROM sqlite_master WHERE name IN ('idx_operations_date', 'idx_operations_conversion_status_id')").Scan(&count))
	require.Zero(t, count)
	_, err = repo.db.Exec("DROP TRIGGER block_v16")
	require.NoError(t, err)
	require.NoError(t, repo.Close())

	repo, err = NewRepoOperation(path)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, repo.Close()) })
	require.NoError(t, repo.db.QueryRow("SELECT MAX(db) FROM version").Scan(&count))
	require.Equal(t, 31, count)
	_, err = repo.db.Exec("ANALYZE")
	require.NoError(t, err)

	ctx := context.Background()
	date := "2010-01-01"
	missions, err := repo.Select(ctx, Filter{Name: "sion 409", Older: date, Newer: date, Tag: "v"})
	require.NoError(t, err)
	require.Len(t, missions, 1)
	require.EqualValues(t, 4096, missions[0].ID)
	all, err := repo.Select(ctx, Filter{})
	require.NoError(t, err)
	require.Len(t, all, 4096)
	require.Equal(t, "recording-1", all[0].Filename)
	require.Equal(t, "recording-4096", all[len(all)-1].Filename)
	pending, err := repo.SelectPending(ctx, 3)
	require.NoError(t, err)
	require.Len(t, pending, 3)
	for i, mission := range pending {
		require.Equal(t, "recording-"+strconv.Itoa((i+1)*128), mission.Filename)
	}

	var id, parent, unused int
	var plan string
	require.NoError(t, repo.db.QueryRow(`EXPLAIN QUERY PLAN SELECT id FROM operations
		WHERE date >= ? AND date <= ? ORDER BY id`, date, date).Scan(&id, &parent, &unused, &plan))
	require.Contains(t, plan, "SEARCH operations USING COVERING INDEX idx_operations_date")
	require.NoError(t, repo.db.QueryRow(`EXPLAIN QUERY PLAN SELECT id FROM operations
		WHERE conversion_status = 'pending' ORDER BY id LIMIT 3`).Scan(&id, &parent, &unused, &plan))
	require.Contains(t, plan, "SEARCH operations USING COVERING INDEX idx_operations_conversion_status_id")
}

func TestScanRejectsPartialResultsAfterIterationError(t *testing.T) {
	db, err := sql.Open("sqlite3", ":memory:")
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, db.Close()) })
	db.SetMaxOpenConns(1)
	ctx := context.Background()
	conn, err := db.Conn(ctx)
	require.NoError(t, err)
	require.NoError(t, conn.Raw(func(driverConn any) error {
		return driverConn.(*sqlite3.SQLiteConn).RegisterFunc("read_id", func(id int64) (int64, error) {
			if id == 2 {
				return 0, errors.New("operation read failed")
			}
			return id, nil
		}, false)
	}))
	require.NoError(t, conn.Close())
	rows, err := db.QueryContext(ctx, `
		SELECT read_id(1), 'altis', 'first', 10, 'first-file', '2026-01-01', '', '', '', 0, 0, 0, 0, '', 0, NULL, NULL, '', 0, '', ''
		UNION ALL
		SELECT read_id(2), 'altis', 'second', 10, 'second-file', '2026-01-01', '', '', '', 0, 0, 0, 0, '', 0, NULL, NULL, '', 0, '', ''
	`)
	require.NoError(t, err)
	defer rows.Close()
	missions, err := (&RepoOperation{}).scan(ctx, rows)
	require.ErrorContains(t, err, "operation read failed")
	require.Nil(t, missions)
}
