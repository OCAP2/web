package server

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/OCAP2/web/internal/maptool"
	"github.com/OCAP2/web/internal/storage"
)

// processStart is when the server process started, for its uptime.
var processStart = time.Now()

const (
	defaultConvertPending = 50
	maxConvertPending     = 500
	maxAgentDeletes       = 100
)

// adminAgentTools are the tools that run the web server's CLI commands and
// change recordings. They require the admin role.
func (h *Handler) adminAgentTools() []*agentTool {
	return []*agentTool{
		{
			Name: "server_status", Title: "Server status", Access: roleAdmin,
			Description: "The running server: version, uptime, memory, active streams, background jobs, recordings by conversion state, and its configuration without secrets.",
			Run:         h.toolServerStatus,
		},
		{
			Name: "conversion_status", Title: "Conversion status", Access: roleAdmin,
			Description: "Like `ocap-webserver convert --status`: recordings by conversion state and storage format, and those not yet completed.",
			Params: []agentParam{
				{Name: "limit", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(maxAgentListItems), Default: defaultAgentListItems, Description: "Incomplete recordings to list"},
			},
			Run: h.toolConversionStatus,
		},
		{
			Name: "convert_recording", Title: "Convert a recording", Access: roleAdmin, Mutates: true,
			Description: "Like `ocap-webserver convert --input`: convert a pending or completed JSON recording to protobuf storage, or retry a failed one. Runs as a background job; follow it with list_jobs.",
			Params:      []agentParam{recordingIDParam},
			Example:     map[string]any{"id": "42"},
			Run:         h.toolConvertRecording,
		},
		{
			Name: "convert_pending", Title: "Convert pending recordings", Access: roleAdmin, Mutates: true,
			Description: "Like `ocap-webserver convert --all`: convert every pending recording, and with includeFailed retry failed ones too. Runs as a background job.",
			Params: []agentParam{
				{Name: "limit", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(maxConvertPending), Default: defaultConvertPending, Description: "Recordings to convert"},
				{Name: "includeFailed", Type: paramBoolean, Default: false, Description: "Also retry recordings whose conversion failed"},
			},
			Run: h.toolConvertPending,
		},
		{
			Name: "set_storage_format", Title: "Set storage format", Access: roleAdmin, Mutates: true, Idempotent: true,
			Description: "Like `ocap-webserver convert --set-format`: record which format a recording is stored in, to repair a row that disagrees with its files.",
			Params: []agentParam{
				recordingIDParam,
				{Name: "format", Type: paramString, Required: true, Enum: []string{"json", "protobuf"}, Description: "Storage format"},
			},
			Example: map[string]any{"id": "42", "format": "json"},
			Run:     h.toolSetStorageFormat,
		},
		{
			Name: "reindex_recording", Title: "Reindex a recording", Access: roleAdmin, Mutates: true,
			Description: "Rebuild one recording's dashboard stats, player index and statistics from its stored copy, as the background backfill does. Runs as a background job.",
			Params:      []agentParam{recordingIDParam},
			Example:     map[string]any{"id": "42"},
			Run:         h.toolReindexRecording,
		},
		{
			Name: "edit_recording", Title: "Edit a recording", Access: roleAdmin, Mutates: true, Idempotent: true,
			Description: "Change a recording's mission name, tag or date, as the admin page does. Omitted fields keep their value.",
			Params: []agentParam{
				recordingIDParam,
				{Name: "missionName", Type: paramString, Description: "New mission name"},
				{Name: "tag", Type: paramString, Description: "New tag"},
				{Name: "date", Type: paramString, Description: "New date, YYYY-MM-DD or RFC 3339"},
			},
			Example: map[string]any{"id": "42", "tag": "TvT"},
			Run:     h.toolEditRecording,
		},
		{
			Name: "delete_recordings", Title: "Delete recordings", Access: roleAdmin, Mutates: true, Destructive: true,
			Description: "Delete recordings and their data files, by id or by filename with or without extension. dryRun defaults to true and only reports what would be deleted; to delete, follow its next call, which names the previewed recordings by id with dryRun=false.",
			Params: []agentParam{
				{Name: "ids", Type: paramArray, Description: "Recording ids, as numbers; a filename is never matched here"},
				{Name: "filenames", Type: paramArray, Description: "Recording filenames; every stored spelling of each is matched"},
				{Name: "dryRun", Type: paramBoolean, Default: true, Description: "Report without deleting"},
			},
			Example: map[string]any{"filenames": []string{"2026_01_31__20_00_mission"}, "dryRun": true},
			Run:     h.toolDeleteRecordings,
		},
		{
			Name: "precompress", Title: "Precompress recordings", Access: roleAdmin, Mutates: true,
			Description: "Like `ocap-webserver precompress`, for the completed recordings: write missing .zst and .gz sidecars next to their protobuf artifacts, so they are served compressed. Recordings still streaming or converting are left. Runs as a background job.",
			Params: []agentParam{
				{Name: "dryRun", Type: paramBoolean, Default: false, Description: "Count what would be written without writing"},
				{Name: "force", Type: paramBoolean, Default: false, Description: "Rewrite sidecars that are already current"},
			},
			Run: h.toolPrecompress,
		},
		{
			Name: "maptool_status", Title: "Map tool status", Access: roleAdmin,
			Description: "Like `ocap-webserver maptool tools`: the map toolchain's tools, the installed maps and the map import jobs.",
			Run:         h.toolMaptoolStatus,
		},
		{
			Name: "list_jobs", Title: "List jobs", Access: roleAdmin,
			Description: "Background jobs the admin tools started, newest first, with progress and result; or one job by id. Jobs are recorded, so their outcome survives a restart; one the restart cut short is interrupted.",
			Params: []agentParam{
				{Name: "id", Type: paramString, Description: "Job id a tool returned"},
				{Name: "limit", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(maxAgentJobs), Default: 25, Description: "Jobs to list"},
			},
			Run: h.toolListJobs,
		},
	}
}

