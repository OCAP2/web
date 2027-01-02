package server

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"math"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/maptool"
	"github.com/OCAP2/web/internal/buildings"
	"github.com/OCAP2/web/internal/munitions"
	"github.com/OCAP2/web/internal/storage"
	"github.com/getkin/kin-openapi/openapi3"
	"github.com/go-fuego/fuego"
	"github.com/yohcop/openid-go"
	"golang.org/x/time/rate"
)

// ContextNoBody is the Fuego context type used by typed handlers that take no request body.
type ContextNoBody = fuego.ContextNoBody

// OpenAPISecuritySchemes defines the security schemes for the OpenAPI spec.
var OpenAPISecuritySchemes = openapi3.SecuritySchemes{
	"bearerAuth": &openapi3.SecuritySchemeRef{
		Value: openapi3.NewSecurityScheme().
			WithType("http").
			WithScheme("bearer").
			WithBearerFormat("JWT").
			WithDescription("JWT token obtained via Steam OpenID login"),
	},
}

const CacheDuration = 7 * 24 * time.Hour

func init() {
	// Windows lacks default registry entries for .mjs, .glb, and .wasm (or maps
	// them to text/plain), which causes browsers to reject workers, WebAssembly,
	// and binary glTF models served from the embedded frontend.
	_ = mime.AddExtensionType(".mjs", "text/javascript; charset=utf-8")
	_ = mime.AddExtensionType(".glb", "model/gltf-binary")
	_ = mime.AddExtensionType(".wasm", "application/wasm")
}

var (
	BuildVersion = "dev"
	BuildCommit  = "unknown"
	BuildDate    = "unknown"
)

// ConversionTrigger triggers async conversion of an operation
type ConversionTrigger interface {
	TriggerConversion(id int64, filename string)
}

// StatsComputer derives the dashboard stats (player count, kills, force
// composition) for one operation and stores them.
//
// Separate from ConversionTrigger because the two are independent: the stats
// come out of the manifest and are just as computable for a recording that will
// never be converted. Conversion writes them as part of its own manifest read,
// so this is only wired up when conversion is disabled.
type StatsComputer interface {
	ComputeStatsFor(ctx context.Context, op Operation) error
}

// PlayerIndexer indexes the players of one recording for player search and
// profiles. Uploads are indexed with their stats or by conversion; this covers
// streamed recordings, which neither touches.
type PlayerIndexer interface {
	IndexPlayersFor(ctx context.Context, op Operation) error
}

type Handler struct {
	repoOperation     *RepoOperation
	repoMarker        *RepoMarker
	repoAmmo          *RepoAmmo
	munitionsCatalog  *munitions.Catalog
	buildingsCatalog  *buildings.Catalog
	setting           Setting
	databaseFiles     databaseFiles
	jwt               *JWTManager
	conversionTrigger ConversionTrigger   // optional, nil if conversion disabled
	statsComputer     StatsComputer       // optional, set when conversion is disabled
	playerIndexer     PlayerIndexer       // optional, nil leaves streamed recordings to the backfill
	chatRedactor      *ChatRedactor       // masks #login passwords in stored files before serving them
	staticFS          fs.FS               // optional, nil disables static file serving
	maptoolMgr        *maptool.JobManager // optional, nil if maptool disabled
	maptoolCfg        *maptoolConfig      // optional, nil if maptool disabled
	openIDVerifier    openIDVerifier
	openIDCache       openid.DiscoveryCache
	openIDNonceStore  openid.NonceStore
	steamAPIBaseURL   string // override for testing; empty uses default

	spriteOnce    sync.Once
	spriteFiles   map[string][]byte
	spriteInitErr error

	streamsOnce sync.Once
	streams     *streamRegistry // resumable streaming sessions

	backgroundCtx   context.Context                  // ends with the server; jobs run in it
	recordingWorker RecordingWorker                  // optional, nil disables analysis and admin recording jobs
	precompress     PrecompressFunc                  // optional, nil disables the precompress job
	agentToolSet    *agentToolSet                    // the agent API's tools, nil while api.enabled is off
	agentJobs       *agentJobs                       // background jobs the admin tools started
	analyses        *analysisCache                   // recent recording analyses
	manifests       *recentCache[*storage.Manifest]  // recent recording manifests
	timelines       *recentCache[*RecordingTimeline] // recent manifests with their event resolution
	apiKeys         *apiKeyStore                     // managed API keys, nil without a database
	auditWrites     atomic.Int64                     // audit rows written, to prune every so often
	rejectedAudits  *rate.Limiter                    // audit rows refused calls may still write
	rateLimiter     *rateLimiter                     // per-caller agent API limits, nil when off
	events          *eventHub                        // recording changes for the event stream and webhooks
	now             func() time.Time                 // clock override for tests; nil uses time.Now
}

// HandlerOption configures the Handler
type HandlerOption func(*Handler)

// WithConversionTrigger sets the conversion trigger for event-driven conversion
func WithConversionTrigger(trigger ConversionTrigger) HandlerOption {
	return func(h *Handler) {
		h.conversionTrigger = trigger
	}
}

// WithStatsComputer sets the stats computer used when conversion is disabled,
// so an upload still gets its dashboard stats.
func WithStatsComputer(computer StatsComputer) HandlerOption {
	return func(h *Handler) {
		h.statsComputer = computer
	}
}

// WithPlayerIndexer sets the indexer that adds streamed recordings to player
// search and profiles once they are saved.
func WithPlayerIndexer(indexer PlayerIndexer) HandlerOption {
	return func(h *Handler) {
		h.playerIndexer = indexer
	}
}

