package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/OCAP2/web/internal/maptool"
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
			Description: "Recording events of the last moments: added, saved, completed, failed and deleted recordings, oldest first. Pass the lastId of a previous answer as sinceId to get only what is new. The events URL streams them live as server-sent events.",
			Params: []agentParam{
				{Name: "sinceId", Type: paramInteger, Minimum: intPtr(0), Default: 0, Description: "Only events after this id"},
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
			Description: "Save a stuck live recording as partial now, as if its producer had stayed away past the resume grace. A connected producer is disconnected; one that resumes later starts a new recording.",
			Params: []agentParam{
				{Name: "missionId", Type: paramString, Description: "The session's mission id from list_live_sessions"},
				{Name: "id", Type: paramInteger, Minimum: intPtr(1), Description: "Or the recording id the session writes"},
			},
			Run: h.toolFinalizeLiveSession,
		},
		{
			Name: "import_map", Title: "Import a map", Access: roleAdmin, Mutates: true,
			Description: "Import a grad_meh map export from a path on the server, a .zip or a directory, as the map manager's upload does. Runs as a map tool job; maptool_status follows it.",
			Params:      []agentParam{{Name: "path", Type: paramString, Required: true, Description: "Path on the server of the export .zip or directory"}},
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
			Description: "Create an API key. The answer holds the key, which is shown this once. A key limited to tools can call only those agent tools and no REST route.",
			Params: []agentParam{
				{Name: "name", Type: paramString, Required: true, Description: "A unique name, such as the bot or script that uses it"},
				{Name: "role", Type: paramString, Required: true, Enum: []string{roleViewer, roleAdmin}, Description: "The key's role"},
				{Name: "tools", Type: paramArray, Description: "Limit the key to these agent tools"},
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
			Description: "Who called which admin or state-changing tool or admin route, with which arguments and how it ended, newest first.",
			Params: []agentParam{
				{Name: "subject", Type: paramString, Description: "Caller contains, such as key:discord-bot or login:"},
				{Name: "action", Type: paramString, Description: "Tool name or route contains"},
				{Name: "failed", Type: paramBoolean, Default: false, Description: "Only calls that failed or were refused"},
				{Name: "limit", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(maxAuditPage), Default: defaultAuditLog, Description: "Entries to return"},
				{Name: "offset", Type: paramInteger, Minimum: intPtr(0), Default: 0, Description: "Entries to skip"},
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
	for _, evt := range h.events.since(int64(call.integer("sinceId"))) {
		if len(types) == 0 || slices.Contains(types, evt.Type) {
			events = append(events, evt)
		}
	}
	events = events[:min(len(events), call.integer("limit"))]
	last := int64(call.integer("sinceId"))
	if len(events) > 0 {
		last = events[len(events)-1].ID
	} else {
		last = larger(last, h.events.lastID())
	}
	return &agentResult{
		Summary: fmt.Sprintf("%d recording events.", len(events)),
		Data: map[string]any{"events": nonNil(events), "lastId": last,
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
	done, saved := h.finishStreamNow(target)
	if !done {
		return nil, agentErrorf(http.StatusConflict, "conflict", "list_live_sessions shows the live sessions", "the session was finalized meanwhile")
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

func (h *Handler) toolImportMap(ctx context.Context, call *agentCall) (*agentResult, error) {
	if err := h.requireMaptool(); err != nil {
		return nil, err
	}
	path := filepath.Clean(call.str("path"))
	info, err := os.Stat(path)
	if err != nil {
		return nil, agentErrorf(http.StatusBadRequest, "invalid_argument", "give a path on the server, where the export was copied",
			"cannot read %s", path)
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
	record, secret, err := h.createAPIKey(ctx, newAPIKeyRequest{
		Name: call.str("name"), Role: call.str("role"), Tools: call.strs("tools"), ExpiresAt: expires, CreatedBy: call.p.subject,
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
	entries, total, err := h.repoOperation.ListAudit(ctx, auditFilter{
		Subject: call.str("subject"), Action: call.str("action"), Failed: call.boolean("failed"),
		Limit: call.integer("limit"), Offset: call.integer("offset"),
	})
	if err != nil {
		return nil, err
	}
	return &agentResult{Summary: fmt.Sprintf("%d of %d audit entries.", len(entries), total),
		Data: map[string]any{"entries": entries, "total": total}}, nil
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
}

// archiveReport is what check_archive finds.
type archiveReport struct {
	Recordings        int           `json:"recordings"`
	MissingFiles      []archiveItem `json:"missingFiles"`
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
	report := &archiveReport{Recordings: len(all), MissingFiles: []archiveItem{}, OrphanFiles: []orphanFile{},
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
		base, _ := recordingBase(op.Filename)
		listed[base] = true
		files := h.recordingFiles(base)
		if op.ConversionStatus != ConversionStatusStreaming && !files.JSONGzip && !files.JSON && !files.Protobuf {
			add(&report.MissingFiles, op)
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
		var base, kind string
		switch {
		case entry.IsDir() && hasManifest(path):
			base, kind = name, "protobuf"
		case strings.HasSuffix(name, ".json.gz"):
			base, kind = strings.TrimSuffix(name, ".json.gz"), "json.gz"
		case strings.HasSuffix(name, ".json"):
			base, kind = strings.TrimSuffix(name, ".json"), "json"
		default:
			continue
		}
		if listed[base] {
			continue
		}
		orphan := orphanFile{Name: name, Kind: kind, path: path}
		// A file removed since the listing is reported without size or time.
		if info, err := entry.Info(); err == nil {
			orphan.Bytes, orphan.Modified = info.Size(), info.ModTime().UTC()
		}
		if entry.IsDir() {
			orphan.Bytes = dirSize(path)
		}
		orphans = append(orphans, orphan)
	}
	return orphans, nil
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
	for _, action := range cleanupActions {
		if !slices.Contains(actions, action) {
			continue
		}
		outcome := cleanupOutcome{Action: action, Changed: []string{}}
		switch action {
		case "deleteMissingRows":
			for _, it := range report.MissingFiles {
				if !dryRun {
					if err := h.deleteRecording(ctx, it.ID, it.Filename); err != nil {
						outcome.Skipped = append(outcome.Skipped, fmt.Sprintf("%s: %v", it.Filename, agentFromFuego(err)))
						continue
					}
				}
				outcome.Changed = append(outcome.Changed, it.Filename)
			}
		case "removeOrphanFiles":
			cutoff := h.clock().Add(-orphanMinAge)
			for _, orphan := range report.OrphanFiles {
				if orphan.Modified.After(cutoff) {
					outcome.Skipped = append(outcome.Skipped, orphan.Name+": changed in the last 10 minutes")
					continue
				}
				if !dryRun {
					if err := archiveRemoveAll(orphan.path); err != nil {
						outcome.Skipped = append(outcome.Skipped, fmt.Sprintf("%s: %v", orphan.Name, err))
						continue
					}
				}
				outcome.Changed = append(outcome.Changed, orphan.Name)
			}
		case "retryFailed":
			for _, it := range report.FailedConversions {
				if !dryRun {
					if _, err := h.resetFailedConversion(ctx, it.ID); err != nil {
						outcome.Skipped = append(outcome.Skipped, fmt.Sprintf("%s: %v", it.Filename, agentFromFuego(err)))
						continue
					}
				}
				outcome.Changed = append(outcome.Changed, it.Filename)
			}
		case "reindexStale":
			for _, it := range report.StaleIndexes {
				outcome.Changed = append(outcome.Changed, it.Filename)
			}
			if !dryRun && len(report.StaleIndexes) > 0 {
				job, err := h.startReindexJob(report.StaleIndexes, call.p.subject)
				if err != nil {
					return nil, err
				}
				outcome.Job = job.ID
			}
		}
		outcomes = append(outcomes, outcome)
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

// startReindexJob reindexes recordings one after another in a job.
func (h *Handler) startReindexJob(items []archiveItem, startedBy string) (agentJob, error) {
	ids := make([]int64, len(items))
	for i, it := range items {
		ids[i] = it.ID
	}
	return h.agentJobs.start("reindex", map[string]any{"ids": ids}, startedBy, func(ctx context.Context, progress func(string)) (any, error) {
		failed := []string{}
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
			if err != nil {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				failed = append(failed, fmt.Sprintf("%d: %v", id, err))
			}
		}
		result := map[string]any{"reindexed": len(ids) - len(failed) - gone, "deleted": gone, "failed": failed}
		if len(failed) > 0 {
			return result, errors.New(strconv.Itoa(len(failed)) + " recordings could not be reindexed")
		}
		return result, nil
	})
}
