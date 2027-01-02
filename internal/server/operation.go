package server

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/mattn/go-sqlite3"
)

// operationsDriver is SQLite with the functions the operations queries call.
const operationsDriver = "sqlite3_ocap"

func init() {
	sql.Register(operationsDriver, &sqlite3.SQLiteDriver{
		ConnectHook: func(conn *sqlite3.SQLiteConn) error {
			return errors.Join(
				conn.RegisterFunc("ocap_fold", foldText, true),
				conn.RegisterFunc("ocap_name_equals", func(stored, name string) bool {
					return strings.EqualFold(strings.TrimSpace(stored), name)
				}, true),
			)
		},
	})
}

// foldText lowercases text for the recording search, in every script: SQLite's
// own lower() and LIKE fold ASCII only, so "évac" would miss "Évacuation".
func foldText(text string) string {
	return strings.ToLower(text)
}

// Conversion status constants for operations.
const (
	ConversionStatusStreaming  = "streaming"
	ConversionStatusPending    = "pending"
	ConversionStatusConverting = "converting"
	ConversionStatusCompleted  = "completed"
	ConversionStatusFailed     = "failed"
)

// operationColumns is the canonical SELECT column list for the operations table.
// Every query that feeds into scan() must use this exact list.
const operationColumns = `id, world_name, mission_name, mission_duration, filename, date, tag, storage_format, conversion_status, schema_version, chunk_count, player_count, kill_count, side_composition, player_kill_count, focus_start, focus_end, mission_author, COALESCE(stats_revision, 0), server_version, server_commit`

// SideCounts holds per-side breakdown of units, players, casualties, and kills.
type SideCounts struct {
	Players int `json:"players"`
	Units   int `json:"units"`
	Dead    int `json:"dead"`
	Kills   int `json:"kills"`
}

// SideComposition maps Arma side names (WEST, EAST, GUER, CIV, VIRTUAL) to player/unit counts.
type SideComposition map[string]SideCounts

// CurrentStatsRevision is stored on each operation when computeStats last ran.
// Bump it when the derived stats shape changes so completed recordings are
// recomputed once. Revision 1 adds VIRTUAL from zeusEntity events.
const CurrentStatsRevision = 1

type Operation struct {
	ID               int64           `json:"id"`
	WorldName        string          `json:"world_name"`
	MissionName      string          `json:"mission_name"`
	MissionDuration  float64         `json:"mission_duration"`
	Filename         string          `json:"filename"`
	Date             string          `json:"date"`
	Tag              string          `json:"tag"`
	StorageFormat    string          `json:"storageFormat"`
	ConversionStatus string          `json:"conversionStatus"`
	SchemaVersion    uint32          `json:"schemaVersion"`
	ChunkCount       int             `json:"chunkCount"`
	PlayerCount      int             `json:"player_count"`
	KillCount        int             `json:"kill_count"`
	SideComposition  SideComposition `json:"side_composition"`
	PlayerKillCount  int             `json:"player_kill_count"`
	FocusStart       *int64          `json:"focusStart"`
	FocusEnd         *int64          `json:"focusEnd"`
	MissionAuthor    string          `json:"mission_author,omitempty"`
	ServerVersion    string          `json:"serverVersion,omitempty"`
	ServerCommit     string          `json:"serverCommit,omitempty"`
	StatsRevision    int             `json:"-"`
}

// Filter selects, orders and pages recordings. Its zero value returns every
// recording in id order, which is what clients that do not page rely on.
type Filter struct {
	Filename  string   `query:"filename" description:"Exact stored recording filename"`
	Name      string   `query:"name" description:"Mission name contains"`
	Older     string   `query:"older" description:"Recorded on or before this date (YYYY-MM-DD)"`
	Newer     string   `query:"newer" description:"Recorded on or after this date (YYYY-MM-DD)"`
	Tag       string   `query:"tag" description:"Tag contains"`
	TagExact  string   `query:"tagExact" description:"Tag equals, in the same case"`
	Query     string   `query:"q" description:"Mission name, author, world name or world display name contains"`
	Worlds    []string `query:"world" description:"Recorded on one of these worlds; repeat or comma-separate"`
	Player    string   `query:"player" description:"Recordings a player of this in-game name, any case, took part in"`
	PlayerUID string   `query:"playerUid" description:"Recordings the player with this Steam UID took part in"`
	SinceID   int64    `query:"sinceId" description:"Only recordings with an id above this, to pick up recordings added since a previous check"`
	Sort      string   `query:"sort" description:"date, name or duration; omitted keeps id order"`
	Dir       string   `query:"dir" description:"asc (default) or desc"`
	Limit     int      `query:"limit" description:"Page size, at most 500; omitted or 0 returns every match"`
	Offset    int      `query:"offset" description:"Matches to skip before the page"`
	After     string   `query:"after" description:"X-Next-Cursor of the previous page: continues right after its last recording, however the list changed since"`

	// queryWorlds are the worlds whose display name contains Query. Display
	// names live in the maps directory, not the database, so the handler
	// resolves them.
	queryWorlds []string
	// nameExact matches a whole mission name by Unicode simple case folding,
	// before paging, for the mission history tool.
	nameExact *string
}

// operationSort is how one Filter.Sort value orders recordings, by an
// expression of the row, and the id after it. Bound is the same expression of
// a value a page cursor carries, so the next page starts where one ended.
type operationSort struct {
	column string
	bound  string
	value  func(Operation) any
}

// operationSorts maps a Filter.Sort value to its order. A date is a calendar
// date or an RFC3339 time with an offset; julianday turns both into the
// instant they name, so they sort by time, not as text. One it cannot read
// sorts first, as NULL would, but compares equal to itself, so a cursor can
// pass it.
var operationSorts = map[string]operationSort{
	"date": {
		column: "COALESCE(julianday(date), -1e18)", bound: "COALESCE(julianday(?), -1e18)",
		value: func(op Operation) any { return op.Date },
	},
	"name": {
		column: "mission_name COLLATE NOCASE", bound: "?",
		value: func(op Operation) any { return op.MissionName },
	},
	"duration": {
		column: finiteDurationSQL, bound: "?",
		value: func(op Operation) any { return op.MissionDuration },
	},
}

// finiteDurationSQL is mission_duration as finiteDuration reads it. A legacy
// row may hold a negative, infinite or missing duration, which counts as zero,
// so the sort order and a page cursor's value agree.
const finiteDurationSQL = `CASE WHEN mission_duration >= 0 AND mission_duration < 9e999 THEN mission_duration ELSE 0 END`

// ErrInvalidCursor is returned for an After that no page produced.
var ErrInvalidCursor = errors.New("invalid page cursor")

// pageCursor is the position after the last recording of a page: its sort
// value and id.
type pageCursor struct {
	Value any   `json:"v"`
	ID    int64 `json:"id"`
}

// NextCursor returns the cursor of the page after ops, a full page of filter,
// or "" when ops is the last page.
func (f Filter) NextCursor(ops []Operation) string {
	if f.Limit <= 0 || len(ops) < f.Limit {
		return ""
	}
	last := ops[len(ops)-1]
	cursor := pageCursor{ID: last.ID}
	if sort, ok := operationSorts[f.Sort]; ok {
		cursor.Value = sort.value(last)
	}
	data, _ := json.Marshal(cursor) // strings, numbers and nil always encode
	return base64.RawURLEncoding.EncodeToString(data)
}

// decodeCursor reads a cursor NextCursor returned.
func decodeCursor(encoded string) (pageCursor, error) {
	var cursor pageCursor
	data, err := base64.RawURLEncoding.DecodeString(encoded)
	if err == nil {
		err = json.Unmarshal(data, &cursor)
	}
	if err != nil {
		return cursor, fmt.Errorf("%w: %w", ErrInvalidCursor, err)
	}
	return cursor, nil
}