// WithRecordingWorker sets the worker the agent API analyzes recordings with
// and runs the CLI's conversion and reindex commands through.
func WithRecordingWorker(worker RecordingWorker) HandlerOption {
	return func(h *Handler) {
		h.recordingWorker = worker
	}
}

// WithBackgroundContext sets the context background work started by a
// request runs in, so shutting the server down cancels it.
func WithBackgroundContext(ctx context.Context) HandlerOption {
	return func(h *Handler) {
		h.backgroundCtx = ctx
	}
}

// WithPrecompress sets the sidecar backfill the precompress admin tool runs.
func WithPrecompress(fn PrecompressFunc) HandlerOption {
	return func(h *Handler) {
		h.precompress = fn
	}
}

// WithStaticFS sets the filesystem used to serve the frontend
func WithStaticFS(fsys fs.FS) HandlerOption {
	return func(h *Handler) {
		h.staticFS = fsys
	}
}

// WithMapTool enables the maptool integration
func WithMapTool(jm *maptool.JobManager, tools maptool.ToolSet, mapsDir string) HandlerOption {
	return func(h *Handler) {
		h.maptoolMgr = jm
		h.maptoolCfg = &maptoolConfig{tools: tools, mapsDir: mapsDir}
	}
}

// Response types for typed Fuego handlers
type HealthResponse struct {
	Status string `json:"status"`
}

type VersionResponse struct {
	BuildVersion string `json:"BuildVersion"`
	BuildCommit  string `json:"BuildCommit"`
	BuildDate    string `json:"BuildDate"`
}

func NewHandler(
	s *fuego.Server,
	repoOperation *RepoOperation,
	repoMarker *RepoMarker,
	repoAmmo *RepoAmmo,
	setting Setting,
	opts ...HandlerOption,
) *Handler {
	return newHandler(s, repoOperation, repoMarker, repoAmmo, setting, opts...)
}

