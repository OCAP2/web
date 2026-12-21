package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/OCAP2/web/internal/storage"
	"github.com/go-fuego/fuego"
)

// Bounds of the agent API's lists.
const (
	defaultAgentRecordings = 20
	maxAgentRecordings     = 100
	maxAgentLookups        = 100
	defaultAgentListItems  = 100
	maxAgentListItems      = 500
	defaultAgentTopItems   = 15
)

var (
	analysisSections    = []string{"summary", "roster", "combat", "connections", "fps", "zeus", "events", "integrity"}
	statisticsSections  = []string{"players", "weapons", "assets"}
	leaderboardSortEnum = []string{"name", "missions", "shots", "hits", "kills", "deaths", "teamHits", "teamKills",
		"vehicleKills", "accuracy", "killRate", "kd", "killsPerMission"}
)

// recordingIDParam is the id argument of tools that act on one recording.
var recordingIDParam = agentParam{Name: "id", Type: paramString, Required: true,
	Description: "Recording id from search_recordings, or its stored filename"}

// agentTools is the agent API's catalog, in the order the index lists it.
func (h *Handler) agentTools() []*agentTool {
	tools := []*agentTool{
		{
			Name: "server_overview", Title: "Server overview", Access: roleViewer,
			Description: "What this server holds: recording and player totals, worlds, tags, the newest recordings and which features are on. Call it first.",
			Run:         h.toolServerOverview,
		},
		{
			Name: "whoami", Title: "Who am I", Access: roleViewer,
			Description: "The role this request acts with and the tools that role can call.",
			Run:         h.toolWhoami,
		},
		{
			Name: "search_recordings", Title: "Search recordings", Access: roleViewer,
			Description: "Find mission recordings by text, tag, world, player, date range or id. Newest first by default; page with cursor.",
			Params: []agentParam{
				{Name: "query", Type: paramString, Description: "Mission name, author, world name or world display name contains, any case"},
				{Name: "name", Type: paramString, Description: "Mission name contains"},
				{Name: "tag", Type: paramString, Description: "Tag contains"},
				{Name: "tagExact", Type: paramString, Description: "Tag equals, in the same case"},
				{Name: "world", Type: paramArray, Description: "Recorded on one of these worlds (world names as list_worlds gives them)"},
				{Name: "player", Type: paramString, Description: "A player of this in-game name, any case, took part"},
				{Name: "playerUid", Type: paramString, Description: "The player with this Steam UID took part"},
				{Name: "newer", Type: paramString, Description: "Recorded on or after this date, YYYY-MM-DD"},
				{Name: "older", Type: paramString, Description: "Recorded on or before this date, YYYY-MM-DD"},
				{Name: "sinceId", Type: paramInteger, Minimum: intPtr(0), Description: "Only recordings with an id above this; with sort=id it lists what was added since a previous check"},
				{Name: "sort", Type: paramString, Enum: []string{"date", "name", "duration", "id"}, Default: "date", Description: "Order: date, name, duration, or id (oldest first)"},
				{Name: "dir", Type: paramString, Enum: []string{"asc", "desc"}, Default: "desc", Description: "Direction for date, name and duration"},
				{Name: "limit", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(maxAgentRecordings), Default: defaultAgentRecordings, Description: "Recordings per page"},
				{Name: "cursor", Type: paramString, Description: "nextCursor of the previous page"},
			},
			Example: map[string]any{"query": "assault", "newer": "2026-01-01", "limit": 10},
			Run:     h.toolSearchRecordings,
		},
		{
			Name: "get_recording", Title: "Get a recording", Access: roleViewer,
			Description: "One recording's details: mission, world, date, duration, sides, conversion state, stored files and links to playback, statistics and download.",
			Params:      []agentParam{recordingIDParam},
			Example:     map[string]any{"id": "42"},
			Run:         h.toolGetRecording,
		},
		{
			Name: "lookup_recordings", Title: "Look up recordings by filename", Access: roleViewer,
			Description: "Resolve recording filenames, with or without .json.gz, .json or .gz, to stored recordings, and report whether each is published: listed with its data on disk, listed without data, on disk but not listed, or absent.",
			Params: []agentParam{{Name: "filenames", Type: paramArray, Required: true,
				Description: fmt.Sprintf("Recording filenames, at most %d", maxAgentLookups)}},
			Example: map[string]any{"filenames": []string{"2026_01_31__20_00_mission.json.gz"}},
			Run:     h.toolLookupRecordings,
		},
		{
			Name: "analyze_recording", Title: "Analyze a recording", Access: roleViewer, Expensive: true,
			Description: "Read a recording and report how the mission went: roster, kills and friendly fire, player death timeline, connections and mass disconnects, server FPS, Zeus activity, event counts and capture integrity. Reading a large recording takes a few seconds; repeated calls are cached.",
			Params: []agentParam{
				recordingIDParam,
				{Name: "sections", Type: paramArray, Enum: analysisSections, Description: "Sections to return; default all"},
				{Name: "player", Type: paramString, Description: "Only list roster entries and kills whose player name contains this, any case"},
			},
			Example: map[string]any{"id": "42", "sections": []string{"summary", "combat", "fps"}},
			Run:     h.toolAnalyzeRecording,
		},
		{
			Name: "recording_statistics", Title: "Recording statistics", Access: roleViewer,
			Description: "Per-player results of one recording from the player index: side, role, kills, deaths, team kills, hits, shots, incapacitations, play time and distance traveled; plus weapon and asset rankings.",
			Params: []agentParam{
				recordingIDParam,
				{Name: "sections", Type: paramArray, Enum: statisticsSections, Description: "Sections to return; default all"},
				{Name: "player", Type: paramString, Description: "Only players whose name contains this, any case"},
				{Name: "limit", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(maxAgentListItems), Default: defaultAgentListItems, Description: "Entries per section"},
			},
			Example: map[string]any{"id": "42", "sections": []string{"players"}},
			Run:     h.toolRecordingStatistics,
		},
		{
			Name: "download_recording", Title: "Download a recording", Access: roleViewer,
			Description: "The download URL of a recording as gzip-compressed OCAP JSON, the format the classic tools read, and whether it can be served. The URL serves this recording only, and answers 404 once it is replaced or deleted. Native v2 recordings are exported on request. On private servers, the URL requires a viewer or admin login token or an API key with unrestricted REST access. A tool-scoped API key needs a separate credential for downloads.",
			Params:      []agentParam{recordingIDParam},
			Example:     map[string]any{"id": "42"},
			Run:         h.toolDownloadRecording,
		},
		{
			Name: "search_players", Title: "Search players", Access: roleViewer,
			Description: "Find players by in-game name or Steam UID across all indexed recordings, with mission, kill and death totals. Without query, lists the most active players.",
			Params: []agentParam{
				{Name: "query", Type: paramString, Description: "In-game name contains, any case, or a Steam UID"},
				{Name: "limit", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(maxPlayerResults), Default: defaultPlayerResults, Description: "Players to return"},
			},
			Example: map[string]any{"query": "smith"},
			Run:     h.toolSearchPlayers,
		},
		{
			Name: "player_profile", Title: "Player profile", Access: roleViewer,
			Description: "A player's record across all recordings: aliases, totals, sides played, first and last mission, each recording they played and the missions they authored.",
			Params: []agentParam{
				{Name: "uid", Type: paramString, Description: "Steam UID; give uid or name"},
				{Name: "name", Type: paramString, Description: "In-game name of a player recorded without a Steam UID; ignored with uid"},
				{Name: "limit", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(maxAgentListItems), Default: 25, Description: "Recordings to list, newest first"},
			},
			Example: map[string]any{"uid": "76561198000000000"},
			Run:     h.toolPlayerProfile,
		},
		{
			Name: "player_leaderboard", Title: "Player leaderboard", Access: roleViewer,
			Description: "Rank players of completed recordings by kills, deaths, accuracy, K/D and more, optionally only in recordings with given tags; page with cursor.",
			Params: []agentParam{
				{Name: "query", Type: paramString, Description: "Only players whose name or alias contains this"},
				{Name: "tags", Type: paramArray, Description: "Only recordings with one of these exact tags"},
				{Name: "sort", Type: paramString, Enum: leaderboardSortEnum, Default: "kills", Description: "Ranking field"},
				{Name: "dir", Type: paramString, Enum: []string{"asc", "desc"}, Default: "desc", Description: "Direction"},
				{Name: "limit", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(maxLeaderboardLimit), Default: 25, Description: "Players per page"},
				{Name: "cursor", Type: paramString, Description: "nextCursor of the previous page, with the same filters and order"},
			},
			Example: map[string]any{"sort": "kd", "limit": 10},
			Run:     h.toolPlayerLeaderboard,
		},
		{
			Name: "archive_statistics", Title: "Archive statistics", Access: roleViewer,
			Description: "Totals across all completed recordings: players, shots, hits, kills, team kills, incapacitations, play time, and the top maps, roles, groups, authors, months, assets and weapons.",
			Params: []agentParam{
				{Name: "top", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(maxAgentListItems), Default: defaultAgentTopItems, Description: "Entries per ranking"},
			},
			Run: h.toolArchiveStatistics,
		},
		{
			Name: "list_worlds", Title: "List worlds", Access: roleViewer,
			Description: "The maps installed on this server, with their display names.",
			Run:         h.toolListWorlds,
		},
	}
	tools = append(tools, h.recordingDataTools()...)
	tools = append(tools, h.adminAgentTools()...)
	return append(tools, h.opsAgentTools()...)
}

