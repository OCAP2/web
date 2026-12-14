package server

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"strconv"
	"strings"

	"github.com/go-fuego/fuego"
)

const (
	// maxOperationsPage caps one page of the recording list.
	maxOperationsPage = 500
	// maxPlayerResults caps one player search.
	maxPlayerResults = 100
	// defaultPlayerResults is the player search size when limit is omitted.
	defaultPlayerResults = 20
)

// PlayerSearchParams documents the player search query.
type PlayerSearchParams struct {
	Query string `query:"q" description:"In-game name contains, any case, or a Steam UID; omitted lists the most active players"`
	Limit int    `query:"limit" description:"Players to return, at most 100; default 20"`
}

// PlayerProfileParams documents the player profile query. A player with a
// Steam UID is looked up by it; name finds a player recorded without one.
type PlayerProfileParams struct {
	UID  string `query:"uid" description:"Steam UID"`
	Name string `query:"name" description:"In-game name, any case, of a player recorded without a Steam UID; ignored with uid"`
}

// queryParams reads query parameters; every fuego context has it.
type queryParams interface {
	QueryParam(name string) string
}

// queryInt parses an optional integer query parameter from 0 to max; an
// omitted one is 0.
func queryInt(c queryParams, name string, max int) (int, error) {
	raw := c.QueryParam(name)
	if raw == "" {
		return 0, nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 0 || n > max {
		return 0, fmt.Errorf("%s must be an integer from 0 to %d", name, max)
	}
	return n, nil
}

// operationFilter reads and validates the recording list query.
func (h *Handler) operationFilter(c fuego.Context[any, Filter]) (Filter, error) {
	f := Filter{
		Filename:  c.QueryParam("filename"),
		Name:      c.QueryParam("name"),
		Older:     c.QueryParam("older"),
		Newer:     c.QueryParam("newer"),
		Tag:       c.QueryParam("tag"),
		TagExact:  c.QueryParam("tagExact"),
		Query:     strings.TrimSpace(c.QueryParam("q")),
		Player:    c.QueryParam("player"),
		PlayerUID: strings.TrimSpace(c.QueryParam("playerUid")),
		Sort:      c.QueryParam("sort"),
		Dir:       c.QueryParam("dir"),
		After:     c.QueryParam("after"),
	}
	for _, value := range c.QueryParamArr("world") {
		for _, world := range strings.Split(value, ",") {
			if world = strings.TrimSpace(world); world != "" {
				f.Worlds = append(f.Worlds, world)
			}
		}
	}
	if _, ok := operationSorts[f.Sort]; f.Sort != "" && !ok {
		return f, errors.New("sort must be date, name or duration")
	}
	if f.Dir != "" && f.Dir != "asc" && f.Dir != "desc" {
		return f, errors.New("dir must be asc or desc")
	}
	var err error
	if f.Limit, err = queryInt(c, "limit", maxOperationsPage); err != nil {
		return f, err
	}
	if f.Offset, err = queryInt(c, "offset", math.MaxInt32); err != nil {
		return f, err
	}
	sinceID, err := queryInt(c, "sinceId", math.MaxInt32)
	if err != nil {
		return f, err
	}
	f.SinceID = int64(sinceID)
	if f.Query != "" {
		f.queryWorlds = h.worldsNamed(f.Query)
	}
	return f, nil
}

// worldsNamed returns the installed worlds whose display name contains query,
// so a search for "Chernarus" finds recordings stored as "chernarus_summer".
// Unreadable maps leave the search to the stored world names.
func (h *Handler) worldsNamed(query string) []string {
	worlds, _ := ScanWorlds(h.setting.Maps)
	q := strings.ToLower(query)
	var names []string
	for _, w := range worlds {
		if strings.Contains(strings.ToLower(w.DisplayName), q) {
			names = append(names, strings.ToLower(w.Name))
		}
	}
	return names
}

// GetOperationsSummary describes every stored recording for the list header
// and filters.
func (h *Handler) GetOperationsSummary(c ContextNoBody) (*OperationsSummary, error) {
	return h.repoOperation.Summary(c.Context())
}

// SearchPlayers finds players by in-game name or Steam UID across all indexed
// recordings.
func (h *Handler) SearchPlayers(c fuego.Context[any, PlayerSearchParams]) ([]PlayerSummary, error) {
	limit, err := queryInt(c, "limit", maxPlayerResults)
	if err != nil {
		return nil, fuego.BadRequestError{Err: err, Detail: err.Error()}
	}
	if limit == 0 {
		limit = defaultPlayerResults
	}
	return h.repoOperation.SearchPlayers(c.Context(), c.QueryParam("q"), limit)
}

func (h *Handler) GetPlayersSummary(c ContextNoBody) (*PlayersSummary, error) {
	return h.repoOperation.PlayersSummary(c.Context())
}

func (h *Handler) GetArchiveStatistics(c ContextNoBody) (*ArchiveStatistics, error) {
	return h.repoOperation.ArchiveStatistics(c.Context())
}

func (h *Handler) GetMissionStatistics(c ContextNoBody) (*MissionStatistics, error) {
	id, err := strconv.ParseInt(c.PathParam("id"), 10, 64)
	if err != nil || id < 1 {
		return nil, fuego.BadRequestError{Detail: "id must be a positive integer"}
	}
	report, err := h.repoOperation.MissionStatistics(c.Context(), id)
	if errors.Is(err, ErrNotFound) {
		return nil, fuego.NotFoundError{Err: err, Detail: "recording not found"}
	}
	return report, err
}

// GetPlayerProfile returns a player's record across all indexed recordings.
func (h *Handler) GetPlayerProfile(c fuego.Context[any, PlayerProfileParams]) (*PlayerProfile, error) {
	uid, name := c.QueryParam("uid"), c.QueryParam("name")
	if PlayerKey(uid, name) == "" {
		return nil, fuego.BadRequestError{Detail: "uid or name is required"}
	}
	profile, err := h.repoOperation.GetPlayerProfile(c.Context(), uid, name)
	if errors.Is(err, ErrNotFound) {
		return nil, fuego.NotFoundError{Err: err, Detail: "player not found"}
	}
	return profile, err
}

// indexPlayers adds a saved recording to player search when an indexer is
// set. A failure leaves it eligible for the next backfill.
func (h *Handler) indexPlayers(ctx context.Context, op Operation) {
	if h.playerIndexer == nil {
		return
	}
	if err := h.playerIndexer.IndexPlayersFor(ctx, op); err != nil {
		slog.Warn("failed to index recording players", "operation_id", op.ID, "error", err)
	}
}
