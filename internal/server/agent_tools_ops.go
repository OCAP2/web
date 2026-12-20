package server

import (
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json/jsontext"
	json "encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/OCAP2/web/internal/maptool"
	"github.com/OCAP2/web/internal/storage"
)

// Operational tools: live streams, map imports, API keys, the audit log,
// the archive's consistency, and recording events.

const (
	maxArchiveItems = 100
	defaultAuditLog = 50
	// orphanMinAge keeps cleanup away from files an upload or stream is
	// still writing.
	orphanMinAge     = 10 * time.Minute
	defaultEventList = 50
	maxEventList     = eventReplaySize
)

// archiveRemoveAll removes an unlisted recording; tests replace it.
var archiveRemoveAll = os.RemoveAll

var cleanupActions = []string{"deleteMissingRows", "removeOrphanFiles", "retryFailed", "reindexStale"}

func (h *Handler) opsAgentTools() []*agentTool {
	return []*agentTool{
		{
			Name: "recent_events", Title: "Recent recording events", Access: roleViewer,
			Description: "Recording events of the last moments: added, saved, completed, failed and deleted recordings, oldest first. Pass the lastId of a previous answer as sinceId to get only what is new. gap is true when events after sinceId may be lost, because it is too old or the server restarted. The events URL streams them live as server-sent events.",
			Params: []agentParam{
				{Name: "sinceId", Type: paramInteger, Minimum: intPtr(0), Maximum: intPtr(maxEventCursor), Default: 0, Description: "Only events after this id"},
				{Name: "types", Type: paramArray, Enum: recordingEventTypes, Description: "Event types; omitted selects all"},
				{Name: "limit", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(maxEventList), Default: defaultEventList, Description: "Events to return"},
			},
			Run: h.toolRecentEvents,
		},
		{
			Name: "list_live_sessions", Title: "Live recording sessions", Access: roleAdmin,
			Description: "Missions being recorded right now: producer, recording, whether the producer is connected, envelopes received and event counts; and recordings marked streaming that no session feeds.",
			Run:         h.toolListLiveSessions,
		},
		{
			Name: "finalize_live_session", Title: "Finalize a live session", Access: roleAdmin, Mutates: true,
			Description: "Save a stuck live recording as partial now, as if its producer had stayed away past the resume grace. Pass exactly one session selector. A connected producer is disconnected; one that resumes later starts a new recording.",
			Params: []agentParam{
				{Name: "missionId", Type: paramString, Description: "The session's mission id from list_live_sessions"},
				{Name: "id", Type: paramInteger, Minimum: intPtr(1), Description: "Or the recording id the session writes"},
			},
			Run: h.toolFinalizeLiveSession,
		},
		{
			Name: "import_map", Title: "Import a map", Access: roleAdmin, Mutates: true,
			Description: "Import a grad_meh map export copied to the server's map import directory, a .zip or a directory, as the map manager's upload does. Runs as a map tool job; maptool_status follows it.",
			Params:      []agentParam{{Name: "path", Type: paramString, Required: true, Description: "The export .zip or directory, inside api.mapImportDir: relative to it, or absolute"}},
			Run:         h.toolImportMap,
		},
		{
			Name: "restyle_maps", Title: "Restyle maps", Access: roleAdmin, Mutates: true, Idempotent: true,
			Description: "Rebuild the style of every installed map, after a map tool update. Runs as a map tool job.",
			Run:         h.toolRestyleMaps,
		},
		{
			Name: "cancel_map_job", Title: "Cancel a map job", Access: roleAdmin, Mutates: true,
			Description: "Cancel a running or queued map tool job.",
			Params:      []agentParam{{Name: "id", Type: paramString, Required: true, Description: "Job id from maptool_status"}},
			Run:         h.toolCancelMapJob,
		},
		{
			Name: "delete_map", Title: "Delete a map", Access: roleAdmin, Mutates: true, Destructive: true,
			Description: "Delete an installed map and its tiles.",
			Params:      []agentParam{{Name: "name", Type: paramString, Required: true, Description: "World name from list_worlds"}},
			Run:         h.toolDeleteMap,
		},
		{
			Name: "list_api_keys", Title: "List API keys", Access: roleAdmin,
			Description: "The managed API keys: name, role, the tools a key is limited to, expiry, last use and whether it is active. Keys from setting.json are counted, not listed.",
			Run:         h.toolListAPIKeys,
		},
		{
			Name: "create_api_key", Title: "Create an API key", Access: roleAdmin, Mutates: true,
			Description: "Create an API key. The answer holds the key, which is shown this once. A key limited to tools can call only those agent tools and no REST route, and cannot create keys. A key created by an expiring key expires no later than it.",
			Params: []agentParam{
				{Name: "name", Type: paramString, Required: true, Description: "A unique name, such as the bot or script that uses it"},
				{Name: "role", Type: paramString, Required: true, Enum: []string{roleViewer, roleAdmin}, Description: "The key's role"},
				{Name: "tools", Type: paramArray, NonBlankItems: true, Description: "Limit the key to these agent tools. Omit or pass an empty array to grant the full role, including REST access."},
				{Name: "expiresInDays", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(3650), Description: "Days until the key expires; omitted never expires"},
			},
			Example: map[string]any{"name": "discord-bot", "role": "viewer", "tools": []string{"recent_events", "get_recording"}},
			Run:     h.toolCreateAPIKey,
		},
		{
			Name: "revoke_api_key", Title: "Revoke an API key", Access: roleAdmin, Mutates: true, Destructive: true, Idempotent: true,
			Description: "Revoke a managed API key for good.",
			Params:      []agentParam{{Name: "id", Type: paramInteger, Required: true, Minimum: intPtr(1), Description: "Key id from list_api_keys"}},
			Run:         h.toolRevokeAPIKey,
		},
		{
			Name: "audit_log", Title: "Audit log", Access: roleAdmin,
			Description: "Who called which admin or state-changing tool or admin route, with which arguments and how it ended, newest first; page with beforeId.",
			Params: []agentParam{
				{Name: "subject", Type: paramString, Description: "Caller contains, such as key:discord-bot or login:"},
				{Name: "action", Type: paramString, Description: "Tool name or route contains"},
				{Name: "failed", Type: paramBoolean, Default: false, Description: "Only calls that failed or were refused"},
				{Name: "limit", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(maxAuditPage), Default: defaultAuditLog, Description: "Entries to return"},
				{Name: "beforeId", Type: paramInteger, Minimum: intPtr(1), Description: "Only entries older than this id: nextBeforeId of the previous page"},
			},
			Run: h.toolAuditLog,
		},
		{
			Name: "check_archive", Title: "Check the archive", Access: roleAdmin, Expensive: true,
			Description: "Check that the recording list and the data directory agree: listed recordings without files, files no recording lists, failed conversions, and recordings whose stats or player index are out of date.",
			Run:         h.toolCheckArchive,
		},
		{
			Name: "cleanup_archive", Title: "Clean up the archive", Access: roleAdmin, Mutates: true, Destructive: true, Expensive: true,
			Description: "Fix what check_archive finds: delete listings without files, remove unlisted files, queue failed conversions again, and reindex stale recordings. dryRun defaults to true and only reports what would change.",
			Params: []agentParam{
				{Name: "actions", Type: paramArray, Required: true, Enum: cleanupActions, Description: "What to fix"},
				{Name: "dryRun", Type: paramBoolean, Default: true, Description: "Report without changing anything"},
			},
			Example: map[string]any{"actions": []string{"retryFailed", "reindexStale"}, "dryRun": true},
			Run:     h.toolCleanupArchive,
		},
	}
}