func (h *Handler) toolServerStatus(ctx context.Context, call *agentCall) (*agentResult, error) {
	all, err := h.repoOperation.SelectAll(ctx)
	if err != nil {
		return nil, err
	}
	byStatus := map[string]int{}
	for _, op := range all {
		byStatus[op.ConversionStatus]++
	}
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	uptime := time.Since(processStart)
	s := h.setting
	data := map[string]any{
		"version": VersionResponse{BuildVersion: BuildVersion, BuildCommit: BuildCommit, BuildDate: BuildDate},
		"process": map[string]any{
			"pid":           os.Getpid(),
			"uptimeSeconds": int(uptime.Seconds()),
			"uptime":        formatDuration(uptime.Seconds()),
			"goVersion":     runtime.Version(),
			"os":            runtime.GOOS,
			"arch":          runtime.GOARCH,
			"cpus":          runtime.NumCPU(),
			"goroutines":    runtime.NumGoroutine(),
			"heapBytes":     mem.HeapAlloc,
			"systemBytes":   mem.Sys,
		},
		"recordings":    map[string]any{"total": len(all), "byStatus": byStatus},
		"activeStreams": h.streamRegistry().activeCount(),
		"runningJobs":   h.agentJobs.runningCount(),
		"configuration": map[string]any{
			"listen": s.Listen, "prefixURL": s.PrefixURL, "data": s.Data, "db": s.DB, "maps": s.Maps,
			"logLevel": s.LogLevel, "logFile": s.Logger,
			"auth": map[string]any{
				"mode": s.Auth.Mode, "sessionTTL": s.Auth.SessionTTL.String(), "adminSteamIds": len(s.Auth.AdminSteamIDs),
				"steamApiKeyConfigured": s.Auth.SteamAPIKey != "",
			},
			"api":        map[string]any{"enabled": s.API.Enabled, "adminKeys": len(s.API.AdminKeys), "viewerKeys": len(s.API.ViewerKeys)},
			"conversion": s.Conversion,
			"streaming": map[string]any{
				"enabled": s.Streaming.Enabled, "maxSessions": s.Streaming.MaxSessions, "resumeGrace": s.Streaming.ResumeGrace.String(),
				"protobufOnly": s.Streaming.ProtobufOnly, "disableV1Fallback": s.Streaming.DisableV1Fallback,
			},
			"mapTool":     h.maptoolMgr != nil,
			"precompress": h.precompress != nil,
		},
	}
	return &agentResult{
		Summary: fmt.Sprintf("OCAP2 Web %s up %s, %d recordings, %d active streams, %d jobs running.",
			BuildVersion, formatDuration(uptime.Seconds()), len(all), h.streamRegistry().activeCount(), h.agentJobs.runningCount()),
		Data: data,
	}, nil
}