// escapeLike escapes LIKE wildcards so user input matches literally under ESCAPE '\'.
var escapeLike = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace

type RepoOperation struct {
	db     *sql.DB
	dbPath string // as configured: a filename or a SQLite URI
	// dbFile is the absolute path of the database file with links resolved,
	// so every spelling of one database names the same files next to it. It
	// is empty for an in-memory database.
	dbFile  string
	dataDir string
	// publicationLocks are held by work that needs a recording to stay the
	// one it started on, for as long as a conversion takes. artifactLocks are
	// held only while files are moved, rewritten or removed, so a replay is
	// never kept waiting for a conversion. Whoever needs both takes the
	// publication lock first.
	publicationLocks pathLocks
	artifactLocks    pathLocks
}

// pathLocks guards the paths recordings store their files at. Recordings share
// a fixed set of locks, so the names requests ask for cannot grow it.
type pathLocks [64]sync.Mutex

func (l *pathLocks) stripe(path string) int {
	hash := fnv.New32a()
	hash.Write([]byte(path))
	return int(hash.Sum32() % uint32(len(l)))
}

// hold takes the locks of every path the recording's files can be at and
// returns their release.
func (l *pathLocks) hold(filename string) func() {
	paths := publicationPaths(filename)
	stripes := []int{l.stripe(paths[0]), l.stripe(paths[1]), l.stripe(paths[2])}
	// An upload's JSON path can be another recording's native output path.
	// Acquire each shared stripe once, in the same order for every recording.
	slices.Sort(stripes)
	stripes = slices.Compact(stripes)
	for _, stripe := range stripes {
		l[stripe].Lock()
	}
	return func() {
		for _, stripe := range stripes {
			l[stripe].Unlock()
		}
	}
}

// holdPublication reserves a recording for work that reads or replaces it.
func (r *RepoOperation) holdPublication(filename string) func() {
	return r.publicationLocks.hold(filename)
}

// holdArtifacts keeps a recording's files where and as they are. A chat check
// holds it from reading a file to renaming its masked copy into place, so
// whatever replaces, rewrites or removes the files holds it too: otherwise
// that copy of the old file could land on top of the new one.
func (r *RepoOperation) holdArtifacts(filename string) func() {
	return r.artifactLocks.hold(filename)
}

// WithCurrentRecording runs work while the recording's artifact paths are
// reserved. Jobs skip replaced rows and paths with a pending upload rollback.
func (r *RepoOperation) WithCurrentRecording(ctx context.Context, id int64, filename string, work func() error) error {
	defer r.holdPublication(filename)()
	var current bool
	paths := publicationPaths(filename)
	if err := r.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM operations WHERE id = ?4 AND filename = ?5
		AND NOT `+overlappingUploadSwap+`)`, paths[0], paths[1], paths[2], id, filename).Scan(&current); err != nil {
		return err
	}
	if !current {
		return nil
	}
	return work()
}

func NewRepoOperation(pathDB string) (*RepoOperation, error) {
	return NewRepoOperationWithDataDir(pathDB, "")
}

var (
	sqlOpen = sql.Open
	dbBegin = func(db *sql.DB) (*sql.Tx, error) { return db.Begin() }
)

// repoTestHooks are points inside the repository's transactions where tests
// act, which no caller outside it can reach.
var repoTestHooks struct {
	afterIndexDeleted func() // in Delete, once the player index is gone and before the row goes
}

// NewRepoOperationWithDataDir opens the operation repository and runs migrations,
// including filesystem migrations and recovery of interrupted uploads under
// dataDir. If dataDir is empty, only database work runs.
func NewRepoOperationWithDataDir(pathDB, dataDir string) (*RepoOperation, error) {
	db, err := sqlOpen(operationsDriver, pathDB)
	if err != nil {
		return nil, err
	}

	r := &RepoOperation{
		db:      db,
		dbPath:  pathDB,
		dataDir: dataDir,
	}

	if err := r.migration(); err != nil {
		db.Close()
		return nil, err
	}
	// Resolved once the file exists: until then a link to it, or on Windows
	// another case of its name, could not be followed to the end.
	if r.dbFile, err = canonicalDatabaseFile(pathDB); err != nil {
		db.Close()
		return nil, fmt.Errorf("resolve database path: %w", err)
	}
	if dataDir != "" {
		if err := r.recoverUploadSwaps(context.Background()); err != nil {
			db.Close()
			return nil, fmt.Errorf("recover interrupted uploads: %w", err)
		}
	}

	return r, nil
}

// Close closes the underlying database.
func (r *RepoOperation) Close() error {
	return r.db.Close()
}

// runMigration executes a set of SQL statements atomically within a transaction,
// then records the new version number.
func (r *RepoOperation) runMigration(version int, statements ...string) error {
	slog.Info("running database migration", "version", version)
	tx, err := r.db.Begin()
	if err != nil {
		return fmt.Errorf("begin v%d migration: %w", version, err)
	}
	defer tx.Rollback()

	for _, stmt := range statements {
		if _, err = tx.Exec(stmt); err != nil {
			return fmt.Errorf("v%d migration failed: %w", version, err)
		}
	}

	if _, err = tx.Exec(`INSERT INTO version (db) VALUES (?)`, version); err != nil {
		return fmt.Errorf("v%d set version: %w", version, err)
	}

	if err = tx.Commit(); err != nil {
		return err
	}
	slog.Info("database migration completed", "version", version)
	return nil
}

type sqlMigration struct {
	version    int
	statements []string
}

func (r *RepoOperation) applyMigrations(version int, migrations []sqlMigration) error {
	for _, m := range migrations {
		if version < m.version {
			if err := r.runMigration(m.version, m.statements...); err != nil {
				return err
			}
		}
	}
	return nil
}

func (r *RepoOperation) hasColumn(table, column string) bool {
	var n int
	_ = r.db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('`+table+`') WHERE name = ?`, column).Scan(&n)
	return n > 0
}

