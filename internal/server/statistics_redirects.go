package server

import (
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// redirectMissionStatistics preserves historical bookmarks. The target SPA
// reads the mission through the viewer-gated statistics route.
func (h *Handler) redirectMissionStatistics(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id < 1 {
		http.NotFound(w, r)
		return
	}
	query := url.Values{"mission": {strconv.FormatInt(id, 10)}}
	switch view := r.PathValue("view"); view {
	case "events", "weapons":
		query.Set("view", view)
	case "":
	default:
		http.NotFound(w, r)
		return
	}
	http.Redirect(w, r, h.statisticsPagePath()+"?"+query.Encode(), http.StatusTemporaryRedirect)
}

func (h *Handler) redirectArchiveStatistics(w http.ResponseWriter, r *http.Request) {
	http.Redirect(w, r, h.statisticsPagePath(), http.StatusTemporaryRedirect)
}

func (h *Handler) statisticsPagePath() string {
	return strings.TrimRight(h.setting.PrefixURL, "/") + "/statistics"
}