func (h *Handler) toolConversionStatus(ctx context.Context, call *agentCall) (*agentResult, error) {
	all, err := h.repoOperation.SelectAll(ctx)
	if err != nil {
		return nil, err
	}
	byStatus, byFormat := map[string]int{}, map[string]int{}
	incomplete := []agentRecording{}
	for _, op := range all {
		byStatus[op.ConversionStatus]++
		byFormat[op.StorageFormat]++
		if op.ConversionStatus != ConversionStatusCompleted && len(incomplete) < call.integer("limit") {
			incomplete = append(incomplete, h.recordingView(call.r, op))
		}
	}
	var next []agentNext
	if byStatus[ConversionStatusPending] > 0 || byStatus[ConversionStatusFailed] > 0 {
		next = append(next, agentNext{Tool: "convert_pending", Arguments: map[string]any{"includeFailed": byStatus[ConversionStatusFailed] > 0},
			Reason: "convert what is waiting"})
	}
	return &agentResult{
		Summary: fmt.Sprintf("%d recordings: %d completed, %d pending, %d converting, %d failed, %d streaming.", len(all),
			byStatus[ConversionStatusCompleted], byStatus[ConversionStatusPending], byStatus[ConversionStatusConverting],
			byStatus[ConversionStatusFailed], byStatus[ConversionStatusStreaming]),
		Data: map[string]any{"byStatus": byStatus, "byFormat": byFormat, "incomplete": incomplete},
		Next: next,
	}, nil
}

// requireWorker reports that a tool needs the recording worker.
func (h *Handler) requireWorker() error {
	if h.recordingWorker == nil {
		return agentErrorf(http.StatusServiceUnavailable, "unavailable", "run the ocap-webserver command on the server instead",
			"this server was started without a recording worker")
	}
	return nil
}

// convertible returns why op cannot be converted now, or nil.
func convertible(dataDir string, op *Operation) error {
	switch op.ConversionStatus {
	case ConversionStatusStreaming:
		return agentErrorf(http.StatusConflict, "recording_in_progress", "convert it once the mission has ended", "%q is still being recorded", op.MissionName)
	case ConversionStatusConverting:
		return agentErrorf(http.StatusConflict, "conflict", "list_jobs and conversion_status show its progress", "%q is already being converted", op.MissionName)
	case ConversionStatusCompleted:
		if op.StorageFormat == "json" && !nativeConversionOutput(dataDir, *op) {
			return nil
		}
		return agentErrorf(http.StatusConflict, "conflict", "reindex_recording rebuilds its stats and player index", "%q is already converted", op.MissionName)
	}
	return nil
}

func (h *Handler) toolConvertRecording(ctx context.Context, call *agentCall) (*agentResult, error) {
	if err := h.requireWorker(); err != nil {
		return nil, err
	}
	op, err := h.findRecording(ctx, call.str("id"))
	if err != nil {
		return nil, err
	}
	if err := convertible(h.setting.Data, op); err != nil {
		return nil, err
	}
	release, err := h.agentJobs.admit("convert")
	if err != nil {
		return nil, err
	}
	defer release()
	// The job is recorded before a failed row is reset, so the reset has a
	// durable job record.
	reset := func() error {
		if op.ConversionStatus != ConversionStatusFailed {
			return nil
		}
		if _, err := h.resetFailedConversion(ctx, op.ID); err != nil {
			return agentFromFuego(err)
		}
		return nil
	}
	id, filename := op.ID, op.Filename
	job, err := h.agentJobs.launchPrepared("convert", map[string]any{"id": id}, call.p.subject, reset, func(ctx context.Context, progress func(string)) (any, error) {
		progress("converting " + filename)
		result, _, err := h.convertForJob(ctx, id, filename, op.ConversionStatus == ConversionStatusCompleted)
		return result, err
	})
	if err != nil {
		return nil, err
	}
	return jobStarted(job, fmt.Sprintf("Converting %q.", op.MissionName)), nil
}