func (h *Handler) toolRecentEvents(ctx context.Context, call *agentCall) (*agentResult, error) {
	types := call.strs("types")
	var events []recordingEvent
	replay := h.events.replay(int64(call.integer("sinceId")))
	for _, evt := range replay.Events {
		if len(types) == 0 || slices.Contains(types, evt.Type) {
			events = append(events, evt)
		}
	}
	// The cursor covers what this answer looked at, and nothing published
	// since: the last event returned when the limit cut the list short, else
	// the newest there was when the buffer was read.
	last := replay.Last
	if limit := call.integer("limit"); len(events) > limit {
		events = events[:limit]
		last = events[limit-1].ID
	}
	summary := fmt.Sprintf("%d recording events.", len(events))
	if replay.Gap {
		summary += " Events after sinceId may be missing: search_recordings shows what the archive holds now."
	}
	return &agentResult{
		Summary: summary,
		Data: map[string]any{"events": nonNil(events), "lastId": last, "gap": replay.Gap,
			"stream": h.absoluteURL(call.r, agentBasePath+"/events"), "types": recordingEventTypes},
		Next: []agentNext{{Tool: "recent_events", Arguments: map[string]any{"sinceId": last}, Reason: "what happens next"}},
	}, nil
}

// liveSession is a live recording session as list_live_sessions shows it.
type liveSession struct {
	MissionID   string         `json:"missionId"`
	Producer    string         `json:"producer"`
	RecordingID int64          `json:"recordingId"`
	MissionName string         `json:"missionName,omitempty"`
	WorldName   string         `json:"worldName,omitempty"`
	Connected   bool           `json:"connected"`
	Recovered   bool           `json:"recovered"`
	LastSeq     uint64         `json:"lastSeq"`
	Gap         bool           `json:"gap"`
	Counts      map[string]int `json:"counts"`
}