func (h *Handler) toolServerOverview(ctx context.Context, call *agentCall) (*agentResult, error) {
	summary, err := h.repoOperation.Summary(ctx)
	if err != nil {
		return nil, err
	}
	players, err := h.repoOperation.PlayersSummary(ctx)
	if err != nil {
		return nil, err
	}
	newest, err := h.repoOperation.Select(ctx, Filter{Sort: "date", Dir: "desc", Limit: 5})
	if err != nil {
		return nil, err
	}
	recent := make([]agentRecording, len(newest))
	for i, op := range newest {
		recent[i] = h.recordingView(call.r, op)
	}
	data := map[string]any{
		"server": map[string]any{
			"version":  BuildVersion,
			"commit":   BuildCommit,
			"built":    BuildDate,
			"url":      h.absoluteURL(call.r, "/"),
			"authMode": h.setting.Auth.Mode,
			"yourRole": roleName(call.role),
		},
		"features": map[string]bool{
			"conversion":        h.setting.Conversion.Enabled,
			"streaming":         h.setting.Streaming.Enabled,
			"recordingAnalysis": h.recordingWorker != nil,
			"mapTool":           h.maptoolMgr != nil,
		},
		"recordings":       summary,
		"players":          players,
		"newestRecordings": recent,
	}
	next := []agentNext{
		{Tool: "search_recordings", Arguments: map[string]any{"limit": 10}, Reason: "browse recent recordings"},
		{Tool: "player_leaderboard", Arguments: map[string]any{"limit": 10}, Reason: "see the most successful players"},
		{Tool: "archive_statistics", Reason: "totals and rankings across the archive"},
	}
	return &agentResult{
		Summary: fmt.Sprintf("%d recordings on %d worlds, %d players indexed.", summary.Total, len(summary.Worlds), players.Players),
		Data:    data,
		Next:    next,
	}, nil
}