// sessionSigningKey is the key login tokens are signed with: the configured
// session secret, else the key kept next to the database. It is never the
// producer secret. Without a database on disk, or when no private file can be
// kept there, a key for this process alone is used: sessions then end at a
// restart.
func sessionSigningKey(repo *RepoOperation, configured string) []byte {
	if configured != "" {
		return []byte(configured)
	}
	if repo != nil {
		key, err := repo.SessionKey()
		if err == nil {
			return key
		}
		slog.Warn("login sessions end when the server stops; set auth.sessionSecret to keep them", "error", err)
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	return key
}

// newHandler registers the routes and returns the handler serving them.
func newHandler(
	s *fuego.Server,
	repoOperation *RepoOperation,
	repoMarker *RepoMarker,
	repoAmmo *RepoAmmo,
	setting Setting,
	opts ...HandlerOption,
) *Handler {
	hdlr := &Handler{
		repoOperation: repoOperation,
		repoMarker:    repoMarker,
		repoAmmo:      repoAmmo,
		setting:       setting,
	}

	// Apply options
	for _, opt := range opts {
		opt(hdlr)
	}
	if hdlr.chatRedactor == nil {
		hdlr.chatRedactor = NewChatRedactor(repoOperation, setting.Data)
	}
	if hdlr.munitionsCatalog == nil {
		hdlr.munitionsCatalog = loadMunitionsCatalog(setting.Munitions)
	}
	if hdlr.buildingsCatalog == nil {
		hdlr.buildingsCatalog = loadBuildingsCatalog(setting.Buildings)
	}
	if repoOperation != nil {
		hdlr.apiKeys = newAPIKeyStore(repoOperation)
		hdlr.databaseFiles = protectedDatabaseFiles(repoOperation.dbPath)
	}
	if len(hdlr.databaseFiles) == 0 {
		hdlr.databaseFiles = protectedDatabaseFiles(setting.DB)
	}

	hdlr.rejectedAudits = newRejectedAuditBudget()
	hdlr.startAuditRetention()
	hdlr.jwt = NewJWTManagerKey(sessionSigningKey(repoOperation, setting.Auth.SessionSecret), setting.Auth.SessionTTL)
	hdlr.openIDCache = openid.NewSimpleDiscoveryCache()
	hdlr.openIDNonceStore = openid.NewSimpleNonceStore()
	hdlr.openIDVerifier = defaultOpenIDVerifier{}

	prefixURL := strings.TrimRight(hdlr.setting.PrefixURL, "/")
	g := fuego.Group(s, prefixURL)

	fuego.Use(g, newCORSMiddleware(hdlr.setting.CORS.AllowedOrigins))

	bearerAuth := openapi3.SecurityRequirement{"bearerAuth": {}}

	// Health & info
	fuego.Get(g, "/api/healthcheck", hdlr.GetHealthcheck, fuego.OptionTags("Health"))
	fuego.Get(g, "/api/version", hdlr.GetVersion, fuego.OptionTags("Health"))

	fuego.GetStd(g, "/assorted-data", hdlr.redirectArchiveStatistics)
	fuego.GetStd(g, "/op/{id}", hdlr.redirectMissionStatistics)
	fuego.GetStd(g, "/op/{id}/{view}", hdlr.redirectMissionStatistics)

	// Public recording endpoints (own auth or needed before login)
	fuego.PostStd(g, "/api/v1/operations/add", hdlr.StoreOperation, fuego.OptionTags("Recordings"))
	fuego.Get(g, "/api/v1/customize", hdlr.GetCustomize, fuego.OptionTags("Recordings"))
	fuego.GetStd(g, "/api/v1/stream", hdlr.HandleStream, fuego.OptionTags("Recordings"))

	// Viewer-gated endpoints (require valid JWT in non-public modes)
	viewer := fuego.Group(g, "")
	fuego.Use(viewer, hdlr.requireViewer)
	fuego.Get(viewer, "/api/v1/operations", hdlr.GetOperations, fuego.OptionTags("Recordings"),
		fuego.OptionResponseHeader(totalCountHeader, "Recordings matching the filter, ignoring limit, offset and after"),
		fuego.OptionResponseHeader(nextCursorHeader, "The after of the next page; absent on the last"))
	fuego.Get(viewer, "/api/v1/operations/summary", hdlr.GetOperationsSummary, fuego.OptionTags("Recordings"))
	fuego.Get(viewer, "/api/v1/operations/{id}", hdlr.GetOperation, fuego.OptionTags("Recordings"))
	fuego.Get(viewer, "/api/v1/operations/{id}/statistics", hdlr.GetMissionStatistics, fuego.OptionTags("Recordings"))
	fuego.Get(viewer, "/api/v1/operations/{id}/marker-blacklist", hdlr.GetMarkerBlacklist, fuego.OptionTags("Recordings"))
	fuego.Get(viewer, "/api/v1/worlds", hdlr.GetWorlds, fuego.OptionTags("Recordings"))
	fuego.Get(viewer, "/api/v1/munitions", hdlr.GetMunitions, fuego.OptionTags("Recordings"))
	fuego.Get(viewer, "/api/v1/buildings/catalog", hdlr.GetBuildingsCatalog, fuego.OptionTags("Recordings"))
	fuego.GetStd(viewer, "/api/v1/buildings/assets/{hash}", hdlr.ServeBuildingAsset, fuego.OptionTags("Assets"))
	fuego.Get(viewer, "/api/v1/players", hdlr.SearchPlayers, fuego.OptionTags("Players"))
	fuego.Get(viewer, "/api/v1/players/leaderboard", hdlr.GetPlayerLeaderboard, fuego.OptionTags("Players"))
	fuego.Get(viewer, "/api/v1/players/summary", hdlr.GetPlayersSummary, fuego.OptionTags("Players"))
	fuego.Get(viewer, "/api/v1/players/profile", hdlr.GetPlayerProfile, fuego.OptionTags("Players"))
	fuego.Get(viewer, "/api/v1/statistics", hdlr.GetArchiveStatistics, fuego.OptionTags("Recordings"))

	// Assets (static file serving)
	cacheMiddleware := hdlr.cacheControl(CacheDuration)
	fuego.GetStd(viewer, "/data/{path...}", hdlr.GetData, fuego.OptionTags("Assets"), fuego.OptionMiddleware(hdlr.recordingCacheControl()))
	fuego.GetStd(g, "/images/markers/{name}/{color}", hdlr.GetMarker, fuego.OptionTags("Assets"), fuego.OptionMiddleware(cacheMiddleware))
	fuego.GetStd(g, "/images/markers/magicons/{name}", hdlr.GetAmmo, fuego.OptionTags("Assets"), fuego.OptionMiddleware(cacheMiddleware))
	fuego.GetStd(g, "/images/maps/fonts/{fontstack}/{range}", hdlr.GetFont, fuego.OptionTags("Assets"), fuego.OptionMiddleware(cacheMiddleware))
	fuego.GetStd(g, "/images/maps/sprites/{name}", hdlr.GetSprite, fuego.OptionTags("Assets"), fuego.OptionMiddleware(cacheMiddleware))
	fuego.GetStd(g, "/images/maps/{path...}", hdlr.GetMapTile, fuego.OptionTags("Assets"), fuego.OptionMiddleware(cacheMiddleware))

	// Auth
	fuego.Get(g, "/api/v1/auth/config", hdlr.GetAuthConfig, fuego.OptionTags("Auth"))
	fuego.GetStd(g, "/api/v1/auth/steam", hdlr.SteamLogin, fuego.OptionTags("Auth"))
	fuego.GetStd(g, "/api/v1/auth/steam/callback", hdlr.SteamCallback, fuego.OptionTags("Auth"))
	fuego.PostStd(g, "/api/v1/auth/password", hdlr.PasswordLogin, fuego.OptionTags("Auth"))
	fuego.Get(g, "/api/v1/auth/me", hdlr.GetMe, fuego.OptionTags("Auth"))
	fuego.Post(g, "/api/v1/auth/logout", hdlr.Logout, fuego.OptionTags("Auth"), fuego.OptionSecurity(bearerAuth))

	// Admin (require JWT)
	admin := fuego.Group(g, "")
	fuego.Use(admin, hdlr.requireAdmin)
	fuego.Use(admin, hdlr.auditAdminWrites)
	fuego.Patch(admin, "/api/v1/operations/{id}", hdlr.EditOperation, fuego.OptionTags("Admin"), fuego.OptionSecurity(bearerAuth))
	fuego.Delete(admin, "/api/v1/operations/{id}", hdlr.DeleteOperation, fuego.OptionTags("Admin"), fuego.OptionSecurity(bearerAuth))
	fuego.Post(admin, "/api/v1/operations/{id}/retry", hdlr.RetryConversion, fuego.OptionTags("Admin"), fuego.OptionSecurity(bearerAuth))
	fuego.PostStd(admin, "/api/v1/operations/{id}/structures", hdlr.ImportOperationStructures, fuego.OptionTags("Admin"), fuego.OptionSecurity(bearerAuth))
	fuego.Put(admin, "/api/v1/operations/{id}/marker-blacklist/{playerId}", hdlr.AddMarkerBlacklist, fuego.OptionTags("Admin"), fuego.OptionSecurity(bearerAuth))
	fuego.Delete(admin, "/api/v1/operations/{id}/marker-blacklist/{playerId}", hdlr.RemoveMarkerBlacklist, fuego.OptionTags("Admin"), fuego.OptionSecurity(bearerAuth))
	fuego.Get(admin, "/api/v1/auth/admin-config", hdlr.GetAdminAuthConfig, fuego.OptionTags("Admin"), fuego.OptionSecurity(bearerAuth))
	fuego.Get(admin, "/api/v1/auth/allowlist", hdlr.GetAllowlist, fuego.OptionTags("Admin"), fuego.OptionSecurity(bearerAuth))
	fuego.Put(admin, "/api/v1/auth/allowlist/{steamId}", hdlr.AddToAllowlist, fuego.OptionTags("Admin"), fuego.OptionSecurity(bearerAuth))
	fuego.Delete(admin, "/api/v1/auth/allowlist/{steamId}", hdlr.RemoveFromAllowlist, fuego.OptionTags("Admin"), fuego.OptionSecurity(bearerAuth))
	fuego.Get(admin, "/api/v1/admin/api-keys", hdlr.ListAPIKeys, fuego.OptionTags("Admin"), fuego.OptionSecurity(bearerAuth))
	fuego.Post(admin, "/api/v1/admin/api-keys", hdlr.CreateAPIKey, fuego.OptionTags("Admin"), fuego.OptionSecurity(bearerAuth))
	fuego.Delete(admin, "/api/v1/admin/api-keys/{id}", hdlr.RevokeAPIKey, fuego.OptionTags("Admin"), fuego.OptionSecurity(bearerAuth))
	fuego.Get(admin, "/api/v1/admin/audit", hdlr.ListAuditLog, fuego.OptionTags("Admin"), fuego.OptionSecurity(bearerAuth))

	// MapTool (require admin JWT; SSE endpoint handles its own auth via query param)
	if hdlr.maptoolMgr != nil {
		mt := fuego.Group(admin, "/api/v1/maptool")
		fuego.Get(mt, "/health", hdlr.getMapToolHealth, fuego.OptionTags("MapTool"), fuego.OptionSecurity(bearerAuth))
		fuego.Get(mt, "/tools", hdlr.getMapToolTools, fuego.OptionTags("MapTool"), fuego.OptionSecurity(bearerAuth))
		fuego.Get(mt, "/maps", hdlr.getMapToolMaps, fuego.OptionTags("MapTool"), fuego.OptionSecurity(bearerAuth))
		fuego.Delete(mt, "/maps/{name}", hdlr.deleteMapToolMap, fuego.OptionTags("MapTool"), fuego.OptionSecurity(bearerAuth))
		fuego.Post(mt, "/maps/import", hdlr.importMapToolZip, fuego.OptionTags("MapTool"), fuego.OptionSecurity(bearerAuth))
		fuego.Post(mt, "/maps/restyle", hdlr.restyleMapToolAll, fuego.OptionTags("MapTool"), fuego.OptionSecurity(bearerAuth))
		fuego.Get(mt, "/jobs", hdlr.getMapToolJobs, fuego.OptionTags("MapTool"), fuego.OptionSecurity(bearerAuth))
		fuego.Post(mt, "/jobs/{id}/cancel", hdlr.cancelMapToolJob, fuego.OptionTags("MapTool"), fuego.OptionSecurity(bearerAuth))
		// SSE endpoint — registered on the prefix group (not admin) so it can do its own auth via query token
		fuego.GetStd(g, "/api/v1/maptool/events", hdlr.mapToolEventStream, fuego.OptionTags("MapTool"), fuego.OptionSecurity(bearerAuth))
	}

	// Agent API: viewer and admin tools for scripts and assistants. Each
	// handler checks the role with requestRole, as the groups above do.
	if hdlr.setting.API.Enabled {
		hdlr.registerAgentAPI(g)
	}

	if hdlr.staticFS != nil {
		// Serve the SPA frontend with fallback to index.html for client-side
		// routing. Cache headers are set per path inside the handler, because
		// the hashed bundles and the HTML shell need opposite policies.
		fuego.Handle(g, "/{path...}", spaFileServer(hdlr.databaseFiles.guard(hdlr.staticFS), prefixURL))
	}
	return hdlr
}

// The recording list's paging headers.
const (
	totalCountHeader = "X-Total-Count"
	nextCursorHeader = "X-Next-Cursor"
)

// newCORSMiddleware returns a CORS middleware. When allowedOrigins is empty,
// all origins are permitted via the wildcard (*). When specific origins are
// listed, Vary: Origin is always set (so caches key on it) and the
// Allow-Origin header is only set for matching origins. A script on another
// origin reads only the safelisted response headers unless more are exposed,
// so the paging headers are: without them it would take the recording list's
// first page for the whole list.
func newCORSMiddleware(allowedOrigins []string) func(http.Handler) http.Handler {
	originSet := make(map[string]struct{}, len(allowedOrigins))
	for _, o := range allowedOrigins {
		originSet[o] = struct{}{}
	}
	wildcard := len(allowedOrigins) == 0

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if wildcard {
				w.Header().Set("Access-Control-Allow-Origin", "*")
			} else {
				w.Header().Add("Vary", "Origin")
				if origin := r.Header.Get("Origin"); origin != "" {
					if _, ok := originSet[origin]; ok {
						w.Header().Set("Access-Control-Allow-Origin", origin)
					}
				}
			}
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
			w.Header().Set("Access-Control-Expose-Headers", totalCountHeader+", "+nextCursorHeader)
			w.Header().Set("Access-Control-Max-Age", "86400")
			if r.Method == http.MethodOptions && r.Header.Get("Origin") != "" {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

type cacheControlResponseWriter struct {
	http.ResponseWriter
	header      string
	wroteHeader bool
}

func (w *cacheControlResponseWriter) WriteHeader(code int) {
	if !w.wroteHeader {
		w.wroteHeader = true
		if code >= http.StatusBadRequest {
			if !strings.Contains(w.Header().Get("Cache-Control"), "no-store") {
				w.Header().Set("Cache-Control", "no-store")
			}
		} else if w.Header().Get("Cache-Control") == "" {
			w.Header().Set("Cache-Control", w.header)
		}
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *cacheControlResponseWriter) Write(b []byte) (int, error) {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(b)
}

func (w *cacheControlResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (*Handler) cacheControl(duration time.Duration) func(http.Handler) http.Handler {
	var header string
	if duration < time.Second {
		header = "no-cache"
	} else {
		header = fmt.Sprintf("max-age=%.0f", duration.Seconds())
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			cw := &cacheControlResponseWriter{ResponseWriter: w, header: header}
			next.ServeHTTP(cw, r)
			if !cw.wroteHeader && cw.Header().Get("Cache-Control") == "" {
				cw.Header().Set("Cache-Control", header)
			}
		})
	}
}

// Recording URLs survive replacements. Public caches must revalidate every
// request, including lazy chunks and snapshots. Keep private recordings
// out of shared caches since X-API-Key alone allows shared caching.
func (h *Handler) recordingCacheControl() func(http.Handler) http.Handler {
	if h.setting.Auth.Mode == "public" {
		return h.cacheControl(0)
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "private, no-store")
			next.ServeHTTP(w, r)
		})
	}
}