func (h *Handler) toolListLiveSessions(ctx context.Context, call *agentCall) (*agentResult, error) {
	streaming, err := h.repoOperation.SelectByStatus(ctx, ConversionStatusStreaming)
	if err != nil {
		return nil, err
	}
	byID := map[int64]Operation{}
	for _, op := range streaming {
		byID[op.ID] = op
	}
	sessions := []liveSession{}
	fed := map[int64]bool{}
	for _, ss := range h.streamRegistry().all() {
		ss.mu.Lock()
		session := liveSession{MissionID: ss.missionID, Producer: ss.producer, RecordingID: ss.opID, Connected: ss.owner != nil,
			Recovered: ss.recovered.Load(), LastSeq: ss.lastSeq.Load(), Gap: ss.gap, Counts: maps.Clone(ss.counts)}
		done := ss.done
		ss.mu.Unlock()
		if done {
			continue
		}
		op := byID[ss.opID]
		session.MissionName, session.WorldName = op.MissionName, op.WorldName
		fed[ss.opID] = true
		sessions = append(sessions, session)
	}
	slices.SortFunc(sessions, func(a, b liveSession) int { return strings.Compare(a.MissionID, b.MissionID) })
	unfed := []agentRecording{}
	for _, op := range streaming {
		if !fed[op.ID] {
			unfed = append(unfed, h.recordingView(call.r, op))
		}
	}
	return &agentResult{
		Summary: fmt.Sprintf("%d live sessions; %d streaming recordings without a resumable session.", len(sessions), len(unfed)),
		Data: map[string]any{"sessions": sessions, "withoutSession": unfed, "activeStreams": h.streamRegistry().activeCount(),
			"note": "a recording without a resumable session is fed by an older producer over its own connection, or was left behind"},
	}, nil
}

func (h *Handler) toolFinalizeLiveSession(ctx context.Context, call *agentCall) (*agentResult, error) {
	missionID, id := call.str("missionId"), int64(call.integer("id"))
	if missionID == "" && id == 0 {
		return nil, agentErrorf(http.StatusBadRequest, "missing_argument", "list_live_sessions shows both", "pass missionId or id")
	}
	if missionID != "" && id != 0 {
		return nil, agentErrorf(http.StatusBadRequest, "invalid_argument", "list_live_sessions shows both", "pass exactly one of missionId or id")
	}
	var target *streamSession
	for _, ss := range h.streamRegistry().all() {
		if (missionID != "" && ss.missionID == missionID) || (id != 0 && ss.opID == id) {
			target = ss
			break
		}
	}
	if target == nil {
		return nil, agentErrorf(http.StatusNotFound, "not_found", "list_live_sessions shows the live sessions",
			"no live session matches")
	}
	done, saved, err := h.finishStreamNow(target)
	if !done {
		return nil, agentErrorf(http.StatusConflict, "conflict", "list_live_sessions shows the live sessions", "the session was finalized meanwhile")
	}
	if errors.Is(err, errEmptyNotRemoved) {
		return nil, agentErrorf(http.StatusInternalServerError, "drop_failed",
			"the recording is marked failed; the server log has the cause, and delete_recordings removes it",
			"the session recorded nothing and was ended, but its recording could not be removed")
	}
	if err != nil {
		return nil, agentErrorf(http.StatusInternalServerError, "save_failed",
			"the recording is marked failed; the server log has the cause",
			"the session was ended but its recording could not be saved")
	}
	summary := "The session recorded nothing and was dropped."
	if saved {
		summary = "The session was saved as a partial recording."
	}
	return &agentResult{Summary: summary, Data: map[string]any{"missionId": target.missionID, "recordingId": target.opID, "saved": saved},
		Next: []agentNext{{Tool: "get_recording", Arguments: map[string]any{"id": strconv.FormatInt(target.opID, 10)}, Reason: "the saved recording"}}}, nil
}

// requireMaptool fails when the map tool is off.
func (h *Handler) requireMaptool() error {
	if h.maptoolMgr == nil {
		return agentErrorf(http.StatusServiceUnavailable, "unavailable", "maptool_status lists the missing tools",
			"the map tool is not enabled on this server")
	}
	return nil
}