func (h *Handler) toolWhoami(ctx context.Context, call *agentCall) (*agentResult, error) {
	allowed := []string{}
	for _, tool := range h.callableTools(call.p) {
		allowed = append(allowed, tool.Name)
	}
	summary := "This request acts as " + call.role + "."
	if call.p.scoped() {
		summary = fmt.Sprintf("This request acts as %s, limited to %d tools.", call.role, len(allowed))
	}
	return &agentResult{
		Summary: summary,
		Data: map[string]any{
			"role":     call.role,
			"subject":  call.p.subject,
			"scoped":   call.p.scoped(),
			"authMode": h.setting.Auth.Mode,
			"tools":    allowed,
			"howTo":    h.authHowTo(),
		},
	}, nil
}

func (h *Handler) toolSearchRecordings(ctx context.Context, call *agentCall) (*agentResult, error) {
	filter := Filter{
		Query:     call.str("query"),
		Name:      call.str("name"),
		Tag:       call.str("tag"),
		TagExact:  call.str("tagExact"),
		Worlds:    call.strs("world"),
		Player:    call.str("player"),
		PlayerUID: call.str("playerUid"),
		Newer:     call.str("newer"),
		Older:     call.str("older"),
		SinceID:   int64(call.integer("sinceId")),
		Limit:     call.integer("limit"),
		After:     call.str("cursor"),
	}
	if sort := call.str("sort"); sort != "id" {
		filter.Sort, filter.Dir = sort, call.str("dir")
	}
	if filter.Query != "" {
		filter.queryWorlds = h.worldsNamed(filter.Query)
	}
	total, err := h.repoOperation.Count(ctx, filter)
	if err != nil {
		return nil, err
	}
	ops, err := h.repoOperation.Select(ctx, filter)
	if errors.Is(err, ErrInvalidCursor) {
		return nil, agentErrorf(http.StatusBadRequest, "invalid_argument", "pass nextCursor from the previous page unchanged, with the same filters",
			"cursor is not one this server returned")
	}
	if err != nil {
		return nil, err
	}
	recordings := make([]agentRecording, len(ops))
	for i, op := range ops {
		recordings[i] = h.recordingView(call.r, op)
	}
	data := map[string]any{"total": total, "recordings": recordings}
	var next []agentNext
	if cursor := filter.NextCursor(ops); cursor != "" {
		data["nextCursor"] = cursor
		args := maps.Clone(call.args)
		args["cursor"] = cursor
		next = append(next, agentNext{Tool: "search_recordings", Arguments: args, Reason: "next page"})
	}
	if len(ops) > 0 {
		next = append(next,
			agentNext{Tool: "get_recording", Arguments: map[string]any{"id": strconv.FormatInt(ops[0].ID, 10)}, Reason: "details of the first result"},
			agentNext{Tool: "analyze_recording", Arguments: map[string]any{"id": strconv.FormatInt(ops[0].ID, 10)}, Reason: "how the first result's mission went"})
	}
	return &agentResult{
		Summary: fmt.Sprintf("%d recordings match; showing %d.", total, len(ops)),
		Data:    data,
		Next:    next,
	}, nil
}