func (r *RepoOperation) migration() (err error) {
	_, err = r.db.Exec(`
		CREATE TABLE IF NOT EXISTS version (
			id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
			db INTEGER
		);

		CREATE TABLE IF NOT EXISTS operations (
			id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
			world_name TEXT NOT NULL,
			mission_name TEXT NOT NULL,
			mission_duration INTEGER NOT NULL,
			filename TEXT NOT NULL,
			date TEXT NOT NULL,
			type TEXT NOT NULL DEFAULT ''
		)
	`)
	if err != nil {
		return fmt.Errorf("could be create table operation: %w", err)
	}

	var version int
	err = r.db.QueryRow(`SELECT db FROM version ORDER BY db DESC LIMIT 1`).Scan(&version)
	if errors.Is(err, sql.ErrNoRows) {
		version = 0
	} else if err != nil {
		return err
	}
	slog.Info("database schema", "currentVersion", version)

	preDecodeMigrations := []sqlMigration{
		{1, []string{
			`UPDATE operations SET type = 'PvE' WHERE type = 'pve'`,
			`UPDATE operations SET type = 'TvT' WHERE type = 'tvt'`,
		}},
		{2, []string{
			`ALTER TABLE operations RENAME COLUMN type TO tag`,
		}},
		{3, []string{
			`ALTER TABLE operations ADD COLUMN storage_format TEXT DEFAULT 'json'`,
			`ALTER TABLE operations ADD COLUMN conversion_status TEXT DEFAULT 'completed'`,
		}},
		{4, []string{
			`ALTER TABLE operations ADD COLUMN schema_version INTEGER DEFAULT 1`,
		}},
		{5, []string{
			`UPDATE operations SET filename = REPLACE(filename, '.json.gz', '') WHERE filename LIKE '%.json.gz'`,
			`UPDATE operations SET filename = REPLACE(filename, '.json', '') WHERE filename LIKE '%.json'`,
		}},
		{6, []string{
			`ALTER TABLE operations ADD COLUMN chunk_count INTEGER DEFAULT 0`,
		}},
		{7, []string{
			`ALTER TABLE operations ADD COLUMN player_count INTEGER DEFAULT 0`,
			`ALTER TABLE operations ADD COLUMN kill_count INTEGER DEFAULT 0`,
			`ALTER TABLE operations ADD COLUMN side_composition TEXT DEFAULT '{}'`,
			`ALTER TABLE operations ADD COLUMN player_kill_count INTEGER DEFAULT 0`,
		}},
		{8, []string{
			`CREATE TABLE IF NOT EXISTS marker_blacklist (
				operation_id INTEGER NOT NULL,
				player_entity_id INTEGER NOT NULL,
				PRIMARY KEY (operation_id, player_entity_id)
			)`,
		}},
		{9, []string{
			`ALTER TABLE operations ADD COLUMN focus_start INTEGER DEFAULT NULL`,
			`ALTER TABLE operations ADD COLUMN focus_end INTEGER DEFAULT NULL`,
		}},
		{10, []string{
			`UPDATE operations SET world_name = LOWER(world_name) WHERE world_name != LOWER(world_name)`,
		}},
	}
	if err = r.applyMigrations(version, preDecodeMigrations); err != nil {
		return err
	}

	if version < 11 {
		if err = r.migrateDecodeFilenames(11); err != nil {
			return err
		}
	}

	postDecodeMigrations := []sqlMigration{
		{12, []string{
			`CREATE TABLE IF NOT EXISTS steam_allowlist (
				steam_id TEXT NOT NULL PRIMARY KEY
			)`,
		}},
		{13, []string{
			// filename is the on-disk storage key but was never unique; duplicate
			// rows shared and corrupted each other's files. Keep the newest row per
			// filename (duplicates point at the same files, so nothing is lost), drop
			// orphaned blacklist rows, then enforce uniqueness from here on.
			`DELETE FROM operations WHERE id NOT IN (SELECT MAX(id) FROM operations GROUP BY filename)`,
			`DELETE FROM marker_blacklist WHERE operation_id NOT IN (SELECT id FROM operations)`,
			`CREATE UNIQUE INDEX IF NOT EXISTS idx_operations_filename ON operations(filename)`,
		}},
	}
	if err = r.applyMigrations(version, postDecodeMigrations); err != nil {
		return err
	}

	if version < 14 {
		// Tests rewind the version table to re-run later migrations; ADD COLUMN
		// is not idempotent, so skip it when the column already exists.
		var stmts []string
		if !r.hasColumn("operations", "stats_revision") {
			stmts = append(stmts, `ALTER TABLE operations ADD COLUMN stats_revision INTEGER DEFAULT 0`)
		}
		if err = r.runMigration(14, stmts...); err != nil {
			return err
		}
	}

	if version < 15 {
		// Streamed recordings remember the producer's mission id, so a mission
		// resent in full after a web restart replaces its partial segments and
		// a producer asking about a saved mission is told it is saved.
		var stmts []string
		if !r.hasColumn("operations", "stream_mission_id") {
			stmts = append(stmts,
				`ALTER TABLE operations ADD COLUMN stream_mission_id TEXT DEFAULT ''`,
				`ALTER TABLE operations ADD COLUMN stream_ended INTEGER DEFAULT 0`,
			)
		}
		stmts = append(stmts, `CREATE INDEX IF NOT EXISTS idx_operations_stream_mission_id ON operations(stream_mission_id)`)
		if err = r.runMigration(15, stmts...); err != nil {
			return err
		}
	}

	if version < 16 {
		if err = r.runMigration(16,
			`CREATE INDEX IF NOT EXISTS idx_operations_date ON operations(date)`,
			`CREATE INDEX IF NOT EXISTS idx_operations_conversion_status_id ON operations(conversion_status, id)`,
		); err != nil {
			return err
		}
	}

	if version < 17 {
		// The player index behind player search and profiles. A player is
		// keyed by Steam UID when the recording has one and by lower-cased
		// in-game name otherwise (see PlayerKey), with one row per recording;
		// operation_player_names holds every name they used in it, the first
		// being the row's name. player_index_revision makes the conversion
		// worker index every completed recording once.
		stmts := []string{
			`CREATE TABLE IF NOT EXISTS operation_players (
				operation_id INTEGER NOT NULL,
				player_key TEXT NOT NULL,
				player_uid TEXT NOT NULL DEFAULT '',
				name_key TEXT NOT NULL,
				name TEXT NOT NULL,
				side TEXT NOT NULL DEFAULT '',
				role TEXT NOT NULL DEFAULT '',
				group_name TEXT NOT NULL DEFAULT '',
				kills INTEGER NOT NULL DEFAULT 0,
				vehicle_kills INTEGER NOT NULL DEFAULT 0,
				team_kills INTEGER NOT NULL DEFAULT 0,
				deaths INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY (operation_id, player_key)
			)`,
			`CREATE INDEX IF NOT EXISTS idx_operation_players_player_key ON operation_players(player_key)`,
			`CREATE TABLE IF NOT EXISTS operation_player_names (
				operation_id INTEGER NOT NULL,
				player_key TEXT NOT NULL,
				ordinal INTEGER NOT NULL,
				name_key TEXT NOT NULL,
				name TEXT NOT NULL,
				PRIMARY KEY (operation_id, player_key, ordinal)
			)`,
			`CREATE INDEX IF NOT EXISTS idx_operation_player_names_player_key ON operation_player_names(player_key)`,
			`CREATE INDEX IF NOT EXISTS idx_operation_player_names_name_key ON operation_player_names(name_key)`,
		}
		if !r.hasColumn("operations", "player_index_revision") {
			stmts = append(stmts, `ALTER TABLE operations ADD COLUMN player_index_revision INTEGER DEFAULT 0`)
		}
		if err = r.runMigration(17, stmts...); err != nil {
			return err
		}
	}

	if version < 18 {
		// Saving a streamed recording kept the world name as the producer sent
		// it, so a mixed-case name reached the summary but no world filter.
		// Update lowercases it now, as Store always did; this fixes the rows
		// saved before, as migration 10 did for older ones.
		if err = r.runMigration(18,
			`UPDATE operations SET world_name = LOWER(world_name) WHERE world_name != LOWER(world_name)`,
		); err != nil {
			return err
		}
	}

	if version < 19 {
		// chat_redaction_revision marks a recording whose files are known to
		// hold no #login password; see ChatRedactor.
		var stmts []string
		if !r.hasColumn("operations", "chat_redaction_revision") {
			stmts = append(stmts, `ALTER TABLE operations ADD COLUMN chat_redaction_revision INTEGER NOT NULL DEFAULT 0`)
		}
		if err = r.runMigration(19, stmts...); err != nil {
			return err
		}
	}

	if version < 20 {
		var stmts []string
		if !r.hasColumn("operations", "mission_author_key") {
			stmts = append(stmts, `ALTER TABLE operations ADD COLUMN mission_author_key TEXT NOT NULL DEFAULT ''`)
		}
		if !r.hasColumn("operation_players", "medical_samples") {
			stmts = append(stmts, `ALTER TABLE operation_players ADD COLUMN medical_samples INTEGER NOT NULL DEFAULT 0`)
		}
		if !r.hasColumn("operation_players", "incapacitations") {
			stmts = append(stmts, `ALTER TABLE operation_players ADD COLUMN incapacitations INTEGER NOT NULL DEFAULT 0`)
		}
		stmts = append(stmts, `CREATE INDEX IF NOT EXISTS idx_operations_mission_author ON operations(mission_author_key) WHERE mission_author_key != ''`)
		if err = r.runMigration(20, stmts...); err != nil {
			return err
		}
	}

	if version < 21 {
		var stmts []string
		if !r.hasColumn("operations", "mission_author") {
			stmts = append(stmts, `ALTER TABLE operations ADD COLUMN mission_author TEXT NOT NULL DEFAULT ''`)
		}
		if !r.hasColumn("operations", "statistics_json") {
			stmts = append(stmts, `ALTER TABLE operations ADD COLUMN statistics_json TEXT NOT NULL DEFAULT '{}'`)
		}
		if !r.hasColumn("operation_players", "combat_json") {
			stmts = append(stmts, `ALTER TABLE operation_players ADD COLUMN combat_json TEXT`)
		}
		if err = r.runMigration(21, stmts...); err != nil {
			return err
		}
	}

	if version < 22 {
		// player_index_source records which copy of the recording the player
		// index was read from (see PlayerIndexSource), so that a fallback copy
		// does not replace it while the better copy is unavailable. Indexes
		// stored before have no recorded source.
		var stmts []string
		if !r.hasColumn("operations", "player_index_source") {
			stmts = append(stmts, `ALTER TABLE operations ADD COLUMN player_index_source INTEGER NOT NULL DEFAULT 0`)
		}
		if err = r.runMigration(22, stmts...); err != nil {
			return err
		}
	}

	if version < 23 {
		// player_index_incomplete marks an index to read again because part of
		// the recording was unavailable, so player_index_revision keeps naming
		// the rules the stored index was read with. Until now an incomplete
		// index lowered the revision instead; those indexes are read again as
		// for any older revision. Zero is complete; playerIndexPartial and
		// playerIndexKept tell partial figures from whole ones awaiting a read.
		var stmts []string
		if !r.hasColumn("operations", "player_index_incomplete") {
			stmts = append(stmts, `ALTER TABLE operations ADD COLUMN player_index_incomplete INTEGER NOT NULL DEFAULT 0`)
		}
		if err = r.runMigration(23, stmts...); err != nil {
			return err
		}
	}

	if version < 24 {
		if err = r.runMigration(24, `CREATE TABLE IF NOT EXISTS upload_swaps (
			filename TEXT PRIMARY KEY NOT NULL, stage TEXT NOT NULL
		)`); err != nil {
			return err
		}
	}
	if version < 25 {
		if err = r.runMigration(25, `CREATE TABLE IF NOT EXISTS player_index_artifacts (
			operation_id INTEGER NOT NULL REFERENCES operations(id) ON DELETE CASCADE,
			path TEXT NOT NULL, disk_path TEXT NOT NULL, disk_length INTEGER NOT NULL,
			byte_length INTEGER NOT NULL, sha256 BLOB NOT NULL,
			PRIMARY KEY (operation_id, path)
		)`); err != nil {
			return err
		}
	}
	if version < 26 {
		var stmts []string
		if !r.hasColumn("operations", "mission_duration_inferred") {
			stmts = append(stmts, `ALTER TABLE operations ADD COLUMN mission_duration_inferred INTEGER NOT NULL DEFAULT 0`)
		}
		if !r.hasColumn("player_index_artifacts", "disk_sha256") {
			stmts = append(stmts, `ALTER TABLE player_index_artifacts ADD COLUMN disk_sha256 BLOB NOT NULL DEFAULT x''`)
		}
		if err = r.runMigration(26, stmts...); err != nil {
			return err
		}
	}
	if version < 27 {
		// The agent API's managed keys, its audit trail of admin calls, and
		// the background jobs its admin tools start, so their outcome
		// outlives a restart.
		if err = r.runMigration(27,
			`CREATE TABLE IF NOT EXISTS api_keys (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				name TEXT NOT NULL UNIQUE,
				role TEXT NOT NULL,
				key_hash TEXT NOT NULL UNIQUE,
				key_prefix TEXT NOT NULL,
				tools TEXT NOT NULL DEFAULT '[]',
				created_at TEXT NOT NULL,
				created_by TEXT NOT NULL DEFAULT '',
				expires_at TEXT,
				last_used_at TEXT,
				revoked_at TEXT
			)`,
			`CREATE TABLE IF NOT EXISTS api_audit (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				at TEXT NOT NULL,
				subject TEXT NOT NULL,
				role TEXT NOT NULL,
				action TEXT NOT NULL,
				arguments TEXT NOT NULL DEFAULT '{}',
				status INTEGER NOT NULL,
				ok INTEGER NOT NULL,
				error_code TEXT NOT NULL DEFAULT '',
				duration_ms INTEGER NOT NULL DEFAULT 0,
				client_ip TEXT NOT NULL DEFAULT ''
			)`,
			`CREATE INDEX IF NOT EXISTS api_audit_at ON api_audit (at)`,
			`CREATE TABLE IF NOT EXISTS agent_jobs (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				kind TEXT NOT NULL,
				status TEXT NOT NULL,
				arguments TEXT NOT NULL DEFAULT '{}',
				started_by TEXT NOT NULL DEFAULT '',
				started_at TEXT NOT NULL,
				finished_at TEXT,
				progress TEXT NOT NULL DEFAULT '',
				result TEXT,
				error TEXT NOT NULL DEFAULT ''
			)`,
		); err != nil {
			return err
		}
	}
	if version < 28 {
		// Held the login-token signing key until migration 30.
		if err = r.runMigration(28, `CREATE TABLE IF NOT EXISTS server_secrets (
			name TEXT PRIMARY KEY NOT NULL, value BLOB NOT NULL
		)`); err != nil {
			return err
		}
	}
	if version < 29 {
		// Counters that outlive a restart, such as the run number recording
		// event ids are numbered from.
		if err = r.runMigration(29, `CREATE TABLE IF NOT EXISTS server_counters (
			name TEXT PRIMARY KEY NOT NULL, value INTEGER NOT NULL
		)`); err != nil {
			return err
		}
	}
	if version < 30 {
		// The key signing login tokens was kept here, readable by whoever can
		// read the database. SessionKey generates another one in a private
		// file, so the copies left in old pages and backups sign nothing.
		if err = r.runMigration(30, `DROP TABLE IF EXISTS server_secrets`); err != nil {
			return err
		}
	}
	if version < 31 {
		// Imprint the web server release version and commit hash that ingested,
		// converted, or patched each recording.
		var stmts []string
		if !r.hasColumn("operations", "server_version") {
			stmts = append(stmts, `ALTER TABLE operations ADD COLUMN server_version TEXT NOT NULL DEFAULT ''`)
		}
		if !r.hasColumn("operations", "server_commit") {
			stmts = append(stmts, `ALTER TABLE operations ADD COLUMN server_commit TEXT NOT NULL DEFAULT ''`)
		}
		if err = r.runMigration(31, stmts...); err != nil {
			return err
		}
	}

	return nil
}