// convertForJob returns the recording's new state and whether this call
// converted it. The worker writes conversion status under the reservation.
func (h *Handler) convertForJob(ctx context.Context, id int64, filename string, allowCompletedJSON bool) (any, bool, error) {
	converted, err := h.recordingWorker.ConvertPending(ctx, id, filename, allowCompletedJSON)
	if err != nil {
		return nil, false, err
	}
	op, err := h.repoOperation.GetByID(ctx, strconv.FormatInt(id, 10))
	if err != nil {
		return nil, false, err
	}
	result := map[string]any{"id": op.ID, "status": op.ConversionStatus, "storageFormat": op.StorageFormat}
	if !converted {
		result["skipped"] = "it was no longer waiting for conversion"
	}
	return result, converted, nil
}

func (h *Handler) toolConvertPending(ctx context.Context, call *agentCall) (*agentResult, error) {
	if err := h.requireWorker(); err != nil {
		return nil, err
	}
	limit := call.integer("limit")
	release, err := h.agentJobs.admit("convert")
	if err != nil {
		return nil, err
	}
	defer release()
	// Read eligible candidates before recording the job. Both rollback-blocked
	// pending rows and refused retries do not occupy a slot, so older blocked
	// rows cannot starve newer eligible work.
	var pending []Operation
	var afterID int64
	for len(pending) < limit {
		page, err := h.repoOperation.SelectPendingAfter(ctx, afterID, limit)
		if err != nil {
			return nil, err
		}
		if len(page) == 0 {
			break
		}
		afterID = page[len(page)-1].ID
		for _, op := range page {
			blocked, err := h.repoOperation.uploadSwapPending(ctx, op.Filename)
			if err != nil {
				return nil, err
			}
			if blocked {
				continue
			}
			pending = append(pending, op)
			if len(pending) == limit {
				break
			}
		}
	}
	worklist := pending
	if call.boolean("includeFailed") {
		failed, err := h.repoOperation.SelectByStatus(ctx, ConversionStatusFailed)
		if err != nil {
			return nil, err
		}
		worklist = append(worklist, failed...)
		slices.SortFunc(worklist, func(a, b Operation) int { return cmp.Compare(a.ID, b.ID) })
	}
	if len(worklist) == 0 {
		return &agentResult{Summary: "No recordings are waiting for conversion.", Data: map[string]any{"queued": 0, "retried": 0}}, nil
	}
	retried := 0
	refused := []map[string]any{}
	reset := func() error {
		kept := worklist[:0]
		for _, op := range worklist {
			if len(kept) == limit {
				break
			}
			if op.ConversionStatus == ConversionStatusFailed {
				// A native v2 recording, one without a JSON copy or with a
				// pending upload swap is refused, as the retry route refuses it.
				if _, err := h.resetFailedConversion(ctx, op.ID); err != nil {
					refused = append(refused, map[string]any{"id": op.ID, "filename": op.Filename, "error": agentFromFuego(err).Error()})
					continue
				}
				retried++
			}
			kept = append(kept, op)
		}
		worklist = kept
		return nil
	}
	job, err := h.agentJobs.launchPrepared("convert", map[string]any{"limit": limit, "includeFailed": call.boolean("includeFailed")}, call.p.subject,
		reset, func(ctx context.Context, progress func(string)) (any, error) {
			converted, skipped, failures := 0, 0, []map[string]any{}
			for i, op := range worklist {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				progress(fmt.Sprintf("%d/%d converting %s", i+1, len(worklist), op.Filename))
				_, did, err := h.convertForJob(ctx, op.ID, op.Filename, false)
				switch {
				case err != nil:
					failures = append(failures, map[string]any{"id": op.ID, "filename": op.Filename, "error": err.Error()})
				case did:
					converted++
				default:
					skipped++
				}
			}
			result := map[string]any{"converted": converted, "skipped": skipped, "failed": len(failures), "failures": failures, "refused": refused}
			if len(failures) > 0 {
				return result, fmt.Errorf("%d of %d conversions failed", len(failures), len(worklist))
			}
			return result, nil
		})
	if err != nil {
		return nil, err
	}
	summary := fmt.Sprintf("Converting %d recordings (%d failed ones reset).", len(worklist), retried)
	if len(refused) > 0 {
		summary = fmt.Sprintf("Converting %d recordings (%d failed ones reset, %d refused).", len(worklist), retried, len(refused))
	}
	return jobStarted(job, summary), nil
}