func (h *Handler) toolGetRecording(ctx context.Context, call *agentCall) (*agentResult, error) {
	op, err := h.findRecording(ctx, call.str("id"))
	if err != nil {
		return nil, err
	}
	id := strconv.FormatInt(op.ID, 10)
	detail := map[string]any{
		"recording":       h.recordingView(call.r, *op),
		"sides":           op.SideComposition,
		"focusStartFrame": op.FocusStart,
		"focusEndFrame":   op.FocusEnd,
		"files":           h.recordingFiles(op.Filename),
		"playbackReady":   op.ConversionStatus == ConversionStatusCompleted,
	}
	return &agentResult{
		Summary: fmt.Sprintf("%q on %s, %s, %s, %d players, %s.", op.MissionName, op.WorldName, op.Date,
			formatDuration(op.MissionDuration), op.PlayerCount, op.ConversionStatus),
		Data: detail,
		Next: []agentNext{
			{Tool: "analyze_recording", Arguments: map[string]any{"id": id}, Reason: "how the mission went"},
			{Tool: "recording_statistics", Arguments: map[string]any{"id": id, "sections": []string{"players"}}, Reason: "per-player results"},
			{Tool: "download_recording", Arguments: map[string]any{"id": id}, Reason: "the recording file"},
		},
	}, nil
}

// lookupResult is one filename lookup_recordings resolved.
type lookupResult struct {
	Input      string           `json:"input"`
	Filename   string           `json:"filename"`
	State      string           `json:"state"`
	Recordings []agentRecording `json:"recordings"`
	Files      *recordingFiles  `json:"files,omitempty"`
}

// recordingSuffixes are the extensions a recording filename may be given
// with. Stored names carry none, but rows written by older recorders do.
var recordingSuffixes = []string{".json.gz", ".json", ".gz"}

func (h *Handler) toolLookupRecordings(ctx context.Context, call *agentCall) (*agentResult, error) {
	names := call.strs("filenames")
	if len(names) > maxAgentLookups {
		return nil, agentErrorf(http.StatusBadRequest, "invalid_argument", "split the list into several calls",
			"at most %d filenames per call, not %d", maxAgentLookups, len(names))
	}
	counts := map[string]int{}
	results := make([]lookupResult, 0, len(names))
	for _, input := range names {
		result, err := h.lookupRecording(ctx, call.r, input)
		if err != nil {
			return nil, err
		}
		counts[result.State]++
		results = append(results, result)
	}
	return &agentResult{
		Summary: fmt.Sprintf("%d filenames: %d published, %d missing files, %d unregistered files, %d absent, %d invalid.",
			len(results), counts["published"], counts["missing_files"], counts["unregistered_files"], counts["absent"], counts["invalid_name"]),
		Data: map[string]any{
			"results": results,
			"states": map[string]string{
				"published":          "listed, with its data on disk",
				"missing_files":      "listed, but no data file is on disk",
				"unregistered_files": "data is on disk, but no recording lists it",
				"absent":             "neither listed nor on disk",
				"invalid_name":       "not a valid recording filename",
			},
		},
	}, nil
}

func (h *Handler) lookupRecording(ctx context.Context, r *http.Request, input string) (lookupResult, error) {
	base, valid := recordingBase(input)
	result := lookupResult{Input: input, Filename: base, Recordings: []agentRecording{}}
	if !valid {
		result.State = "invalid_name"
		return result, nil
	}
	ops, err := h.recordingsByFilename(ctx, base)
	if err != nil {
		return result, err
	}
	// A legacy row can name the file itself or use a suffixed storage
	// key. Only count files belonging to a matching row when one exists.
	baseFiles := h.recordingFiles(base)
	var files recordingFiles
	if len(ops) == 0 {
		files = baseFiles
	}
	for _, op := range ops {
		result.Recordings = append(result.Recordings, h.recordingView(r, op))
		matched := h.recordingFiles(op.Filename)
		if !matched.JSONGzip && op.Filename == base+".json.gz" && baseFiles.JSONGzip {
			matched.JSONGzip, matched.JSONGzipBytes = true, baseFiles.JSONGzipBytes
		}
		if matched.JSONGzip && !files.JSONGzip {
			files.JSONGzip, files.JSONGzipBytes = true, matched.JSONGzipBytes
		}
		files.JSON = files.JSON || matched.JSON || (op.Filename == base+".json" && baseFiles.JSON)
		files.Protobuf = files.Protobuf || matched.Protobuf
	}
	result.Files = &files
	listed, stored := len(ops) > 0, files.JSONGzip || files.JSON || files.Protobuf
	switch {
	case listed && stored:
		result.State = "published"
	case listed:
		result.State = "missing_files"
	case stored:
		result.State = "unregistered_files"
	default:
		result.State = "absent"
	}
	return result, nil
}

// recordingBase strips a recording extension from input and reports whether
// the rest is a name a recording can be stored under.
func recordingBase(input string) (string, bool) {
	base := input
	for _, suffix := range recordingSuffixes {
		if trimmed, ok := strings.CutSuffix(base, suffix); ok {
			base = trimmed
			break
		}
	}
	return base, !isInvalidStorageName(base)
}

// recordingsByFilename returns the recordings stored under base with any of
// the extensions older recorders kept in the filename.
func (h *Handler) recordingsByFilename(ctx context.Context, base string) ([]Operation, error) {
	var found []Operation
	for _, variant := range []string{base, base + ".json.gz", base + ".json", base + ".gz"} {
		ops, err := h.repoOperation.Select(ctx, Filter{Filename: variant})
		if err != nil {
			return nil, err
		}
		found = append(found, ops...)
	}
	return found, nil
}