// mapImportPath finds the export a caller names in dir, the only place maps
// are imported from: an admin key must not read the rest of the server's
// disk. A path outside is refused without saying whether it exists, and links
// are resolved so that none leads out.
func mapImportPath(dir, name string) (string, fs.FileInfo, error) {
	if dir == "" {
		return "", nil, agentErrorf(http.StatusServiceUnavailable, "unavailable",
			"set api.mapImportDir to the directory exports are copied to, or upload the export in the map manager",
			"importing maps from the server's disk is not set up")
	}
	root, err := settingAbs(dir)
	if err == nil {
		dir = root
		root, err = filepath.EvalSymlinks(root)
	}
	if err != nil {
		return "", nil, agentErrorf(http.StatusServiceUnavailable, "unavailable", "create the directory api.mapImportDir names", "cannot read api.mapImportDir")
	}
	path := filepath.Clean(name)
	if !filepath.IsAbs(path) {
		path = filepath.Join(dir, path)
	}
	outside := agentErrorf(http.StatusBadRequest, "invalid_argument", "copy the export there and give its path relative to it", "%s is not inside api.mapImportDir", name)
	if !pathInside(dir, path) && !pathInside(root, path) {
		return "", nil, outside
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err == nil && !pathInside(root, resolved) {
		return "", nil, outside
	}
	var info fs.FileInfo
	if err == nil {
		info, err = os.Stat(resolved)
	}
	if err != nil {
		return "", nil, agentErrorf(http.StatusBadRequest, "invalid_argument", "give the path of an export in api.mapImportDir", "cannot read %s", name)
	}
	return resolved, info, nil
}

// pathInside reports whether path is dir or lies below it.
func pathInside(dir, path string) bool {
	rel, err := filepath.Rel(dir, path)
	return err == nil && filepath.IsLocal(rel)
}

func (h *Handler) toolImportMap(ctx context.Context, call *agentCall) (*agentResult, error) {
	if err := h.requireMaptool(); err != nil {
		return nil, err
	}
	path, info, err := mapImportPath(h.setting.API.MapImportDir, call.str("path"))
	if err != nil {
		return nil, err
	}
	var snap maptool.JobInfo
	switch {
	case info.IsDir():
		snap, err = h.importMapDir(path, "")
	case strings.EqualFold(filepath.Ext(path), ".zip"):
		snap, err = h.importMapZip(path)
	default:
		return nil, agentErrorf(http.StatusBadRequest, "invalid_argument", "give a .zip or a directory", "%s is neither a .zip nor a directory", path)
	}
	if err != nil {
		return nil, agentFromFuego(err)
	}
	return &agentResult{Summary: fmt.Sprintf("Importing %s as map job %s.", snap.WorldName, snap.ID), Data: snap,
		Next: []agentNext{{Tool: "maptool_status", Reason: "follow the import"}}}, nil
}

func (h *Handler) toolRestyleMaps(ctx context.Context, call *agentCall) (*agentResult, error) {
	if err := h.requireMaptool(); err != nil {
		return nil, err
	}
	snap, err := h.startRestyleAll()
	if err != nil {
		return nil, agentFromFuego(err)
	}
	return &agentResult{Summary: "Restyling every map as job " + snap.ID + ".", Data: snap,
		Next: []agentNext{{Tool: "maptool_status", Reason: "follow the job"}}}, nil
}

func (h *Handler) toolCancelMapJob(ctx context.Context, call *agentCall) (*agentResult, error) {
	if err := h.requireMaptool(); err != nil {
		return nil, err
	}
	if err := h.maptoolMgr.CancelJob(call.str("id")); err != nil {
		return nil, agentErrorf(http.StatusNotFound, "not_found", "maptool_status lists the jobs", "%v", err)
	}
	return &agentResult{Summary: "Map job " + call.str("id") + " cancelled.", Data: map[string]any{"id": call.str("id")}}, nil
}

func (h *Handler) toolDeleteMap(ctx context.Context, call *agentCall) (*agentResult, error) {
	if err := h.requireMaptool(); err != nil {
		return nil, err
	}
	if err := h.deleteMap(call.str("name")); err != nil {
		return nil, agentFromFuego(err)
	}
	return &agentResult{Summary: "Map " + call.str("name") + " deleted.", Data: map[string]any{"name": call.str("name")}}, nil
}

func (h *Handler) toolListAPIKeys(ctx context.Context, call *agentCall) (*agentResult, error) {
	keys, err := h.apiKeys.list(ctx)
	if err != nil {
		return nil, err
	}
	active := 0
	for _, k := range keys {
		if k.Status == keyActive {
			active++
		}
	}
	return &agentResult{
		Summary: fmt.Sprintf("%d managed keys, %d active.", len(keys), active),
		Data: map[string]any{"keys": keys, "configKeys": map[string]int{
			"admin": len(h.setting.API.AdminKeys), "viewer": len(h.setting.API.ViewerKeys)}},
	}, nil
}

func (h *Handler) toolCreateAPIKey(ctx context.Context, call *agentCall) (*agentResult, error) {
	var expires *time.Time
	if days := call.integer("expiresInDays"); days > 0 {
		t := h.clock().UTC().Add(time.Duration(days) * 24 * time.Hour)
		expires = &t
	}
	record, secret, err := h.createAPIKey(ctx, call.p, newAPIKeyRequest{
		Name: call.str("name"), Role: call.str("role"), Tools: call.strs("tools"), ExpiresAt: expires,
	})
	if err != nil {
		return nil, agentFromFuego(err)
	}
	return &agentResult{
		Summary: fmt.Sprintf("Key %q created. Store it now: it is not shown again.", record.Name),
		Data:    map[string]any{"key": record, "secret": secret, "use": "send it as Authorization: Bearer <secret> or " + apiKeyHeader},
	}, nil
}

func (h *Handler) toolRevokeAPIKey(ctx context.Context, call *agentCall) (*agentResult, error) {
	id := int64(call.integer("id"))
	if err := h.revokeAPIKey(ctx, id); err != nil {
		return nil, agentFromFuego(err)
	}
	return &agentResult{Summary: fmt.Sprintf("Key %d revoked.", id), Data: map[string]any{"id": id}}, nil
}

func (h *Handler) toolAuditLog(ctx context.Context, call *agentCall) (*agentResult, error) {
	page, err := h.repoOperation.ListAudit(ctx, auditFilter{
		Subject: call.str("subject"), Action: call.str("action"), Failed: call.boolean("failed"),
		Limit: call.integer("limit"), Before: int64(call.integer("beforeId")),
	})
	if err != nil {
		return nil, err
	}
	var next []agentNext
	if page.NextBeforeID != 0 {
		args := maps.Clone(call.args)
		args["beforeId"] = page.NextBeforeID
		next = append(next, agentNext{Tool: "audit_log", Arguments: args, Reason: "older entries"})
	}
	return &agentResult{Summary: fmt.Sprintf("%d of %d audit entries.", len(page.Entries), page.Total), Data: page, Next: next}, nil
}

// archiveItem is a recording check_archive reports.
type archiveItem struct {
	ID          int64  `json:"id"`
	Filename    string `json:"filename"`
	MissionName string `json:"missionName"`
	Status      string `json:"status"`
}

// orphanFile is a data file or directory no recording lists.
type orphanFile struct {
	Name     string    `json:"name"`
	Kind     string    `json:"kind"`
	Bytes    int64     `json:"bytes"`
	Modified time.Time `json:"modified"`
	path     string
	key      string // the stored filename that would list it
}

// archiveReport is what check_archive finds.
type archiveReport struct {
	Recordings        int           `json:"recordings"`
	MissingFiles      []archiveItem `json:"missingFiles"`
	PartialFiles      []archiveItem `json:"partialFiles"`
	OrphanFiles       []orphanFile  `json:"orphanFiles"`
	FailedConversions []archiveItem `json:"failedConversions"`
	StaleIndexes      []archiveItem `json:"staleIndexes"`
	PendingCount      int           `json:"pendingConversions"`
	Truncated         bool          `json:"truncated"`
}

func item(op Operation) archiveItem {
	return archiveItem{ID: op.ID, Filename: op.Filename, MissionName: op.MissionName, Status: op.ConversionStatus}
}

// checkArchive compares the recording list with the data directory.
func (h *Handler) checkArchive(ctx context.Context) (*archiveReport, error) {
	all, err := h.repoOperation.SelectAll(ctx)
	if err != nil {
		return nil, err
	}
	report := &archiveReport{Recordings: len(all), MissingFiles: []archiveItem{}, PartialFiles: []archiveItem{}, OrphanFiles: []orphanFile{},
		FailedConversions: []archiveItem{}, StaleIndexes: []archiveItem{}}
	add := func(list *[]archiveItem, op Operation) {
		if len(*list) < maxArchiveItems {
			*list = append(*list, item(op))
		} else {
			report.Truncated = true
		}
	}
	listed := map[string]bool{}
	for _, op := range all {
		// A stored key is exact: "debrief.json" is a key, not "debrief".
		listed[op.Filename] = true
		if op.ConversionStatus != ConversionStatusStreaming {
			switch h.recordingArtifacts(op.Filename) {
			case artifactsAbsent:
				add(&report.MissingFiles, op)
			case artifactsPartial:
				add(&report.PartialFiles, op)
			}
		}
		switch op.ConversionStatus {
		case ConversionStatusFailed:
			add(&report.FailedConversions, op)
		case ConversionStatusPending:
			report.PendingCount++
		}
	}
	// Out of date: dashboard stats, or the player index.
	stale := map[int64]bool{}
	for _, selectStale := range []func(context.Context) ([]Operation, error){
		h.repoOperation.SelectStatsBackfill, h.repoOperation.SelectPlayerIndexBackfill,
	} {
		ops, err := selectStale(ctx)
		if err != nil {
			return nil, err
		}
		for _, op := range ops {
			if !stale[op.ID] {
				stale[op.ID] = true
				add(&report.StaleIndexes, op)
			}
		}
	}
	orphans, err := h.orphanFiles(listed)
	if err != nil {
		return nil, err
	}
	if len(orphans) > maxArchiveItems {
		orphans, report.Truncated = orphans[:maxArchiveItems], true
	}
	report.OrphanFiles = orphans
	return report, nil
}

// orphanFiles lists the recordings in the data directory that no listed
// filename names: .json.gz and .json files and protobuf directories.
func (h *Handler) orphanFiles(listed map[string]bool) ([]orphanFile, error) {
	entries, err := os.ReadDir(h.setting.Data)
	if err != nil {
		return nil, err
	}
	orphans := []orphanFile{}
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".") { // hidden, and the upload staging area
			continue
		}
		path := filepath.Join(h.setting.Data, name)
		var key, kind string
		switch {
		case entry.IsDir():
			key, kind = name, "protobuf"
		case !entry.IsDir() && strings.HasSuffix(name, ".json.gz"):
			key, kind = strings.TrimSuffix(name, ".json.gz"), "json.gz"
		case !entry.IsDir() && strings.HasSuffix(name, ".json"):
			key, kind = strings.TrimSuffix(name, ".json"), "json"
		default:
			continue
		}
		// A file named exactly like a listed key is kept as well: an older row
		// may name its file that way, and a doubtful file is not removed.
		if listed[key] || listed[name] {
			continue
		}
		orphan := orphanFile{Name: name, Kind: kind, path: path, key: key}
		info, err := entry.Info()
		if err != nil || !orphan.recording(info) {
			continue
		}
		orphan.Bytes, orphan.Modified = info.Size(), info.ModTime().UTC()
		if entry.IsDir() {
			orphan.Bytes = dirSize(path)
		}
		orphans = append(orphans, orphan)
	}
	return orphans, nil
}