// GetOperations lists the recordings matching the query, one page of them when
// limit is set. X-Total-Count carries the number of matches across all pages,
// and X-Next-Cursor, on a full page, the after that continues behind it.
func (h *Handler) GetOperations(c fuego.Context[any, Filter]) ([]Operation, error) {
	ctx := c.Context()
	filter, err := h.operationFilter(c)
	if err != nil {
		return nil, fuego.BadRequestError{Err: err, Detail: err.Error()}
	}

	total := -1
	if filter.Limit > 0 {
		if total, err = h.repoOperation.Count(ctx, filter); err != nil {
			return nil, err
		}
	}
	ops, err := h.repoOperation.Select(ctx, filter)
	if errors.Is(err, ErrInvalidCursor) {
		return nil, fuego.BadRequestError{Err: err, Detail: "after is not a cursor this server returned"}
	}
	if err != nil {
		return nil, err
	}
	if total < 0 {
		total = len(ops)
	}
	c.SetHeader(totalCountHeader, strconv.Itoa(total))
	if next := filter.NextCursor(ops); next != "" {
		c.SetHeader(nextCursorHeader, next)
	}

	return ops, nil
}

func (h *Handler) GetOperation(c ContextNoBody) (*Operation, error) {
	ctx := c.Context()
	id := c.PathParam("id")

	// Try by ID first, then by filename
	op, err := h.repoOperation.GetByID(ctx, id)
	if err != nil {
		op, err = h.repoOperation.GetByFilename(ctx, id)
		if err != nil {
			return nil, fuego.NotFoundError{Err: err, Detail: "recording not found"}
		}
	}

	return op, nil
}