// readableRecording finds the recording ref names for a tool that reads its
// stored copy: one the worker can read and that is not being recorded.
func (h *Handler) readableRecording(ctx context.Context, ref string) (*Operation, error) {
	if h.recordingWorker == nil {
		return nil, agentErrorf(http.StatusServiceUnavailable, "unavailable", "download_recording gives the file to read locally",
			"reading recordings is not available on this server")
	}
	op, err := h.findRecording(ctx, ref)
	if err != nil {
		return nil, err
	}
	if op.ConversionStatus == ConversionStatusStreaming {
		return nil, agentErrorf(http.StatusConflict, "recording_in_progress", "read it once the mission has ended",
			"%q is still being recorded", op.MissionName)
	}
	return op, nil
}

// readFailure is the answer to a failed read of op's stored copy.
func readFailure(op *Operation, err error) error {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	if errors.Is(err, ErrRecordingUnavailable) {
		return agentErrorf(http.StatusConflict, "recording_unavailable", "call again in a moment",
			"%q is being replaced or recovered", op.MissionName)
	}
	// The cause names paths on the server, which viewers do not see.
	slog.Warn("agent recording read failed", "operation_id", op.ID, "error", err)
	return agentErrorf(http.StatusUnprocessableEntity, "unreadable_recording",
		"get_recording shows its files; an admin can run reindex_recording or convert_recording",
		"the recording could not be read")
}

func (h *Handler) toolAnalyzeRecording(ctx context.Context, call *agentCall) (*agentResult, error) {
	op, err := h.readableRecording(ctx, call.str("id"))
	if err != nil {
		return nil, err
	}
	analysis, err := h.analyzeRecording(ctx, *op)
	if err != nil {
		return nil, readFailure(op, err)
	}
	sections := call.strs("sections")
	if len(sections) == 0 {
		sections = analysisSections
	}
	view := filterAnalysis(analysis, call.str("player"))
	data := map[string]any{"recording": h.recordingView(call.r, *op)}
	for _, section := range sections {
		switch section {
		case "summary":
			data["summary"] = map[string]any{
				"source": view.Source, "worldName": view.WorldName, "missionName": view.MissionName,
				"missionAuthor": view.MissionAuthor, "addonVersion": view.AddonVersion, "extensionVersion": view.ExtensionVersion,
				"captureDelaySeconds": view.CaptureDelaySeconds, "endFrame": view.EndFrame,
				"durationSeconds": view.DurationSeconds, "duration": formatDuration(view.DurationSeconds),
				"endMission": view.EndMission,
			}
		case "roster":
			data["roster"] = view.Roster
		case "combat":
			data["combat"] = view.Combat
		case "connections":
			data["connections"] = view.Connections
		case "fps":
			data["serverFps"] = view.ServerFPS
		case "zeus":
			data["zeus"] = view.Zeus
		case "events":
			data["eventCounts"] = view.EventCounts
		case "integrity":
			data["integrity"] = view.Integrity
		}
	}
	summary := fmt.Sprintf("%q: %s, %d players, %d killed (%d vehicles); by players %d kills, %d team kills, %d vehicles; %d same-side kills, %d player deaths, %d disconnects.",
		view.MissionName, formatDuration(view.DurationSeconds), view.Roster.DistinctPlayers, view.Combat.Kills, view.Combat.VehicleKills,
		view.Combat.KillsByPlayers, view.Combat.TeamKillsByPlayers, view.Combat.VehicleKillsByPlayers, view.Combat.SameSideKills,
		view.Combat.PlayerDeaths, view.Connections.Disconnects)
	if view.ServerFPS != nil {
		summary += fmt.Sprintf(" Server FPS median %.1f, low 5%% %.1f.", view.ServerFPS.Median, view.ServerFPS.Low5Percent)
	}
	id := strconv.FormatInt(op.ID, 10)
	return &agentResult{
		Summary: summary,
		Data:    data,
		Next: []agentNext{
			{Tool: "recording_statistics", Arguments: map[string]any{"id": id, "sections": []string{"players"}},
				Reason: "per-player kills, deaths and incapacitations, which count ACE Medical deaths without a killed event"},
		},
	}, nil
}

// filterAnalysis narrows an analysis's player lists to names containing
// player. The cached analysis is not modified.
func filterAnalysis(a *RecordingAnalysis, player string) RecordingAnalysis {
	view := *a
	needle := strings.ToLower(strings.TrimSpace(player))
	if needle == "" {
		return view
	}
	matches := func(names ...string) bool {
		for _, name := range names {
			if strings.Contains(strings.ToLower(name), needle) {
				return true
			}
		}
		return false
	}
	view.Roster.Players = slices.DeleteFunc(slices.Clone(a.Roster.Players), func(p AnalysisPlayer) bool { return !matches(p.Name) })
	keepKills := func(kills []AnalysisKill) []AnalysisKill {
		return slices.DeleteFunc(slices.Clone(kills), func(k AnalysisKill) bool { return !matches(k.Killer, k.Victim) })
	}
	view.Combat.PlayerDeathTimeline = keepKills(a.Combat.PlayerDeathTimeline)
	view.Combat.SameSideKillList = keepKills(a.Combat.SameSideKillList)
	return view
}