// A directory is removed as a whole. Leave mixed directories, links and
// unfamiliar formats for an operator even when they contain a real manifest.
var replayArtifact = regexp.MustCompile(`^(manifest|(?:chunks|snapshots)/[0-9]+)\.pb(?:\.gz|\.zst)?$`)

func (o orphanFile) recording(info fs.FileInfo) bool {
	if o.Kind == "protobuf" {
		if !info.IsDir() {
			return false
		}
		root := os.DirFS(o.path)
		err := fs.WalkDir(root, ".", func(name string, d fs.DirEntry, err error) error {
			if err != nil {
				return fs.ErrInvalid
			}
			validDir := d.IsDir() && (name == "." || name == "chunks" || name == "snapshots")
			validFile := d.Type().IsRegular() && replayArtifact.MatchString(name)
			if !validDir && !validFile {
				return fs.ErrInvalid
			}
			return nil
		})
		if err != nil {
			return false
		}
		m, err := storage.NewProtobufEngine(filepath.Dir(o.path)).GetManifest(context.Background(), o.Name)
		return err == nil && (m.Version == 1 || m.Version == 2) && m.WorldName != "" && m.MissionName != ""
	}
	if !info.Mode().IsRegular() {
		return false
	}
	f, err := os.Open(o.path)
	if err != nil {
		return false
	}
	defer f.Close()
	var reader io.Reader = f
	if o.Kind == "json.gz" {
		gz, err := gzip.NewReader(f)
		if err != nil {
			return false
		}
		defer gz.Close()
		reader = gz
	}
	// Check the whole document, including the gzip trailer, before deletion.
	var doc struct {
		WorldName   string         `json:"worldName"`
		MissionName string         `json:"missionName"`
		EndFrame    *uint32        `json:"endFrame"`
		Entities    recordingArray `json:"entities"`
		Events      recordingArray `json:"events"`
	}
	return json.UnmarshalRead(reader, &doc) == nil && doc.WorldName != "" && doc.MissionName != "" && doc.EndFrame != nil && bool(doc.Entities) && bool(doc.Events)
}