// NextCounter increments the counter name, which starts at 0, and returns
// its new value.
func (r *RepoOperation) NextCounter(ctx context.Context, name string) (int64, error) {
	var n int64
	err := r.db.QueryRowContext(ctx, `INSERT INTO server_counters (name, value) VALUES (?, 1)
		ON CONFLICT (name) DO UPDATE SET value = server_counters.value + 1
		RETURNING value`, name).Scan(&n)
	return n, err
}

// SetStreamMission records the producer mission a streamed operation belongs to.
func (r *RepoOperation) SetStreamMission(ctx context.Context, id int64, missionID string) error {
	_, err := r.db.ExecContext(ctx, `UPDATE operations SET stream_mission_id = ? WHERE id = ?`, missionID, id)
	return err
}

// UpdateServerBuildInfo records the web server release version and commit hash
// that last processed or patched the operation.
func (r *RepoOperation) UpdateServerBuildInfo(ctx context.Context, id int64, version, commit string) error {
	_, err := r.db.ExecContext(ctx, `UPDATE operations SET server_version = ?, server_commit = ? WHERE id = ?`, version, commit, id)
	return err
}

// MarkStreamEnded records that a streamed operation was saved through end_mission.
func (r *RepoOperation) MarkStreamEnded(ctx context.Context, id int64) error {
	_, err := r.db.ExecContext(ctx, `UPDATE operations SET stream_ended = 1 WHERE id = ?`, id)
	return err
}