func (h *Handler) toolRecordingStatistics(ctx context.Context, call *agentCall) (*agentResult, error) {
	op, err := h.findRecording(ctx, call.str("id"))
	if err != nil {
		return nil, err
	}
	stats, err := h.repoOperation.MissionStatistics(ctx, op.ID)
	if err != nil {
		return nil, err
	}
	sections := call.strs("sections")
	if len(sections) == 0 {
		sections = statisticsSections
	}
	limit := call.integer("limit")
	needle := strings.ToLower(call.str("player"))
	players := slices.DeleteFunc(slices.Clone(stats.Players), func(p PlayerMission) bool {
		return needle != "" && !strings.Contains(strings.ToLower(p.Name), needle)
	})
	data := map[string]any{
		"recording":     h.recordingView(call.r, *op),
		"indexReady":    stats.IndexReady,
		"playbackReady": stats.PlaybackReady,
	}
	for _, section := range sections {
		switch section {
		case "players":
			data["playerCount"] = len(players)
			data["players"] = players[:min(len(players), limit)]
		case "weapons":
			data["weapons"] = stats.Weapons[:min(len(stats.Weapons), limit)]
		case "assets":
			data["assets"] = stats.Assets[:min(len(stats.Assets), limit)]
		}
	}
	summary := fmt.Sprintf("%q: %d players, %d weapons, %d assets.", stats.MissionName, len(stats.Players), len(stats.Weapons), len(stats.Assets))
	if !stats.IndexReady {
		summary += " The player index is still being built; figures may be incomplete."
	}
	return &agentResult{Summary: summary, Data: data}, nil
}

func (h *Handler) toolDownloadRecording(ctx context.Context, call *agentCall) (*agentResult, error) {
	op, err := h.findRecording(ctx, call.str("id"))
	if err != nil {
		return nil, err
	}
	files := h.recordingFiles(op.Filename)
	downloadURL := h.recordingDownloadURL(call.r, *op)
	data := map[string]any{
		"recording": h.recordingView(call.r, *op),
		"url":       downloadURL,
		"format":    "OCAP JSON, gzip-compressed (.json.gz)",
		"files":     files,
	}
	if h.setting.Auth.Mode != "public" {
		data["headers"] = map[string]string{"Authorization": "Bearer <viewer or admin login token or unrestricted API key>"}
		data["requiresUnscopedRESTCredential"] = true
		data["requiresSeparateCredential"] = call.p.scoped()
	}
	switch {
	case files.JSONGzip:
		data["available"] = true
		data["sizeBytes"] = files.JSONGzipBytes
		data["note"] = "served as stored"
	case op.StorageFormat == "protobuf" && op.SchemaVersion == uint32(storage.SchemaVersionV2) &&
		op.ConversionStatus == ConversionStatusCompleted && files.Protobuf:
		data["available"] = true
		data["note"] = "native v2 recording, exported to OCAP JSON on request; the first download of a long mission takes a while"
	default:
		data["available"] = false
		data["note"] = "no .json.gz copy is stored and this recording cannot be exported; open it in playback instead"
	}
	summary := fmt.Sprintf("Download %q from %s.", op.MissionName, downloadURL)
	if data["available"] == false {
		summary = fmt.Sprintf("%q has no downloadable OCAP JSON copy.", op.MissionName)
	} else if data["requiresSeparateCredential"] == true {
		summary += " Use a separate viewer or admin login token or unrestricted API key to open the URL."
	}
	return &agentResult{Summary: summary, Data: data}, nil
}

func (h *Handler) toolSearchPlayers(ctx context.Context, call *agentCall) (*agentResult, error) {
	players, err := h.repoOperation.SearchPlayers(ctx, call.str("query"), call.integer("limit"))
	if err != nil {
		return nil, err
	}
	type playerResult struct {
		PlayerSummary
		Links map[string]string `json:"links"`
	}
	results := make([]playerResult, len(players))
	for i, p := range players {
		results[i] = playerResult{PlayerSummary: p, Links: map[string]string{"profile": h.playerPageURL(call.r, p.UID, p.Name)}}
	}
	var next []agentNext
	if len(players) > 0 {
		next = append(next, agentNext{Tool: "player_profile", Arguments: playerRef(players[0].UID, players[0].Name), Reason: "the first player's full record"})
	}
	return &agentResult{
		Summary: fmt.Sprintf("%d players found.", len(players)),
		Data:    map[string]any{"players": results},
		Next:    next,
	}, nil
}