// Check the array shape without retaining a whole mission's positions.
type recordingArray bool

func (a *recordingArray) UnmarshalJSONFrom(d *jsontext.Decoder) error {
	*a = d.PeekKind() == '['
	return d.SkipValue()
}

// orphanSuffix is what a kind of artifact adds to the key that stores it.
var orphanSuffix = map[string]string{"protobuf": "", "json": ".json", "json.gz": ".json.gz"}

// artifactState is what the disk holds for a stored filename.
type artifactState int

const (
	artifactsPresent artifactState = iota
	// artifactsPartial is a protobuf directory without a manifest: a native
	// stream flushes chunks before finalization writes the manifest, so what
	// it holds may still be recovered. It is reported, never deleted.
	artifactsPartial
	artifactsAbsent
)

// recordingArtifacts reports what of filename's artifacts, or a file of
// exactly that name, is on disk. Only a definite absence counts as absent: a
// stat that fails for another reason counts as present.
func (h *Handler) recordingArtifacts(filename string) artifactState {
	if isInvalidStorageName(filename) {
		return artifactsAbsent
	}
	state := artifactsAbsent
	for kind, suffix := range orphanSuffix {
		path := filepath.Join(h.setting.Data, filename+suffix)
		info, err := os.Stat(path)
		switch {
		case errors.Is(err, fs.ErrNotExist):
		case err != nil, info.Mode().IsRegular():
			return artifactsPresent
		case kind == "protobuf" && info.IsDir() && hasManifest(path):
			return artifactsPresent
		case info.IsDir():
			state = artifactsPartial
		}
	}
	return state
}

// recordingArtifactsMissing reports whether nothing of filename is on disk.
func (h *Handler) recordingArtifactsMissing(filename string) bool {
	return h.recordingArtifacts(filename) == artifactsAbsent
}

// deleteMissingRow removes the row of it if it still has no files. The check
// and the removal share the publication reservation, so a recording published
// since the scan keeps its row and its files.
func (h *Handler) deleteMissingRow(ctx context.Context, it archiveItem, dryRun bool) error {
	defer h.repoOperation.holdPublication(it.Filename)()
	defer h.holdRecording(it.Filename)()
	pending, err := h.repoOperation.uploadSwapPending(ctx, it.Filename)
	if err != nil {
		return err
	}
	if pending {
		return errors.New("recording upload recovery is pending")
	}
	op, err := h.repoOperation.GetByID(ctx, strconv.FormatInt(it.ID, 10))
	if errors.Is(err, sql.ErrNoRows) {
		return errors.New("already removed")
	}
	if err != nil {
		return err
	}
	if op.Filename != it.Filename || op.ConversionStatus == ConversionStatusStreaming || !h.recordingArtifactsMissing(op.Filename) {
		return errors.New("changed since the check")
	}
	if dryRun {
		return nil
	}
	if err := h.repoOperation.Delete(ctx, op.ID); err != nil {
		return err
	}
	removeRecordingArtifacts(ctx, h.repoOperation, h.setting.Data, op.Filename)
	return nil
}