func (h *Handler) GetWorlds(c ContextNoBody) ([]WorldInfo, error) {
	worlds, err := ScanWorlds(h.setting.Maps)
	if err != nil {
		return nil, err
	}
	return worlds, nil
}

func (h *Handler) GetCustomize(c ContextNoBody) (Customize, error) {
	return h.setting.Customize, nil
}

func (h *Handler) GetVersion(c ContextNoBody) (VersionResponse, error) {
	return VersionResponse{
		BuildVersion: BuildVersion,
		BuildCommit:  BuildCommit,
		BuildDate:    BuildDate,
	}, nil
}

func (*Handler) GetHealthcheck(c ContextNoBody) (HealthResponse, error) {
	return HealthResponse{Status: "ok"}, nil
}

// isValidOperationDate reports whether s is an acceptable operation date:
// either a plain calendar date (YYYY-MM-DD) or a full RFC3339 timestamp.
func isValidOperationDate(s string) bool {
	if _, err := time.Parse("2006-01-02", s); err == nil {
		return true
	}
	_, err := time.Parse(time.RFC3339, s)
	return err == nil
}

func (h *Handler) StoreOperation(w http.ResponseWriter, r *http.Request) {
	var (
		ctx             = r.Context()
		secret          = r.FormValue("secret")
		err             error
		started         = h.clock()
		adminAuthorized bool
		actor           principal
	)
	rec := &statusRecorder{ResponseWriter: w}
	w = rec
	defer func() {
		if !adminAuthorized {
			return
		}
		code := rec.status
		args := map[string]any{}
		for _, field := range []string{"filename", "worldName", "missionName", "tag", "date"} {
			if v := r.FormValue(field); v != "" {
				args[field] = v
			}
		}
		h.recordAudit(r, actor, "POST /api/v1/operations/add", args, code, "", started)
	}()

	if secret != h.setting.Secret {
		// Fall back to JWT Bearer token auth (admin UI uploads)
		token := bearerToken(r)
		claims := h.jwt.Claims(token)
		if claims == nil || claims.Role != "admin" {
			var reason string
			if token != "" {
				reason = "invalid or insufficient token"
			} else if secret == "" {
				reason = "missing secret"
			} else {
				reason = "invalid secret"
			}
			slog.Warn("upload rejected", "reason", reason, "remote_addr", r.RemoteAddr)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			json.NewEncoder(w).Encode(map[string]string{
				"error":  "Forbidden",
				"detail": "Authentication failed: " + reason + ". Verify the secret matches your server configuration.",
			})
			return
		}
		adminAuthorized = true
		actor = principal{role: roleAdmin, subject: "login:" + claims.Subject}
	}

	filename := filepath.Base(r.FormValue("filename"))
	filename = strings.TrimSuffix(filename, ".gz")
	filename = strings.TrimSuffix(filename, ".json")
	// Defensively URL-decode: some addon versions sent percent-encoded mission
	// names (e.g. "Foo%20Bar_..."), which leaked into filenames and on-disk
	// directories. Mirror the cleanup performed by migration v11.
	filename = decodeFilename(filename)

	if isInvalidStorageName(filename) || inUploadStaging(h.setting.Data, filename) {
		http.Error(w, "Invalid filename", http.StatusBadRequest)
		return
	}

	// Honor a client-supplied date (admin UI upload). The Arma addon does not
	// send one, so fall back to the current date to preserve its behavior.
	// Accept either a plain date (YYYY-MM-DD) or an RFC3339 timestamp (the
	// admin UI sends the latter) and reject anything else to keep the column clean.
	date := r.FormValue("date")
	if date == "" {
		date = time.Now().Format("2006-01-02")
	} else if !isValidOperationDate(date) {
		http.Error(w, "Invalid date format", http.StatusBadRequest)
		return
	}

	op := Operation{
		WorldName:     r.FormValue("worldName"),
		MissionName:   storage.ResolveMissionName(r.FormValue("missionName"), r.FormValue("briefingName"), r.FormValue("onLoadName")),
		Filename:      filename,
		Date:          date,
		ServerVersion: BuildVersion,
		ServerCommit:  BuildCommit,
		// Support old extension version tag or type
		Tag: r.FormValue("tag") + r.FormValue("type"),
	}
	op.MissionDuration, err = strconv.ParseFloat(r.FormValue("missionDuration"), 64)
	if err != nil || math.IsNaN(op.MissionDuration) || math.IsInf(op.MissionDuration, 0) || op.MissionDuration < 0 {
		http.Error(w, "Invalid missionDuration", http.StatusBadRequest)
		return
	}

	if fs := r.FormValue("focusStart"); fs != "" {
		v, err := strconv.ParseInt(fs, 10, 64)
		if err != nil {
			http.Error(w, "Bad Request", http.StatusBadRequest)
			return
		}
		op.FocusStart = &v
	}
	if fe := r.FormValue("focusEnd"); fe != "" {
		v, err := strconv.ParseInt(fe, 10, 64)
		if err != nil {
			http.Error(w, "Bad Request", http.StatusBadRequest)
			return
		}
		op.FocusEnd = &v
	}

	// Validate focus range: both must be present or both absent, and start < end
	if (op.FocusStart == nil) != (op.FocusEnd == nil) {
		http.Error(w, "Bad Request", http.StatusBadRequest)
		return
	}
	if op.FocusStart != nil && op.FocusEnd != nil && *op.FocusStart >= *op.FocusEnd {
		http.Error(w, "Bad Request", http.StatusBadRequest)
		return
	}

	// Write to a temp file first so a malformed or interrupted upload can never
	// truncate the recording it would replace.
	form, _, err := r.FormFile("file")
	if err != nil {
		http.Error(w, "Bad Request", http.StatusBadRequest)
		return
	}
	defer form.Close()

	// Peek at the first two bytes to detect gzip magic number (0x1f 0x8b)
	br := bufio.NewReader(form)
	header, err := br.Peek(2)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	isGzipped := header[0] == 0x1f && header[1] == 0x8b

	// The upload is staged in a directory of its own that the data route never
	// serves: until it is masked below it may hold a #login password. Only the
	// masked file is published.
	stageDir, err := makeUploadStage(h.setting.Data)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	staging := true
	defer func() {
		if staging {
			_ = os.RemoveAll(stageDir)
		}
	}()
	tmpPath := filepath.Join(stageDir, uploadStagedGzip)
	tmpFile, err := createUploadFile(tmpPath)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	// Close before renaming: flushes the data, and Windows can't rename an open file.
	writeErr := func() error {
		defer tmpFile.Close()
		if isGzipped {
			_, err := io.Copy(tmpFile, br)
			return err
		}
		gw := gzip.NewWriter(tmpFile)
		if _, err := io.Copy(gw, br); err != nil {
			return err
		}
		return gw.Close()
	}()
	if writeErr != nil {
		http.Error(w, writeErr.Error(), http.StatusInternalServerError)
		return
	}

	// The old row's chat check mark can still be visible until SQLite commits.
	// Mask #login passwords before the upload can be opened at its final path.
	if _, err := redactUpload(tmpPath); err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, ingestion.ErrUnreadableRecording) {
			status = http.StatusBadRequest
		}
		http.Error(w, err.Error(), status)
		return
	}

	// With conversion disabled the JSON is ready as soon as the row is visible.
	if h.conversionTrigger == nil {
		op.ConversionStatus = ConversionStatusCompleted
	}
	staging = false // publication owns the stage and may retain it for recovery
	if err = h.publishUpload(ctx, stageDir, &op); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	if h.conversionTrigger != nil {
		h.conversionTrigger.TriggerConversion(op.ID, op.Filename)
	} else if h.statsComputer != nil {
		// Conversion normally computes these while it has the manifest open.
		// With it disabled nothing else would, and the recording would play back
		// fine while the dashboard showed no force composition, no kills and a
		// dash for the player count. Async so a large recording does not hold the
		// upload response open; the row is already usable without it.
		go func(op Operation) {
			// A recording replaced meanwhile is indexed by its replacement.
			if err := h.statsComputer.ComputeStatsFor(context.Background(), op); err != nil && !errors.Is(err, ErrRecordingUnavailable) {
				slog.Warn("failed to compute stats after upload", "operation_id", op.ID, "error", err)
			}
		}(op)
	}

	w.WriteHeader(http.StatusOK)
}