func (h *Handler) toolPlayerProfile(ctx context.Context, call *agentCall) (*agentResult, error) {
	uid, name := call.str("uid"), call.str("name")
	if PlayerKey(uid, name) == "" {
		return nil, agentErrorf(http.StatusBadRequest, "missing_argument", "search_players finds a player's uid or name", "give uid or name")
	}
	profile, err := h.repoOperation.GetPlayerProfile(ctx, uid, name)
	if errors.Is(err, ErrNotFound) {
		return nil, agentErrorf(http.StatusNotFound, "not_found", "search_players finds players by part of their name", "no player matches")
	}
	if err != nil {
		return nil, err
	}
	limit := call.integer("limit")
	recordings := len(profile.Recordings)
	view := *profile
	view.Recordings = profile.Recordings[:min(recordings, limit)]
	view.AuthoredRecordings = profile.AuthoredRecordings[:min(len(profile.AuthoredRecordings), limit)]
	var next []agentNext
	if recordings > 0 {
		next = append(next, agentNext{Tool: "recording_statistics",
			Arguments: map[string]any{"id": strconv.FormatInt(profile.Recordings[0].OperationID, 10), "player": profile.Name},
			Reason:    "the player's latest mission"})
	}
	return &agentResult{
		Summary: fmt.Sprintf("%s: %d missions, %d kills, %d deaths, last played %s.", profile.Name, profile.Missions, profile.Kills, profile.Deaths, profile.LastPlayed),
		Data: map[string]any{
			"profile":         view,
			"recordingsTotal": recordings,
			"links":           map[string]string{"profile": h.playerPageURL(call.r, profile.UID, profile.Name)},
		},
		Next: next,
	}, nil
}

func (h *Handler) toolPlayerLeaderboard(ctx context.Context, call *agentCall) (*agentResult, error) {
	page, err := h.repoOperation.PlayerLeaderboard(ctx, leaderboardQuery{Query: call.str("query"), Tags: call.strs("tags"),
		Sort: call.str("sort"), Dir: call.str("dir"), Limit: call.integer("limit"), After: call.str("cursor")})
	if errors.Is(err, ErrInvalidCursor) {
		return nil, agentErrorf(http.StatusBadRequest, "invalid_argument", "pass nextCursor from the previous page unchanged, with the same filters and order",
			"cursor is not one this server returned for this order")
	}
	if err != nil {
		return nil, err
	}
	var next []agentNext
	if page.NextCursor != "" {
		args := maps.Clone(call.args)
		args["cursor"] = page.NextCursor
		next = append(next, agentNext{Tool: "player_leaderboard", Arguments: args, Reason: "next page"})
	}
	return &agentResult{
		Summary: fmt.Sprintf("%d players ranked by %s across %d recordings; showing %d.", page.Total, call.str("sort"), page.Recordings, len(page.Players)),
		Data:    page,
		Next:    next,
	}, nil
}

func (h *Handler) toolArchiveStatistics(ctx context.Context, call *agentCall) (*agentResult, error) {
	stats, err := h.repoOperation.ArchiveStatistics(ctx)
	if err != nil {
		return nil, err
	}
	top := call.integer("top")
	view := *stats
	view.Maps = stats.Maps[:min(len(stats.Maps), top)]
	view.Roles = stats.Roles[:min(len(stats.Roles), top)]
	view.Groups = stats.Groups[:min(len(stats.Groups), top)]
	view.Authors = stats.Authors[:min(len(stats.Authors), top)]
	view.Months = stats.Months[:min(len(stats.Months), top)]
	view.Assets = stats.Assets[:min(len(stats.Assets), top)]
	view.Weapons = make([]StatisticsWeapon, min(len(stats.Weapons), top))
	for i := range view.Weapons {
		weapon := stats.Weapons[i]
		weapon.Players = weapon.Players[:min(len(weapon.Players), 5)]
		view.Weapons[i] = weapon
	}
	return &agentResult{
		Summary: fmt.Sprintf("%d recordings, %d players, %d kills, %d team kills, %s played.",
			stats.Recordings, stats.Players, stats.Kills, stats.TeamKills, formatDuration(stats.DurationSeconds)),
		Data: view,
	}, nil
}

func (h *Handler) toolListWorlds(ctx context.Context, call *agentCall) (*agentResult, error) {
	worlds, err := ScanWorlds(h.setting.Maps)
	if err != nil {
		return nil, err
	}
	return &agentResult{
		Summary: fmt.Sprintf("%d worlds installed.", len(worlds)),
		Data:    map[string]any{"worlds": worlds},
	}, nil
}

// agentRecording is a recording as the agent API lists it.
type agentRecording struct {
	ID              int64          `json:"id"`
	MissionName     string         `json:"missionName"`
	WorldName       string         `json:"worldName"`
	Date            string         `json:"date"`
	Tag             string         `json:"tag,omitempty"`
	Author          string         `json:"author,omitempty"`
	DurationSeconds float64        `json:"durationSeconds"`
	Duration        string         `json:"duration"`
	Players         int            `json:"players"`
	Kills           int            `json:"kills"`
	PlayerKills     int            `json:"playerKills"`
	Status          string         `json:"status"`
	StorageFormat   string         `json:"storageFormat"`
	SchemaVersion   uint32         `json:"schemaVersion,omitempty"`
	Filename        string         `json:"filename"`
	Links           recordingLinks `json:"links"`
}