func (h *Handler) toolSetStorageFormat(ctx context.Context, call *agentCall) (*agentResult, error) {
	op, err := h.findRecording(ctx, call.str("id"))
	if err != nil {
		return nil, err
	}
	if op.ConversionStatus == ConversionStatusStreaming || op.ConversionStatus == ConversionStatusConverting {
		return nil, agentErrorf(http.StatusConflict, "conflict", "wait until it is completed or failed",
			"%q is %s", op.MissionName, op.ConversionStatus)
	}
	format := call.str("format")
	if err := h.repoOperation.UpdateStorageFormat(ctx, op.ID, format); err != nil {
		return nil, err
	}
	op.StorageFormat = format
	return &agentResult{
		Summary: fmt.Sprintf("%q is now recorded as %s.", op.MissionName, format),
		Data:    h.recordingView(call.r, *op),
	}, nil
}

func (h *Handler) toolReindexRecording(ctx context.Context, call *agentCall) (*agentResult, error) {
	if err := h.requireWorker(); err != nil {
		return nil, err
	}
	op, err := h.findRecording(ctx, call.str("id"))
	if err != nil {
		return nil, err
	}
	if op.ConversionStatus == ConversionStatusStreaming {
		return nil, agentErrorf(http.StatusConflict, "recording_in_progress", "reindex it once the mission has ended", "%q is still being recorded", op.MissionName)
	}
	target := *op
	job, err := h.agentJobs.start("reindex", map[string]any{"id": op.ID}, call.p.subject, func(ctx context.Context, progress func(string)) (any, error) {
		progress("reading " + target.Filename)
		if err := h.recordingWorker.ComputeStatsFor(ctx, target); err != nil {
			if errors.Is(err, ErrPlayerIndexIncomplete) {
				// Statistics may serve preserved or provisional rows pending retry.
				return map[string]any{"id": target.ID, "reindexed": false, "incomplete": true}, err
			}
			return nil, err
		}
		return map[string]any{"id": target.ID, "reindexed": true}, nil
	})
	if err != nil {
		return nil, err
	}
	return jobStarted(job, fmt.Sprintf("Reindexing %q.", op.MissionName)), nil
}

func (h *Handler) toolEditRecording(ctx context.Context, call *agentCall) (*agentResult, error) {
	if !call.has("missionName") && !call.has("tag") && !call.has("date") {
		return nil, agentErrorf(http.StatusBadRequest, "missing_argument", "give missionName, tag or date", "nothing to change")
	}
	op, err := h.findRecording(ctx, call.str("id"))
	if err != nil {
		return nil, err
	}
	return h.editRecordingFields(ctx, op.ID, call)
}

// Only write fields supplied by the caller. A playback edit may have
// committed since the ID was resolved, including a new focus range.
func (h *Handler) editRecordingFields(ctx context.Context, id int64, call *agentCall) (*agentResult, error) {
	var fields []string
	var args []any
	for _, field := range []struct{ name, column string }{{"missionName", "mission_name"}, {"tag", "tag"}, {"date", "date"}} {
		if call.has(field.name) {
			fields = append(fields, field.column+" = ?")
			args = append(args, call.str(field.name))
		}
	}
	row := h.repoOperation.db.QueryRowContext(ctx, "UPDATE operations SET "+strings.Join(fields, ", ")+" WHERE id = ? RETURNING "+operationColumns, append(args, id)...)
	current, err := scanOperationRow(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, agentErrorf(http.StatusNotFound, "not_found", "refresh the recording list", "recording %d no longer exists", id)
	}
	if err != nil {
		return nil, err
	}
	return &agentResult{Summary: fmt.Sprintf("Recording %d updated.", id), Data: h.recordingView(call.r, *current)}, nil
}