func (h *Handler) GetData(w http.ResponseWriter, r *http.Request) {
	relativePath, err := paramPathFromRequest(r, "path")
	if err != nil {
		dataNotFound(w, r)
		return
	}
	// An upload waits in the staging area until it is checked, a file being
	// written is not served under its temporary name, and a file is served
	// only by the name it is stored under: no other name gets past the checks
	// that go by name.
	if inUploadStaging(h.setting.Data, relativePath) || isTemporaryFile(path.Base(relativePath)) ||
		!namedAsStored(h.setting.Data, relativePath) {
		dataNotFound(w, r)
		return
	}
	absolutePath := filepath.Join(h.setting.Data, relativePath)
	// A precompressed sidecar asked for by name is served only while it
	// decodes to its artifact, so the artifact is what is opened and checked.
	// It must not bypass the protection of its source either.
	artifact, coding := sidecarOf(absolutePath)
	chat, holdsChat := chatFileAt(relativePath)
	if holdsChat && !chat.checked || h.databaseFiles.blocks(absolutePath) || coding != "" && h.databaseFiles.blocks(artifact) {
		dataNotFound(w, r)
		return
	}

	// A recording stored before chat was masked may still hold a #login
	// password; mask it before any of its chat leaves the server. A file that
	// can hold chat is served once the check of its part has read it and found
	// it clean: neither a file of no recording nor one no check reads is
	// served, and a part that cannot be checked keeps only itself from being
	// served.
	recording, _, _ := strings.Cut(strings.TrimPrefix(relativePath, "/"), "/")
	var part *ingestion.ChatPart
	if holdsChat {
		recording, part = chat.recording, &chat.part
	}
	f, info, err := h.openPublished(r, recording, artifact, part)
	if errors.Is(err, fs.ErrNotExist) && coding != "" && !holdsChat {
		// Some archives keep only the compressed copy of a chunk.
		artifact, coding = absolutePath, ""
		f, info, err = h.openPublished(r, recording, artifact, part)
	}
	if errors.Is(err, errNoDataFile) && chat.part == ingestion.ChatJSONGzip && holdsChat && h.serveV2AsV1Download(w, r, relativePath) {
		return
	}
	if errors.Is(err, errNoDataFile) || errors.Is(err, ErrNotFound) {
		dataNotFound(w, r)
		return
	}
	if err != nil {
		dataUnavailable(w, recording, err)
		return
	}
	defer f.Close()

	switch {
	case h.databaseFiles.sameFile(info), holdsChat && info.IsDir():
		dataNotFound(w, r)
	case info.IsDir():
		h.databaseFiles.serve(w, withoutDates(r), absolutePath)
	case strings.HasSuffix(relativePath, ".json.gz"):
		// Check if the content is actually gzipped before setting
		// Content-Encoding. Legacy uploads may have stored raw JSON with a
		// .json.gz extension.
		var magic [2]byte
		if _, err := f.ReadAt(magic[:], 0); err != nil {
			dataNotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if magic[0] == 0x1f && magic[1] == 0x8b {
			w.Header().Set("Content-Encoding", "gzip")
		}
		serveDataContent(w, r, path.Base(relativePath), f, info)
	default:
		h.serveArtifact(w, r, f, info, artifact, coding)
	}
}

func (h *Handler) GetMarker(w http.ResponseWriter, r *http.Request) {
	var (
		ctx   = r.Context()
		color = r.PathValue("color")
	)

	name, err := url.PathUnescape(r.PathValue("name"))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	// Deprecated: support old version
	pos := strings.IndexByte(color, '.')
	if pos != -1 {
		color = color[:pos]
	}

	img, ct, err := h.repoMarker.get(ctx, filepath.Base(name), color, h.databaseFiles)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			http.NotFound(w, r)
		} else {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
		return
	}

	w.Header().Set("Content-Type", ct)
	io.Copy(w, img)
}