type recordingLinks struct {
	Playback   string `json:"playback"`
	Statistics string `json:"statistics"`
	Download   string `json:"download"`
	API        string `json:"api"`
}

func (h *Handler) recordingView(r *http.Request, op Operation) agentRecording {
	id := strconv.FormatInt(op.ID, 10)
	return agentRecording{
		ID: op.ID, MissionName: op.MissionName, WorldName: op.WorldName, Date: op.Date, Tag: op.Tag,
		Author: op.MissionAuthor, DurationSeconds: op.MissionDuration, Duration: formatDuration(op.MissionDuration),
		Players: op.PlayerCount, Kills: op.KillCount, PlayerKills: op.PlayerKillCount,
		Status: op.ConversionStatus, StorageFormat: op.StorageFormat, SchemaVersion: op.SchemaVersion, Filename: op.Filename,
		Links: recordingLinks{
			Playback:   h.absoluteURL(r, "/recording/"+id+"/"+url.PathEscape(op.Filename)),
			Statistics: h.absoluteURL(r, "/statistics?mission="+id),
			Download:   h.recordingDownloadURL(r, op),
			API:        h.absoluteURL(r, "/api/v1/operations/"+id),
		},
	}
}

// recordingDownloadURL is the address of op's OCAP JSON, and of no other
// recording's that takes its filename later.
func (h *Handler) recordingDownloadURL(r *http.Request, op Operation) string {
	return h.absoluteURL(r, "/data/"+url.PathEscape(op.Filename)+".json.gz?"+recordingIDQuery+"="+strconv.FormatInt(op.ID, 10))
}

// recordingFiles is what is stored on disk for a recording.
type recordingFiles struct {
	JSONGzip      bool  `json:"jsonGzip"`
	JSONGzipBytes int64 `json:"jsonGzipBytes,omitempty"`
	JSON          bool  `json:"json"`
	Protobuf      bool  `json:"protobuf"`
}

func (h *Handler) recordingFiles(filename string) recordingFiles {
	var files recordingFiles
	if isInvalidStorageName(filename) {
		return files
	}
	if info, err := os.Stat(filepath.Join(h.setting.Data, filename+".json.gz")); err == nil && info.Mode().IsRegular() {
		files.JSONGzip, files.JSONGzipBytes = true, info.Size()
	}
	if info, err := os.Stat(filepath.Join(h.setting.Data, filename+".json")); err == nil && info.Mode().IsRegular() {
		files.JSON = true
	}
	if info, err := os.Stat(filepath.Join(h.setting.Data, filename, "manifest.pb")); err == nil && info.Mode().IsRegular() {
		files.Protobuf = true
	}
	return files
}

// findRecording finds a recording by id or, failing that, stored filename,
// as GET /api/v1/operations/{id} does.
func (h *Handler) findRecording(ctx context.Context, ref string) (*Operation, error) {
	op, err := h.repoOperation.GetByID(ctx, ref)
	if errors.Is(err, sql.ErrNoRows) {
		op, err = h.repoOperation.GetByFilename(ctx, ref)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return nil, agentErrorf(http.StatusNotFound, "not_found",
			"search_recordings finds recordings by name; lookup_recordings resolves filenames with extensions",
			"no recording has id or filename %q", ref)
	}
	return op, err
}

func (h *Handler) playerPageURL(r *http.Request, uid, name string) string {
	query := url.Values{}
	if uid != "" {
		query.Set("uid", uid)
	} else {
		query.Set("name", name)
	}
	return h.absoluteURL(r, "/players?"+query.Encode())
}

func playerRef(uid, name string) map[string]any {
	if uid != "" {
		return map[string]any{"uid": uid}
	}
	return map[string]any{"name": name}
}

// agentFromFuego turns an error a shared REST helper returned into the
// envelope's error, keeping its status and detail.
func agentFromFuego(err error) error {
	var status fuego.ErrorWithStatus
	if !errors.As(err, &status) {
		return err
	}
	code := map[int]string{http.StatusBadRequest: "invalid_argument", http.StatusForbidden: "forbidden", http.StatusNotFound: "not_found", http.StatusConflict: "conflict"}[status.StatusCode()]
	if code == "" {
		return err
	}
	message := err.Error()
	var detail fuego.ErrorWithDetail
	if errors.As(err, &detail) && detail.DetailMsg() != "" {
		message = detail.DetailMsg()
	}
	return &agentError{Status: status.StatusCode(), Code: code, Message: message}
}

// formatDuration renders seconds as 1h 05m, 12m 03s or 45s.
func formatDuration(seconds float64) string {
	total := int(seconds + 0.5)
	h, m, s := total/3600, total%3600/60, total%60
	switch {
	case h > 0:
		return fmt.Sprintf("%dh %02dm", h, m)
	case m > 0:
		return fmt.Sprintf("%dm %02ds", m, s)
	default:
		return fmt.Sprintf("%ds", s)
	}
}