// removeOrphan removes an unlisted artifact. The scan is only a candidate
// list: everything it decided is checked again under the publication
// reservation, which uploads, streams and conversions take before writing.
func (h *Handler) removeOrphan(ctx context.Context, orphan orphanFile, cutoff time.Time, dryRun bool) error {
	defer h.repoOperation.holdPublication(orphan.key)()
	defer h.holdRecording(orphan.key)()
	pending, err := h.repoOperation.uploadSwapPending(ctx, orphan.key)
	if err != nil {
		return err
	}
	if pending {
		return errors.New("recording upload recovery is pending")
	}
	info, err := os.Lstat(orphan.path)
	if err != nil {
		return err
	}
	if info.IsDir() != (orphan.Kind == "protobuf") || (info.IsDir() && !hasManifest(orphan.path)) {
		return errors.New("changed since the check")
	}
	owned, err := h.artifactOwned(ctx, orphan)
	if err != nil {
		return err
	}
	if owned {
		return errors.New("belongs to a listed recording")
	}
	if newestModTime(orphan.path).After(cutoff) {
		return errors.New("changed in the last 10 minutes")
	}
	if !orphan.recording(info) {
		return errors.New("unrecognized recording format")
	}
	if dryRun {
		return nil
	}
	return archiveRemoveAll(orphan.path)
}

// artifactOwned reports whether a listed recording stores orphan as the same
// kind of artifact, by its own name or by a spelling the disk treats as the
// same file.
func (h *Handler) artifactOwned(ctx context.Context, orphan orphanFile) (bool, error) {
	return h.repoOperation.artifactOwned(ctx, h.setting.Data, orphan)
}

func (r *RepoOperation) artifactOwned(ctx context.Context, dataDir string, orphan orphanFile) (bool, error) {
	paths := publicationPaths(orphan.key)
	rows, err := r.db.QueryContext(ctx,
		`SELECT filename FROM operations WHERE `+overlappingRecordingPaths, paths[0], paths[1], paths[2])
	if err != nil {
		return false, err
	}
	defer rows.Close()
	info, statErr := os.Stat(orphan.path)
	owned := false
	var scanErr error
	for rows.Next() {
		var filename string
		scanErr = errors.Join(scanErr, rows.Scan(&filename))
		if filename == orphan.key || filename == orphan.Name {
			owned = true
			continue
		}
		for _, suffix := range orphanSuffix {
			other, err := os.Stat(filepath.Join(dataDir, filename+suffix))
			owned = owned || (err == nil && statErr == nil && os.SameFile(info, other))
		}
	}
	return owned, errors.Join(scanErr, rows.Err())
}

// newestModTime is when path, or anything under it, last changed.
func newestModTime(path string) time.Time {
	var newest time.Time
	_ = filepath.WalkDir(path, func(_ string, d fs.DirEntry, err error) error {
		if err == nil {
			if info, err := d.Info(); err == nil && info.ModTime().After(newest) {
				newest = info.ModTime()
			}
		}
		return nil
	})
	return newest
}

// hasManifest reports whether dir holds a protobuf recording.
func hasManifest(dir string) bool {
	for _, name := range []string{"manifest.pb", "manifest.pb.zst", "manifest.pb.gz"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
			return true
		}
	}
	return false
}

func dirSize(dir string) int64 {
	var size int64
	_ = filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if info, err := d.Info(); err == nil {
				size += info.Size()
			}
		}
		return nil
	})
	return size
}

func (h *Handler) toolCheckArchive(ctx context.Context, call *agentCall) (*agentResult, error) {
	report, err := h.checkArchive(ctx)
	if err != nil {
		return nil, err
	}
	issues := len(report.MissingFiles) + len(report.OrphanFiles) + len(report.FailedConversions) + len(report.StaleIndexes)
	result := &agentResult{
		Summary: fmt.Sprintf("%d recordings: %d without files, %d unlisted files, %d failed conversions, %d stale indexes.",
			report.Recordings, len(report.MissingFiles), len(report.OrphanFiles), len(report.FailedConversions), len(report.StaleIndexes)),
		Data: report,
	}
	if issues > 0 {
		result.Next = []agentNext{{Tool: "cleanup_archive", Arguments: map[string]any{"actions": cleanupActions, "dryRun": true},
			Reason: "see what a cleanup would change"}}
	}
	return result, nil
}

// cleanupOutcome is what one cleanup action did, or would do.
type cleanupOutcome struct {
	Action  string   `json:"action"`
	Changed []string `json:"changed"`
	Skipped []string `json:"skipped,omitempty"`
	Job     string   `json:"job,omitempty"`
}