func (h *Handler) GetSprite(w http.ResponseWriter, r *http.Request) {
	h.spriteOnce.Do(func() {
		h.spriteFiles, h.spriteInitErr = maptool.GenerateSpriteBytes()
	})
	if h.spriteInitErr != nil {
		http.Error(w, fmt.Sprintf("generate sprites: %v", h.spriteInitErr), http.StatusInternalServerError)
		return
	}

	name := r.PathValue("name")
	data, ok := h.spriteFiles[name]
	if !ok {
		http.NotFound(w, r)
		return
	}

	ct := "application/json"
	if strings.HasSuffix(name, ".png") {
		ct = "image/png"
	}
	w.Header().Set("Content-Type", ct)
	w.Write(data)
}

func (h *Handler) GetFont(w http.ResponseWriter, r *http.Request) {
	fontstack := filepath.Base(r.PathValue("fontstack"))
	rangeParam := filepath.Base(r.PathValue("range"))

	absolutePath := filepath.Join(h.setting.Fonts, fontstack, rangeParam)

	h.databaseFiles.serve(w, r, absolutePath)
}

func isMutableMapIndexPath(relativePath string) bool {
	clean := strings.TrimPrefix(path.Clean("/"+strings.ReplaceAll(relativePath, "\\", "/")), "/")
	return strings.HasSuffix(clean, "/map.json") ||
		strings.HasSuffix(clean, "/buildings/index.json") ||
		strings.HasSuffix(clean, "/vegetation/index.json")
}

func (h *Handler) GetMapTile(w http.ResponseWriter, r *http.Request) {
	relativePath, err := paramPathFromRequest(r, "path")
	if err != nil {
		http.NotFound(w, r)
		return
	}

	if isMutableMapIndexPath(relativePath) {
		w.Header().Set("Cache-Control", "no-cache")
	}

	absolutePath := filepath.Join(h.setting.Maps, relativePath)

	h.databaseFiles.serve(w, r, absolutePath)
}