// StreamEnded reports whether a recording of the producer mission was saved
// through end_mission.
func (r *RepoOperation) StreamEnded(ctx context.Context, missionID string) (bool, error) {
	if missionID == "" {
		return false, nil
	}
	var n int
	err := r.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM operations WHERE stream_mission_id = ? AND stream_ended = 1`, missionID).Scan(&n)
	return n > 0, err
}

// StreamSegment is an operation recorded for a producer mission.
type StreamSegment struct {
	ID       int64
	Filename string
}

// StreamSegments returns the operations recorded for the producer mission,
// except the one with id exceptID.
func (r *RepoOperation) StreamSegments(ctx context.Context, missionID string, exceptID int64) ([]StreamSegment, error) {
	return r.streamSegments(ctx, `stream_mission_id = ? AND id != ?`, missionID, exceptID)
}

// UnendedStreamSegments returns the operations recorded for the producer
// mission that were not saved through end_mission, except the one with id
// exceptID: partial and failed recordings, and live ones.
func (r *RepoOperation) UnendedStreamSegments(ctx context.Context, missionID string, exceptID int64) ([]StreamSegment, error) {
	return r.streamSegments(ctx, `stream_mission_id = ? AND id != ? AND stream_ended = 0`, missionID, exceptID)
}

func (r *RepoOperation) streamSegments(ctx context.Context, where string, missionID string, exceptID int64) ([]StreamSegment, error) {
	if missionID == "" {
		return nil, nil
	}
	rows, err := r.db.QueryContext(ctx,
		`SELECT id, filename FROM operations WHERE `+where+` ORDER BY id`, missionID, exceptID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []StreamSegment
	for rows.Next() {
		var s StreamSegment
		if err := rows.Scan(&s.ID, &s.Filename); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// isInvalidStorageName reports whether name is unsafe to use as a recording's
// on-disk storage key. Names like "", ".", ".." or any containing a path
// separator make filepath.Join(dataDir, name) resolve to the data directory
// itself or its parent — catastrophic for os.RemoveAll. Windows drops dots and
// spaces from the end of a path element, so "..." names the data directory
// there too. The upload staging area is no recording's either, in any case.
// Such names must be rejected before any file operation keyed on the filename.
func isInvalidStorageName(name string) bool {
	trimmed := strings.TrimRight(name, ". ")
	return strings.TrimSpace(name) == "" || trimmed == "" ||
		strings.ContainsAny(name, `/\`) ||
		strings.EqualFold(trimmed, uploadStagingDir)
}

// decodeFilename returns the URL-decoded form of name if it contains percent
// escapes that decode to a different string; otherwise it returns name
// unchanged. It is used both by the upload handler (to sanitize incoming
// filenames) and by migration 11 (to repair already-stored ones).
func decodeFilename(name string) string {
	if !strings.Contains(name, "%") {
		return name
	}
	decoded, err := url.PathUnescape(name)
	if err != nil {
		return name
	}
	return decoded
}

// migrateDecodeFilenames URL-decodes filenames stored in the operations table
// and renames the corresponding `<filename>.json.gz` file and `<filename>/`
// directory (created by streaming/converted recordings) under the data
// directory. URL-encoded names like
// `Tavern%20WW2%20-%20Japanese%20Invasion%20of%20Nanjing%20V2_...`
// were leaking through the upload path; this migration repairs existing
// records and storage so the names match what the addon actually sends.
func (r *RepoOperation) migrateDecodeFilenames(version int) error {
	slog.Info("running database migration", "version", version)

	rows, err := r.db.Query(`SELECT id, filename FROM operations WHERE filename LIKE '%\%%' ESCAPE '\'`)
	if err != nil {
		return fmt.Errorf("v%d query: %w", version, err)
	}

	type rename struct {
		id      int64
		oldName string
		newName string
	}
	var renames []rename
	for rows.Next() {
		var id int64
		var oldName string
		if err := rows.Scan(&id, &oldName); err != nil {
			rows.Close()
			return fmt.Errorf("v%d scan: %w", version, err)
		}
		newName := decodeFilename(oldName)
		if newName == oldName {
			continue
		}
		renames = append(renames, rename{id: id, oldName: oldName, newName: newName})
	}
	rows.Close()
	// Next can stop on an error after returning candidates. Require a complete
	// scan before renaming files or recording the migration as applied.
	if err := rows.Err(); err != nil {
		return fmt.Errorf("v%d rows: %w", version, err)
	}

	tx, err := dbBegin(r.db)
	if err != nil {
		return fmt.Errorf("begin v%d migration: %w", version, err)
	}
	defer tx.Rollback()

	for _, rn := range renames {
		// Skip if another row already has the decoded name (would collide).
		var existingID int64
		err := tx.QueryRow(`SELECT id FROM operations WHERE filename = ? AND id != ?`, rn.newName, rn.id).Scan(&existingID)
		if err == nil {
			slog.Warn("v11 skipping rename: target filename already exists in DB",
				"id", rn.id, "old", rn.oldName, "new", rn.newName, "existing_id", existingID)
			continue
		} else if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("v%d collision check: %w", version, err)
		}

		if r.dataDir != "" {
			if err := renameMissionPaths(r.dataDir, rn.oldName, rn.newName); err != nil {
				return fmt.Errorf("v%d rename %q -> %q: %w", version, rn.oldName, rn.newName, err)
			}
		}

		if _, err := tx.Exec(`UPDATE operations SET filename = ? WHERE id = ?`, rn.newName, rn.id); err != nil {
			return fmt.Errorf("v%d update id %d: %w", version, rn.id, err)
		}
		slog.Info("v11 renamed recording", "id", rn.id, "old", rn.oldName, "new", rn.newName)
	}

	if _, err := tx.Exec(`INSERT INTO version (db) VALUES (?)`, version); err != nil {
		return fmt.Errorf("v%d set version: %w", version, err)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	slog.Info("database migration completed", "version", version, "renamed", len(renames))
	return nil
}

// renameMissionPaths renames `<dataDir>/<old>.json.gz` -> `<dataDir>/<new>.json.gz`
// and `<dataDir>/<old>/` -> `<dataDir>/<new>/`. Missing source paths are not
// errors. If a destination already exists, the rename is skipped with a
// warning to avoid clobbering data.
func renameMissionPaths(dataDir, oldName, newName string) error {
	oldGz := filepath.Join(dataDir, oldName+".json.gz")
	newGz := filepath.Join(dataDir, newName+".json.gz")
	if err := safeRename(oldGz, newGz); err != nil {
		return err
	}

	oldDir := filepath.Join(dataDir, oldName)
	newDir := filepath.Join(dataDir, newName)
	if err := safeRename(oldDir, newDir); err != nil {
		return err
	}
	return nil
}