func (h *Handler) toolCleanupArchive(ctx context.Context, call *agentCall) (*agentResult, error) {
	actions, dryRun := call.strs("actions"), call.boolean("dryRun")
	if len(actions) == 0 {
		return nil, agentErrorf(http.StatusBadRequest, "missing_argument", "actions is one or more of: "+strings.Join(cleanupActions, ", "), "pass actions")
	}
	if (slices.Contains(actions, "reindexStale") && !dryRun) && h.recordingWorker == nil {
		return nil, h.requireWorker()
	}
	report, err := h.checkArchive(ctx)
	if err != nil {
		return nil, err
	}
	var outcomes []cleanupOutcome
	apply := func() {
		for _, action := range cleanupActions {
			if action == "reindexStale" || !slices.Contains(actions, action) {
				continue
			}
			outcome := cleanupOutcome{Action: action, Changed: []string{}}
			switch action {
			case "deleteMissingRows":
				for _, it := range report.MissingFiles {
					if err := h.deleteMissingRow(ctx, it, dryRun); err != nil {
						outcome.Skipped = append(outcome.Skipped, fmt.Sprintf("%s: %v", it.Filename, err))
						continue
					}
					outcome.Changed = append(outcome.Changed, it.Filename)
				}
			case "removeOrphanFiles":
				cutoff := h.clock().Add(-orphanMinAge)
				for _, orphan := range report.OrphanFiles {
					if err := h.removeOrphan(ctx, orphan, cutoff, dryRun); err != nil {
						outcome.Skipped = append(outcome.Skipped, fmt.Sprintf("%s: %v", orphan.Name, err))
						continue
					}
					outcome.Changed = append(outcome.Changed, orphan.Name)
				}
			case "retryFailed":
				for _, it := range report.FailedConversions {
					if _, err := h.resetFailedConversion(ctx, it.ID, dryRun); err != nil {
						outcome.Skipped = append(outcome.Skipped, fmt.Sprintf("%s: %v", it.Filename, agentFromFuego(err)))
						continue
					}
					outcome.Changed = append(outcome.Changed, it.Filename)
				}
			}
			outcomes = append(outcomes, outcome)
		}
	}
	reindex := cleanupOutcome{Action: "reindexStale", Changed: []string{}}
	for _, it := range report.StaleIndexes {
		reindex.Changed = append(reindex.Changed, it.Filename)
	}
	if slices.Contains(actions, "reindexStale") && !dryRun && len(report.StaleIndexes) > 0 {
		// The reindex job is admitted and recorded before anything is
		// deleted or reset: a busy reindex, or a job that cannot be
		// recorded, leaves the archive as it was, and an answer always
		// reports what was changed.
		release, err := h.agentJobs.admit("reindex")
		if err != nil {
			return nil, err
		}
		defer release()
		job, err := h.launchReindexJob(report.StaleIndexes, call.p.subject, func() error {
			apply()
			return nil
		})
		if err != nil {
			return nil, err
		}
		reindex.Job = job.ID
	} else {
		apply()
	}
	if slices.Contains(actions, "reindexStale") {
		outcomes = append(outcomes, reindex)
	}
	verb := "Changed"
	if dryRun {
		verb = "Would change"
	}
	var parts []string
	for _, o := range outcomes {
		parts = append(parts, fmt.Sprintf("%s %d", o.Action, len(o.Changed)))
	}
	return &agentResult{Summary: verb + ": " + strings.Join(parts, ", ") + ".",
		Data: map[string]any{"dryRun": dryRun, "outcomes": outcomes}}, nil
}

// launchReindexJob records a job that reindexes recordings one after
// another, runs prepare, and starts it. The caller holds the reindex
// admission. Only a complete index counts toward the reindexed total.
func (h *Handler) launchReindexJob(items []archiveItem, startedBy string, prepare func() error) (agentJob, error) {
	ids := make([]int64, len(items))
	for i, it := range items {
		ids[i] = it.ID
	}
	return h.agentJobs.launchPrepared("reindex", map[string]any{"ids": ids}, startedBy, prepare, func(ctx context.Context, progress func(string)) (any, error) {
		failed, incomplete := []string{}, []string{}
		gone := 0
		for i, id := range ids {
			progress(fmt.Sprintf("%d of %d", i+1, len(ids)))
			op, err := h.repoOperation.GetByID(ctx, strconv.FormatInt(id, 10))
			if errors.Is(err, sql.ErrNoRows) {
				gone++ // deleted since the check, by this cleanup or anyone
				continue
			}
			if err == nil {
				err = h.recordingWorker.ComputeStatsFor(ctx, *op)
			}
			switch {
			case err == nil:
			case ctx.Err() != nil:
				return nil, ctx.Err()
			case errors.Is(err, ErrPlayerIndexIncomplete):
				incomplete = append(incomplete, fmt.Sprintf("%d: %v", id, err))
			default:
				failed = append(failed, fmt.Sprintf("%d: %v", id, err))
			}
		}
		result := map[string]any{"reindexed": len(ids) - len(failed) - len(incomplete) - gone, "deleted": gone,
			"failed": failed, "incomplete": incomplete}
		if n := len(failed) + len(incomplete); n > 0 {
			return result, fmt.Errorf("%d recordings could not be reindexed (%d incomplete)", n, len(incomplete))
		}
		return result, nil
	})
}