// hashedAssetPrefix is the directory the frontend build emits content-hashed
// bundles into. A file there is named after a hash of its own contents, so any
// change produces a new URL and the old one can never go stale.
const hashedAssetPrefix = "assets/"

// immutableCacheControl is the policy for content-hashed bundles: cache for a
// year and never revalidate. Without it the browser refetches the whole bundle
// on every page load, which is the single largest repeat-visit cost the player
// has.
const immutableCacheControl = "public, max-age=31536000, immutable"

// staticCacheControl picks the caching policy for one embedded file. Only the
// content-hashed bundles are safe to freeze; the HTML shell and anything else
// keeps its name across deploys and so must be revalidated.
func staticCacheControl(p string) string {
	if strings.HasPrefix(p, hashedAssetPrefix) {
		return immutableCacheControl
	}
	return "no-cache"
}

// buildETags hashes every embedded file once at startup.
//
// The frontend is served from an embed.FS, whose entries all report a zero
// modification time — so Last-Modified carries no information and a revalidation
// can never answer 304. A content ETag is what makes "no-cache" mean "check
// first" instead of "download it all again".
func buildETags(fsys fs.FS) map[string]string {
	etags := make(map[string]string)
	_ = fs.WalkDir(fsys, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		data, err := fs.ReadFile(fsys, p)
		if err != nil {
			return nil
		}
		etags[p] = etagFor(data)
		return nil
	})
	return etags
}

// etagFor returns a strong, quoted ETag for a body.
func etagFor(data []byte) string {
	sum := sha256.Sum256(data)
	return quoteETag(sum[:])
}

// quoteETag returns the strong, quoted ETag of a body's SHA-256 sum.
func quoteETag(sum []byte) string {
	return `"` + hex.EncodeToString(sum[:16]) + `"`
}

// spaFileServer returns an http.Handler that serves static files from fsys,
// falling back to index.html for paths that don't match a file (SPA routing).
// The prefix is injected into index.html as window.__BASE_PATH__ so the
// frontend SPA can discover its base URL at runtime.
func spaFileServer(fsys fs.FS, prefix string) http.Handler {
	handler := http.StripPrefix(prefix, http.FileServer(http.FS(fsys)))
	etags := buildETags(fsys)

	// Pre-read index.html and inject the base path script tag once at startup.
	var indexContent []byte
	var indexModTime time.Time
	var indexETag string
	if f, err := fsys.Open("index.html"); err == nil {
		defer f.Close()
		if stat, err := f.Stat(); err == nil {
			indexModTime = stat.ModTime()
		}
		if raw, err := io.ReadAll(f); err == nil {
			base := prefix + "/"
			inject := fmt.Sprintf(`<base href=%q /><script>window.__BASE_PATH__=%q;</script>`, base, prefix)
			// Inject right after <head> so <base> is parsed before any relative URLs
			indexContent = bytes.Replace(raw, []byte("<head>"), []byte("<head>"+inject), 1)
			// Hash the injected body, not the file: that is what is served.
			indexETag = etagFor(indexContent)
		}
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Strip the prefix so the FS lookup starts at the root
		p := strings.TrimPrefix(r.URL.Path, prefix)
		p = strings.TrimPrefix(p, "/")

		// Serve existing files directly
		if p != "" {
			if _, err := fs.Stat(fsys, p); err == nil {
				w.Header().Set("Cache-Control", staticCacheControl(p))
				// http.ServeContent reads this back to answer If-None-Match,
				// so setting it here is what turns a revalidation into a 304.
				if tag, ok := etags[p]; ok {
					w.Header().Set("Etag", tag)
				}
				handler.ServeHTTP(w, r)
				return
			}
		}

		// Fallback: serve index.html (with injected base path) for SPA routing.
		if indexContent == nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-cache")
		if indexETag != "" {
			w.Header().Set("Etag", indexETag)
		}
		http.ServeContent(w, r, "index.html", indexModTime, bytes.NewReader(indexContent))
	})
}

type uploadTempFile interface {
	io.WriteCloser
	Name() string
}

var (
	createUploadFile = func(p string) (uploadTempFile, error) { return os.Create(p) }
	redactUpload     = ingestion.RedactJSONFile
	renameUploadFile = os.Rename
)

func (h *Handler) GetAmmo(w http.ResponseWriter, r *http.Request) {
	var (
		ctx  = r.Context()
		name = r.PathValue("name")
	)

	name, err := url.PathUnescape(name)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	// remote extension
	pos := strings.IndexByte(name, '.')
	if pos != -1 {
		name = name[:pos]
	}

	// support format
	// gear_smokegrenade_white_ca.paa.png
	name = strings.Replace(name, ".paa", "", 1)

	upath, err := h.repoAmmo.GetPath(ctx, filepath.Base(name))
	if err != nil {
		http.NotFound(w, r)
		return
	}

	h.databaseFiles.serve(w, r, upath)
}

func paramPathFromRequest(r *http.Request, param string) (string, error) {
	urlPath, err := url.PathUnescape(r.PathValue(param))
	if err != nil {
		return "", fmt.Errorf("path unescape: %w", err)
	}
	// Windows also splits a path at a backslash, which no stored name has.
	if strings.ContainsRune(urlPath, '\\') {
		return "", ErrInvalidPath
	}

	// Use path.Clean (not filepath.Clean) for URL paths - URLs always use forward slashes
	cleanPath := path.Clean("/" + urlPath)
	if cleanPath != "/"+urlPath {
		return "", ErrInvalidPath
	}

	return cleanPath, nil
}