// deleteOutcome is what delete_recordings did, or would do, to a recording.
type deleteOutcome struct {
	Recording agentRecording `json:"recording"`
	Deleted   bool           `json:"deleted"`
	Error     string         `json:"error,omitempty"`
}

func (h *Handler) toolDeleteRecordings(ctx context.Context, call *agentCall) (*agentResult, error) {
	ids, names := call.strs("ids"), call.strs("filenames")
	if len(ids)+len(names) == 0 {
		return nil, agentErrorf(http.StatusBadRequest, "missing_argument", "give ids or filenames", "nothing to delete")
	}
	if len(ids)+len(names) > maxAgentDeletes {
		return nil, agentErrorf(http.StatusBadRequest, "invalid_argument", "split the list into several calls",
			"at most %d recordings per call", maxAgentDeletes)
	}
	matched := map[int64]Operation{}
	notFound := []string{}
	// An id is only ever a row id: a filename that happens to be a number
	// is a filename, so a retired row's id cannot name another recording.
	for _, id := range ids {
		n, err := strconv.ParseInt(id, 10, 64)
		if err != nil || n <= 0 {
			notFound = append(notFound, id)
			continue
		}
		op, err := h.repoOperation.GetByID(ctx, strconv.FormatInt(n, 10))
		if errors.Is(err, sql.ErrNoRows) {
			notFound = append(notFound, id)
			continue
		}
		if err != nil {
			return nil, err
		}
		matched[op.ID] = *op
	}
	for _, name := range names {
		if isInvalidStorageName(name) {
			notFound = append(notFound, name)
			continue
		}
		// Prefer the exact stored key so distinct keys such as "debrief" and
		// "debrief.json" never drag each other into a deletion set.
		exact, err := h.repoOperation.Select(ctx, Filter{Filename: name})
		if err != nil {
			return nil, err
		}
		if len(exact) > 0 {
			for _, op := range exact {
				matched[op.ID] = op
			}
			continue
		}
		base, valid := recordingBase(name)
		if !valid {
			notFound = append(notFound, name)
			continue
		}
		ops, err := h.recordingsByFilename(ctx, base)
		if err != nil {
			return nil, err
		}
		switch len(ops) {
		case 0:
			notFound = append(notFound, name)
		case 1:
			matched[ops[0].ID] = ops[0]
		default:
			choices := make([]string, len(ops))
			for i, op := range ops {
				choices[i] = fmt.Sprintf("%d (%s)", op.ID, op.Filename)
			}
			return nil, agentErrorf(http.StatusConflict, "ambiguous_filename",
				"specify the exact stored filename or row id: "+strings.Join(choices, ", "),
				"%q matches %d recordings", name, len(ops))
		}
	}
	// Each selector resolves to at most one row: filenames are unique and an
	// alias matching several rows is refused above. The input cap therefore
	// also bounds the resolved deletion set.
	order := slices.Sorted(maps.Keys(matched))
	dryRun := call.boolean("dryRun")
	outcomes := make([]deleteOutcome, 0, len(order))
	deleted := 0
	for _, id := range order {
		op := matched[id]
		outcome := deleteOutcome{Recording: h.recordingView(call.r, op)}
		if !dryRun {
			if err := h.deleteRecording(ctx, op.ID, op.Filename); err != nil {
				outcome.Error = agentFromFuego(err).Error()
			} else {
				outcome.Deleted = true
				deleted++
			}
		}
		outcomes = append(outcomes, outcome)
	}
	data := map[string]any{"dryRun": dryRun, "recordings": outcomes, "notFound": notFound}
	if dryRun {
		// The confirmation names the rows previewed, not the selectors: a
		// filename can name another row by then, after an upload replaced it.
		// Row ids are never reused, so a replaced row is not found instead.
		var next []agentNext
		if len(order) > 0 {
			previewed := make([]string, len(order))
			for i, id := range order {
				previewed[i] = strconv.FormatInt(id, 10)
			}
			next = []agentNext{{Tool: "delete_recordings", Arguments: map[string]any{"ids": previewed, "dryRun": false},
				Reason: "delete them; this cannot be undone"}}
		}
		return &agentResult{
			Summary: fmt.Sprintf("Dry run: %d recordings would be deleted, %d not found.", len(order), len(notFound)),
			Data:    data, Next: next,
		}, nil
	}
	return &agentResult{
		Summary: fmt.Sprintf("%d of %d recordings deleted, %d not found.", deleted, len(order), len(notFound)),
		Data:    data,
	}, nil
}