func safeRename(oldPath, newPath string) error {
	srcInfo, err := os.Lstat(oldPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if _, err := os.Lstat(newPath); err == nil {
		slog.Warn("rename target already exists, skipping",
			"old", oldPath, "new", newPath, "is_dir", srcInfo.IsDir())
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return os.Rename(oldPath, newPath)
}

func (r *RepoOperation) GetTypes(ctx context.Context) ([]string, error) {
	rows, err := r.db.QueryContext(ctx, `
		SELECT DISTINCT tag FROM operations
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var (
		t    string
		tags = []string{}
	)
	for rows.Next() {
		rows.Scan(&t)
		tags = append(tags, t)
	}
	return tags, rows.Err()
}

// execer is satisfied by both *sql.DB and *sql.Tx, letting insertOperation run
// either standalone or inside a transaction.
type execer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

// insertOperation inserts a single operation row using the given executor and
// sets operation.ID to the new auto-generated ID.
func (r *RepoOperation) insertOperation(ctx context.Context, ex execer, operation *Operation) error {
	operation.WorldName = strings.ToLower(operation.WorldName)
	storageFormat := operation.StorageFormat
	if storageFormat == "" {
		storageFormat = "json"
	}
	conversionStatus := operation.ConversionStatus
	if conversionStatus == "" {
		conversionStatus = ConversionStatusPending
	}
	schemaVersion := operation.SchemaVersion
	if schemaVersion == 0 {
		schemaVersion = 1
	}

	sideJSON := marshalSideComposition(operation.SideComposition)

	query := `
		INSERT INTO operations
			(world_name, mission_name, mission_duration, filename, date, tag, storage_format, conversion_status, schema_version, chunk_count, player_count, kill_count, side_composition, player_kill_count, focus_start, focus_end, stats_revision, server_version, server_commit)
		VALUES
			($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
	`
	result, err := ex.ExecContext(
		ctx,
		query,
		operation.WorldName,
		operation.MissionName,
		operation.MissionDuration,
		operation.Filename,
		operation.Date,
		operation.Tag,
		storageFormat,
		conversionStatus,
		schemaVersion,
		operation.ChunkCount,
		operation.PlayerCount,
		operation.KillCount,
		sideJSON,
		operation.PlayerKillCount,
		operation.FocusStart,
		operation.FocusEnd,
		operation.StatsRevision,
		operation.ServerVersion,
		operation.ServerCommit,
	)
	if err != nil {
		return err
	}

	id, err := result.LastInsertId()
	if err != nil {
		return err
	}
	operation.ID = id

	return nil
}

func (r *RepoOperation) Store(ctx context.Context, operation *Operation) error {
	return r.insertOperation(ctx, r.db, operation)
}

// StoreReplacingByFilename inserts the operation, atomically removing any
// existing row with the same filename first. This implements upload "replace"
// semantics (filename is the unique on-disk storage key) without a window in
// which a failed insert could leave the previous recording deleted: if the
// insert fails, the transaction rolls back and the old row is preserved. On
// success operation.ID is set to the new row's ID.
func (r *RepoOperation) StoreReplacingByFilename(ctx context.Context, operation *Operation) error {
	return r.storeReplacingByFilename(ctx, operation, "")
}

func (r *RepoOperation) storeReplacingByFilename(ctx context.Context, operation *Operation, uploadStage string) error {
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	// Drop the replaced recording's marker blacklist entries too — they are keyed
	// by operation_id with no cascade, so they would otherwise orphan.
	if _, err := tx.ExecContext(ctx,
		`DELETE FROM marker_blacklist WHERE operation_id IN (SELECT id FROM operations WHERE filename = ?)`,
		operation.Filename); err != nil {
		return err
	}
	if err := deletePlayerIndex(ctx, tx, `IN (SELECT id FROM operations WHERE filename = ?)`, operation.Filename); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM operations WHERE filename = ?`, operation.Filename); err != nil {
		return err
	}
	if err := r.insertOperation(ctx, tx, operation); err != nil {
		return err
	}
	if uploadStage != "" {
		if err := clearUploadSwap(ctx, tx, operation.Filename, uploadStage); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// Select returns the recordings matching filter, ordered and paged as it asks.
// The caller validates Sort and Dir; an unknown Sort keeps id order. After
// starts the page right behind the recording a cursor names, by its order
// rather than a count, so recordings added or deleted meanwhile neither repeat
// one nor skip one.
func (r *RepoOperation) Select(ctx context.Context, filter Filter) ([]Operation, error) {
	where, args := filter.where()

	order, after := "id ASC", "id > ?"
	sort, sorted := operationSorts[filter.Sort]
	if sorted {
		dir, cmp := "ASC", ">"
		if filter.Dir == "desc" {
			dir, cmp = "DESC", "<"
		}
		order = sort.column + " " + dir + ", id " + dir
		after = "(" + sort.column + ", id) " + cmp + " (" + sort.bound + ", ?)"
	}
	if filter.After != "" {
		cursor, err := decodeCursor(filter.After)
		if err != nil {
			return nil, err
		}
		where += " AND " + after
		if sorted {
			args = append(args, cursor.Value)
		}
		args = append(args, cursor.ID)
	}

	query := `SELECT ` + operationColumns + ` FROM operations WHERE ` + where + ` ORDER BY ` + order
	if filter.Limit > 0 {
		query += ` LIMIT ? OFFSET ?`
		args = append(args, filter.Limit, filter.Offset)
	}

	rows, err := r.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	return r.scan(ctx, rows)
}

// Count returns how many recordings match filter, ignoring its page.
func (r *RepoOperation) Count(ctx context.Context, filter Filter) (int, error) {
	where, args := filter.where()
	var n int
	err := r.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM operations WHERE `+where, args...).Scan(&n)
	return n, err
}

// where builds the WHERE clause shared by Select and Count.
func (f Filter) where() (string, []any) {
	older := f.Older
	if older == "" {
		older = "9999-12-31"
	}
	newer := f.Newer
	if newer == "" {
		newer = "0000-01-01"
	}

	clauses := []string{
		`mission_name LIKE '%' || ? || '%'`,
		`date <= ?`,
		`date >= ?`,
		`tag LIKE '%' || ? || '%'`,
	}
	args := []any{f.Name, older, newer, f.Tag}

	if f.nameExact != nil {
		clauses = append(clauses, `ocap_name_equals(mission_name, ?)`)
		args = append(args, *f.nameExact)
	}

	if f.Query != "" {
		match := `instr(ocap_fold(mission_name), ?) > 0 OR instr(ocap_fold(world_name), ?) > 0 OR instr(ocap_fold(mission_author), ?) > 0`
		q := foldText(f.Query)
		args = append(args, q, q, q)
		if len(f.queryWorlds) > 0 {
			match += ` OR world_name IN (` + placeholders(len(f.queryWorlds)) + `)`
			for _, w := range f.queryWorlds {
				args = append(args, w)
			}
		}
		clauses = append(clauses, `(`+match+`)`)
	}
	if len(f.Worlds) > 0 {
		clauses = append(clauses, `world_name IN (`+placeholders(len(f.Worlds))+`)`)
		for _, w := range f.Worlds {
			args = append(args, strings.ToLower(w))
		}
	}
	if f.Filename != "" {
		clauses = append(clauses, `filename = ?`)
		args = append(args, f.Filename)
	}
	if f.TagExact != "" {
		clauses = append(clauses, `tag = ?`)
		args = append(args, f.TagExact)
	}
	if f.Player != "" {
		clauses = append(clauses, `id IN (SELECT operation_id FROM operation_player_names WHERE name_key = ?)`)
		args = append(args, NameKey(f.Player))
	}
	if f.PlayerUID != "" {
		clauses = append(clauses, `id IN (SELECT operation_id FROM operation_players WHERE player_key = ?)`)
		args = append(args, PlayerKey(f.PlayerUID, ""))
	}
	if f.SinceID > 0 {
		clauses = append(clauses, `id > ?`)
		args = append(args, f.SinceID)
	}

	return strings.Join(clauses, " AND "), args
}

// placeholders returns n comma-separated SQL placeholders.
func placeholders(n int) string {
	return strings.TrimSuffix(strings.Repeat("?,", n), ",")
}

func (*RepoOperation) scan(ctx context.Context, rows *sql.Rows) ([]Operation, error) {
	var (
		o       = Operation{}
		ops     = []Operation{}
		sideRaw string
	)
	for rows.Next() {
		err := rows.Scan(
			&o.ID,
			&o.WorldName,
			&o.MissionName,
			&o.MissionDuration,
			&o.Filename,
			&o.Date,
			&o.Tag,
			&o.StorageFormat,
			&o.ConversionStatus,
			&o.SchemaVersion,
			&o.ChunkCount,
			&o.PlayerCount,
			&o.KillCount,
			&sideRaw,
			&o.PlayerKillCount,
			&o.FocusStart,
			&o.FocusEnd,
			&o.MissionAuthor,
			&o.StatsRevision,
			&o.ServerVersion,
			&o.ServerCommit,
		)
		if err != nil {
			return nil, err
		}
		o.MissionDuration = finiteDuration(o.MissionDuration)
		o.SideComposition = unmarshalSideComposition(sideRaw)
		ops = append(ops, o)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return ops, nil
}

// GetByID retrieves a single operation by its ID
func (r *RepoOperation) GetByID(ctx context.Context, id string) (*Operation, error) {
	row := r.db.QueryRowContext(ctx,
		`SELECT `+operationColumns+`
		 FROM operations WHERE id = ?`, id)

	return scanOperationRow(row)
}

func scanOperationRow(row *sql.Row) (*Operation, error) {
	var op Operation
	var sideRaw string
	err := row.Scan(&op.ID, &op.WorldName, &op.MissionName, &op.MissionDuration,
		&op.Filename, &op.Date, &op.Tag, &op.StorageFormat, &op.ConversionStatus, &op.SchemaVersion, &op.ChunkCount,
		&op.PlayerCount, &op.KillCount, &sideRaw, &op.PlayerKillCount, &op.FocusStart, &op.FocusEnd, &op.MissionAuthor, &op.StatsRevision,
		&op.ServerVersion, &op.ServerCommit)
	if err != nil {
		return nil, err
	}
	op.MissionDuration = finiteDuration(op.MissionDuration)
	op.SideComposition = unmarshalSideComposition(sideRaw)
	return &op, nil
}

// GetByFilename retrieves a single operation by its filename
func (r *RepoOperation) GetByFilename(ctx context.Context, filename string) (*Operation, error) {
	row := r.db.QueryRowContext(ctx,
		`SELECT `+operationColumns+`
		 FROM operations WHERE filename = ?`, filename)

	return scanOperationRow(row)
}

// SelectPending returns operations with pending conversion status
func (r *RepoOperation) SelectPending(ctx context.Context, limit int) ([]Operation, error) {
	return r.SelectPendingAfter(ctx, 0, limit)
}

// SelectPendingAfter returns pending operations with id greater than afterID.
func (r *RepoOperation) SelectPendingAfter(ctx context.Context, afterID int64, limit int) ([]Operation, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT `+operationColumns+`
		 FROM operations
		 WHERE conversion_status = 'pending' AND id > ?
		 ORDER BY id ASC
		 LIMIT ?`, afterID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	return r.scan(ctx, rows)
}

// SelectAll returns all operations for conversion
func (r *RepoOperation) SelectAll(ctx context.Context) ([]Operation, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT `+operationColumns+`
		 FROM operations
		 ORDER BY id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	return r.scan(ctx, rows)
}

// SelectByStatus returns operations with a specific conversion status
func (r *RepoOperation) SelectByStatus(ctx context.Context, status string) ([]Operation, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT `+operationColumns+`
		 FROM operations
		 WHERE conversion_status = ?
		 ORDER BY id ASC`, status)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	return r.scan(ctx, rows)
}

// ResetConversionStatus resets all operations with fromStatus to toStatus
func (r *RepoOperation) ResetConversionStatus(ctx context.Context, fromStatus, toStatus string) (int64, error) {
	result, err := r.db.ExecContext(ctx,
		`UPDATE operations SET conversion_status = ? WHERE conversion_status = ?`, toStatus, fromStatus)
	if err != nil {
		return 0, err
	}
	return result.RowsAffected()
}

// Delete removes an operation record with its player index and marker
// blacklist rows, in one transaction, as StoreReplacingByFilename does: when
// any of it fails, nothing is removed, and an index job cannot write between
// the index and the row going, which would leave its players searchable.
func (r *RepoOperation) Delete(ctx context.Context, id int64) error {
	tx, err := dbBegin(r.db)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	if _, err := tx.ExecContext(ctx, `DELETE FROM marker_blacklist WHERE operation_id = ?`, id); err != nil {
		return err
	}
	if err := deletePlayerIndex(ctx, tx, `= ?`, id); err != nil {
		return err
	}
	if hook := repoTestHooks.afterIndexDeleted; hook != nil {
		hook()
	}
	result, err := tx.ExecContext(ctx, `DELETE FROM operations WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if rows, _ := result.RowsAffected(); rows == 0 {
		return ErrNotFound
	}
	return tx.Commit()
}

// focusEdit changes one end of the focus range when Set; a nil Frame clears it.
type focusEdit struct {
	Set   bool
	Frame *int64
}

// operationEdit names the metadata to change. A nil field stays as it is.
type operationEdit struct {
	MissionName, Tag, Date *string
	FocusStart, FocusEnd   focusEdit
}

// errFocusRange refuses an edit that would leave half or an inverted range.
var errFocusRange = errors.New("invalid focus range")

// EditOperation applies edit and returns the recording as it then is, or
// sql.ErrNoRows when there is none. Only the named columns are written, so two
// edits of different fields both last. The range is checked after the write,
// in the same transaction: one end may come from another edit.
func (r *RepoOperation) EditOperation(ctx context.Context, id int64, edit operationEdit) (*Operation, error) {
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	op, err := scanOperationRow(tx.QueryRowContext(ctx, `UPDATE operations SET
			mission_name = COALESCE(?1, mission_name), tag = COALESCE(?2, tag), date = COALESCE(?3, date),
			focus_start = CASE WHEN ?4 THEN ?5 ELSE focus_start END,
			focus_end = CASE WHEN ?6 THEN ?7 ELSE focus_end END
		WHERE id = ?8 RETURNING `+operationColumns,
		edit.MissionName, edit.Tag, edit.Date, edit.FocusStart.Set, edit.FocusStart.Frame, edit.FocusEnd.Set, edit.FocusEnd.Frame, id))
	if err != nil {
		return nil, err
	}
	if edit.FocusStart.Set || edit.FocusEnd.Set {
		if (op.FocusStart == nil) != (op.FocusEnd == nil) {
			return nil, fmt.Errorf("%w: focusStart and focusEnd must both be present or both absent", errFocusRange)
		}
		if op.FocusStart != nil && *op.FocusStart >= *op.FocusEnd {
			return nil, fmt.Errorf("%w: focusStart must be less than focusEnd", errFocusRange)
		}
	}
	return op, tx.Commit()
}

// UpdateConversionStatus updates the conversion status for an operation
func (r *RepoOperation) UpdateConversionStatus(ctx context.Context, id int64, status string) error {
	_, err := r.db.ExecContext(ctx,
		`UPDATE operations SET conversion_status = ? WHERE id = ?`, status, id)
	return err
}

// TransitionConversionStatus changes the state only if it still matches the
// state the caller observed.
func (r *RepoOperation) TransitionConversionStatus(ctx context.Context, id int64, fromStatus, toStatus string) error {
	_, err := r.db.ExecContext(ctx, `UPDATE operations SET conversion_status = ? WHERE id = ? AND conversion_status = ?`, toStatus, id, fromStatus)
	return err
}

// ClaimConversion marks a pending recording as being converted. With
// allowCompletedJSON it also lets a completed JSON recording through, whose
// status it leaves alone: the recording stays ready to play from that copy
// until the conversion commits, and after one that fails or is interrupted. The
// publication reservation the caller holds keeps a second converter out. It
// reports false when another converter has claimed or converted the row.
func (r *RepoOperation) ClaimConversion(ctx context.Context, id int64, allowCompletedJSON bool) (bool, error) {
	res, err := r.db.ExecContext(ctx,
		`UPDATE operations SET conversion_status = CASE conversion_status WHEN ?1 THEN ?1 ELSE ?2 END WHERE id = ?3
		 AND (conversion_status IN (?4, '') OR (?5 AND conversion_status = ?1 AND storage_format = 'json'))`,
		ConversionStatusCompleted, ConversionStatusConverting, id, ConversionStatusPending, allowCompletedJSON)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n == 1, err
}

// MarkConverting marks a recording as being converted unless it is ready to
// play or still being recorded: a conversion of one that is ready is optional
// and does not take it out of the recording list, whatever becomes of it.
func (r *RepoOperation) MarkConverting(ctx context.Context, id int64) error {
	_, err := r.db.ExecContext(ctx, `UPDATE operations SET conversion_status = ? WHERE id = ? AND conversion_status NOT IN (?, ?)`,
		ConversionStatusConverting, id, ConversionStatusCompleted, ConversionStatusStreaming)
	return err
}

// UpdateStorageFormat updates the storage format for an operation
func (r *RepoOperation) UpdateStorageFormat(ctx context.Context, id int64, format string) error {
	_, err := r.db.ExecContext(ctx,
		`UPDATE operations SET storage_format = ? WHERE id = ?`, format, id)
	return err
}

// ErrRecordingBusy refuses a change to a recording that is being streamed,
// converted or replaced.
var ErrRecordingBusy = errors.New("the recording is being recorded, converted or replaced; retry when that has finished")

// SetStorageFormat records the format an admin says a recording is stored in
// and returns the recording, or sql.ErrNoRows when there is none. The
// reservation waits for a conversion in this process. The conditions are part
// of the write because the convert CLI runs beside the server.
func (r *RepoOperation) SetStorageFormat(ctx context.Context, id int64, format string) (*Operation, error) {
	idText := strconv.FormatInt(id, 10)
	op, err := r.GetByID(ctx, idText)
	if err != nil {
		return nil, err
	}
	defer r.holdPublication(op.Filename)()
	paths := publicationPaths(op.Filename)
	updated, err := scanOperationRow(r.db.QueryRowContext(ctx, `UPDATE operations SET storage_format = ?4
		WHERE id = ?5 AND conversion_status NOT IN (?6, ?7) AND NOT `+overlappingUploadSwap+` RETURNING `+operationColumns,
		paths[0], paths[1], paths[2], format, id, ConversionStatusStreaming, ConversionStatusConverting))
	if !errors.Is(err, sql.ErrNoRows) {
		return updated, err
	}
	if _, err := r.GetByID(ctx, idText); err != nil {
		return nil, err // an upload replaced the recording while this waited
	}
	return nil, ErrRecordingBusy
}

// UpdateSchemaVersion updates the schema version for an operation
func (r *RepoOperation) UpdateSchemaVersion(ctx context.Context, id int64, version uint32) error {
	_, err := r.db.ExecContext(ctx,
		`UPDATE operations SET schema_version = ? WHERE id = ?`, version, id)
	return err
}

// UpdateStreamingMeta updates duration and player count for a live streaming operation.
func (r *RepoOperation) UpdateStreamingMeta(ctx context.Context, id int64, duration float64, playerCount int) error {
	_, err := r.db.ExecContext(ctx,
		`UPDATE operations SET mission_duration = ?, player_count = ? WHERE id = ? AND conversion_status = ?`,
		duration, playerCount, id, ConversionStatusStreaming)
	return err
}

// UpdateMissionDuration updates the mission duration for an operation
func (r *RepoOperation) UpdateMissionDuration(ctx context.Context, id int64, duration float64) error {
	_, err := r.db.ExecContext(ctx,
		`UPDATE operations SET mission_duration = ?, mission_duration_inferred = 0 WHERE id = ?`, duration, id)
	return err
}

// UpdateChunkCount updates the chunk count for an operation
func (r *RepoOperation) UpdateChunkCount(ctx context.Context, id int64, count int) error {
	_, err := r.db.ExecContext(ctx,
		`UPDATE operations SET chunk_count = ? WHERE id = ?`, count, id)
	return err
}

// UpdateOperationStats updates player count, kill count, player kill count and side composition for an operation
func (r *RepoOperation) UpdateOperationStats(ctx context.Context, id int64, playerCount, killCount, playerKillCount int, sideComposition SideComposition) error {
	return updateOperationStats(ctx, r.db, id, playerCount, killCount, playerKillCount, sideComposition)
}

func updateOperationStats(ctx context.Context, db execer, id int64, playerCount, killCount, playerKillCount int, sideComposition SideComposition) error {
	_, err := db.ExecContext(ctx,
		`UPDATE operations SET player_count = ?, kill_count = ?, player_kill_count = ?, side_composition = ?, stats_revision = ? WHERE id = ?`,
		playerCount, killCount, playerKillCount, marshalSideComposition(sideComposition), CurrentStatsRevision, id)
	return err
}

func marshalSideComposition(sc SideComposition) string {
	if len(sc) == 0 {
		return "{}"
	}
	data, _ := json.Marshal(sc)
	return string(data)
}

func unmarshalSideComposition(raw string) SideComposition {
	if raw == "" || raw == "{}" {
		return nil
	}
	// Try new format first: {"WEST":{"players":2,"units":100}}
	var sc SideComposition
	if err := json.Unmarshal([]byte(raw), &sc); err == nil {
		return sc
	}
	// Fall back to old format: {"WEST":100}
	var legacy map[string]int
	if err := json.Unmarshal([]byte(raw), &legacy); err != nil {
		slog.Warn("failed to unmarshal side_composition", "raw", raw, "error", err)
		return nil
	}
	sc = make(SideComposition, len(legacy))
	for side, count := range legacy {
		sc[side] = SideCounts{Players: 0, Units: count}
	}
	return sc
}

// Update writes the mutable metadata for an existing operation.
// The world name is lowercased, as Store does, so the world filter matches it.
func (r *RepoOperation) Update(ctx context.Context, op *Operation) error {
	_, err := updateOperation(ctx, r.db, op)
	return err
}

func updateOperation(ctx context.Context, db execer, op *Operation) (sql.Result, error) {
	return db.ExecContext(ctx, `
		UPDATE operations SET
			world_name = ?, mission_name = ?, mission_duration = ?, filename = ?,
			date = ?, tag = ?, storage_format = ?, conversion_status = ?,
			schema_version = ?, chunk_count = ?, focus_start = ?, focus_end = ?
		WHERE id = ?`,
		strings.ToLower(op.WorldName), op.MissionName, op.MissionDuration, op.Filename,
		op.Date, op.Tag, op.StorageFormat, op.ConversionStatus,
		op.SchemaVersion, op.ChunkCount, op.FocusStart, op.FocusEnd, op.ID)
}

// SaveFinalizedStream commits the final counters and status together.
// Advancing the stats revision distinguishes the final counts from live ones.
func (r *RepoOperation) SaveFinalizedStream(ctx context.Context, op *Operation, playerCount, killCount, playerKillCount int, sideComposition SideComposition) error {
	op.PlayerCount = playerCount
	op.KillCount = killCount
	op.PlayerKillCount = playerKillCount
	op.SideComposition = sideComposition
	op.StatsRevision = CurrentStatsRevision

	if op.ID == 0 {
		return r.Store(ctx, op)
	}
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	result, err := updateOperation(ctx, tx, op)
	if err != nil {
		return err
	}
	if rows, _ := result.RowsAffected(); rows == 0 {
		return ErrNotFound
	}
	if err := updateOperationStats(ctx, tx, op.ID, playerCount, killCount, playerKillCount, sideComposition); err != nil {
		return err
	}
	return tx.Commit()
}

// SelectStatsBackfill returns completed operations whose derived stats are stale
// or missing. stats_revision is bumped by UpdateOperationStats so each
// computeStats change is applied once, including recordings that already have
// a player_count (they would otherwise keep the pre-VIRTUAL composition forever).
func (r *RepoOperation) SelectStatsBackfill(ctx context.Context) ([]Operation, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT `+operationColumns+`
		 FROM operations
		 WHERE conversion_status = 'completed' AND stats_revision < ?
		 ORDER BY id ASC`, CurrentStatsRevision)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	return r.scan(ctx, rows)
}