func (h *Handler) toolPrecompress(ctx context.Context, call *agentCall) (*agentResult, error) {
	if h.precompress == nil {
		return nil, agentErrorf(http.StatusServiceUnavailable, "unavailable", "run `ocap-webserver precompress` on the server instead",
			"precompression is not available on this server")
	}
	dryRun, force := call.boolean("dryRun"), call.boolean("force")
	job, err := h.agentJobs.start("precompress", map[string]any{"dryRun": dryRun, "force": force}, call.p.subject,
		func(ctx context.Context, progress func(string)) (any, error) {
			return h.precompressRecordings(ctx, dryRun, force, progress)
		})
	if err != nil {
		return nil, err
	}
	return jobStarted(job, "Precompressing recordings."), nil
}

// maxPrecompressErrors bounds the error lines a precompress job returns.
const maxPrecompressErrors = 20

// precompressRecordings runs the backfill over one completed recording at a
// time. Unlike the CLI's walk of the whole data directory, it leaves alone
// what a stream or a conversion is still writing, and files no recording owns.
func (h *Handler) precompressRecordings(ctx context.Context, dryRun, force bool, progress func(string)) (PrecompressResult, error) {
	total := PrecompressResult{Root: h.setting.Data, DryRun: dryRun}
	ops, err := h.repoOperation.SelectByStatus(ctx, ConversionStatusCompleted)
	if err != nil {
		return total, err
	}
	for i, op := range ops {
		if err := ctx.Err(); err != nil {
			return total, err
		}
		progress(fmt.Sprintf("recording %d of %d: %s", i+1, len(ops), op.Filename))
		result, err := h.precompressRecording(ctx, op, dryRun, force)
		total.Stats.Scanned += result.Stats.Scanned
		total.Stats.Written += result.Stats.Written
		total.Stats.Skipped += result.Stats.Skipped
		total.Stats.Failed += result.Stats.Failed
		total.Stats.RawBytes += result.Stats.RawBytes
		total.Stats.BestBytes += result.Stats.BestBytes
		problems := result.Errors
		if err != nil && result.Stats.Failed == 0 {
			total.Stats.Failed++
			problems = append(problems, op.Filename+": "+err.Error())
		}
		total.Errors = append(total.Errors, problems[:min(len(problems), maxPrecompressErrors-len(total.Errors))]...)
	}
	if total.Stats.Failed > 0 {
		return total, fmt.Errorf("%d artifacts failed", total.Stats.Failed)
	}
	return total, nil
}

// precompressRecording writes one recording's sidecars under the reservation
// its publication, deletion and chat check take, so the bytes read are still
// the recording's when the sidecars made from them appear. A recording that
// was replaced, stopped being complete or has no protobuf directory is left.
func (h *Handler) precompressRecording(ctx context.Context, op Operation, dryRun, force bool) (result PrecompressResult, err error) {
	if isInvalidStorageName(op.Filename) || inUploadStaging(h.setting.Data, op.Filename) {
		return result, nil
	}
	reserved := h.repoOperation.WithCurrentRecording(ctx, op.ID, op.Filename, func() error {
		defer h.holdRecording(op.Filename)()
		current, err := h.repoOperation.GetByFilename(ctx, op.Filename)
		if err != nil {
			return err
		}
		if current.ConversionStatus != ConversionStatusCompleted {
			return nil
		}
		dir := filepath.Join(h.setting.Data, op.Filename)
		if info, err := os.Lstat(dir); errors.Is(err, fs.ErrNotExist) || (err == nil && !info.IsDir()) {
			return nil
		} else if err != nil {
			return err
		}
		if err := checkPrecompressArtifacts(dir, h.databaseFiles); err != nil {
			return err
		}
		result, err = h.precompress(ctx, dir, dryRun, force)
		return err
	})
	return result, reserved
}

// checkPrecompressArtifacts refuses a recording directory that holds a symlink
// or a file sharing an OS identity with the SQLite database or its sidecars.
func checkPrecompressArtifacts(dir string, protected databaseFiles) error {
	if len(protected) == 0 {
		return nil
	}
	for _, artifact := range recordingArtifactPaths(dir) {
		if err := checkPrecompressArtifact(artifact, protected); err != nil {
			return err
		}
	}
	return nil
}

func checkPrecompressArtifact(artifact string, protected databaseFiles) error {
	info, err := os.Lstat(artifact)
	if err != nil {
		return nil
	}
	if info.Mode()&fs.ModeSymlink != 0 {
		if target, statErr := os.Stat(artifact); statErr == nil && protected.sameFile(target) {
			return errors.New("recording artifact links to a protected database file")
		}
		return nil
	}
	if protected.sameFile(info) {
		return errors.New("recording artifact aliases a protected database file")
	}
	return nil
}

// recordingArtifactPaths returns the paths of protobuf recording artifacts
// directly inside dir (manifest.pb, chunks/*.pb, snapshots/*.pb).
func recordingArtifactPaths(dir string) []string {
	var paths []string
	manifest := filepath.Join(dir, manifestName)
	if _, err := os.Lstat(manifest); err == nil {
		paths = append(paths, manifest)
	}
	for _, sub := range []string{"chunks", storage.SnapshotsDirName} {
		subDir := filepath.Join(dir, sub)
		entries, err := os.ReadDir(subDir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if strings.EqualFold(filepath.Ext(entry.Name()), ".pb") {
				paths = append(paths, filepath.Join(subDir, entry.Name()))
			}
		}
	}
	return paths
}

func (h *Handler) toolMaptoolStatus(ctx context.Context, call *agentCall) (*agentResult, error) {
	if h.maptoolMgr == nil {
		return &agentResult{
			Summary: "The map tool is disabled: its required tools were not found at startup.",
			Data:    map[string]any{"enabled": false, "hint": "run `ocap-webserver maptool doctor` on the server"},
		}, nil
	}
	installed, err := maptool.ScanMaps(h.maptoolCfg.mapsDir)
	if err != nil {
		return nil, err
	}
	jobs := h.maptoolMgr.ListJobs()
	return &agentResult{
		Summary: fmt.Sprintf("Map tool enabled, %d maps installed, %d jobs.", len(installed), len(jobs)),
		Data:    map[string]any{"enabled": true, "tools": h.maptoolCfg.tools, "maps": installed, "jobs": jobs},
	}, nil
}

func (h *Handler) toolListJobs(ctx context.Context, call *agentCall) (*agentResult, error) {
	if id := call.str("id"); id != "" {
		job, ok, err := h.agentJobs.get(ctx, id)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, agentErrorf(http.StatusNotFound, "not_found", "list_jobs without id lists the recorded jobs", "no job %q", id)
		}
		return &agentResult{Summary: fmt.Sprintf("Job %s (%s) %s.", job.ID, job.Kind, job.Status), Data: job}, nil
	}
	jobs, err := h.agentJobs.list(ctx, call.integer("limit"))
	if err != nil {
		return nil, err
	}
	return &agentResult{Summary: fmt.Sprintf("%d jobs listed, %d running.", len(jobs), h.agentJobs.runningCount()), Data: map[string]any{"jobs": jobs}}, nil
}

func jobStarted(job agentJob, summary string) *agentResult {
	return &agentResult{
		Summary: summary + " Job " + job.ID + " started.",
		Data:    map[string]any{"job": job},
		Next:    []agentNext{{Tool: "list_jobs", Arguments: map[string]any{"id": job.ID}, Reason: "follow the job"}},
	}
}
