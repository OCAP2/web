package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/OCAP2/web/internal/storage"
	"github.com/getkin/kin-openapi/openapi3"
	"github.com/go-fuego/fuego"
)

// The agent API serves the archive to scripts and language-model assistants
// as a catalog of named tools. Every tool answers in one envelope: ok, a
// one-line summary, the data, and the calls worth making next. See
// docs/agent-api.md for the contract.
const (
	agentAPIVersion = "1"
	agentBasePath   = "/api/v1/agent"
	// maxAgentBody caps a tool call's JSON arguments.
	maxAgentBody = 1 << 20
)

// Parameter types of a tool argument, as JSON Schema names them.
const (
	paramString  = "string"
	paramInteger = "integer"
	paramBoolean = "boolean"
	paramArray   = "array"
)

// agentParam describes one argument of a tool.
type agentParam struct {
	Name        string
	Type        string
	Description string
	Required    bool
	Enum        []string
	Default     any
	Minimum     *int
	Maximum     *int
	// NonBlankItems preserves a supplied restriction by rejecting blank list items.
	NonBlankItems bool
}

// agentTool is one operation of the agent API.
type agentTool struct {
	Name        string
	Title       string
	Description string
	// Access is the role the tool requires: roleViewer or roleAdmin.
	Access string
	// Mutates marks a tool that changes state. It is only called with POST,
	// so a link followed by a crawler or a prefetch cannot trigger it.
	Mutates bool
	// Destructive marks a tool that can remove data; Idempotent one that
	// has no further effect when repeated with the same arguments. Both are
	// hints for clients, such as MCP's tool annotations.
	Destructive bool
	Idempotent  bool
	// Expensive marks a tool that reads a whole recording, which the
	// smaller api.rateLimit.expensivePerMinute budget also bounds.
	Expensive bool
	Params    []agentParam
	Example   map[string]any
	Run       func(ctx context.Context, call *agentCall) (*agentResult, error)
}

// agentResult is what a tool returns on success.
type agentResult struct {
	Summary string
	Data    any
	Next    []agentNext
}

// agentNext suggests a follow-up call.
type agentNext struct {
	Tool      string         `json:"tool"`
	Arguments map[string]any `json:"arguments,omitempty"`
	Reason    string         `json:"reason"`
}

// agentError is a failure the caller can act on. Status is the HTTP status.
type agentError struct {
	Status  int    `json:"-"`
	Code    string `json:"code"`
	Message string `json:"message"`
	Hint    string `json:"hint,omitempty"`
	// RetryAfterSeconds is how long a rate-limited caller should wait. It
	// is also sent as the Retry-After header.
	RetryAfterSeconds int `json:"retryAfterSeconds,omitempty"`
}

func (e *agentError) Error() string { return e.Message }

func agentErrorf(status int, code, hint, format string, args ...any) *agentError {
	return &agentError{Status: status, Code: code, Message: fmt.Sprintf(format, args...), Hint: hint}
}

// agentResponse is the envelope of every agent API answer.
type agentResponse struct {
	Tool    string      `json:"tool,omitempty"`
	OK      bool        `json:"ok"`
	Summary string      `json:"summary,omitempty"`
	Data    any         `json:"data,omitempty"`
	Next    []agentNext `json:"next,omitempty"`
	Error   *agentError `json:"error,omitempty"`
}

// agentCall carries one tool invocation: its validated arguments and the
// request they came with.
type agentCall struct {
	h    *Handler
	r    *http.Request
	p    principal
	role string
	args map[string]any
}

func (c *agentCall) has(name string) bool {
	_, ok := c.args[name]
	return ok
}

// str returns a string argument, "" when absent.
func (c *agentCall) str(name string) string {
	v, _ := c.args[name].(string)
	return v
}

// integer returns an integer argument, 0 when absent.
func (c *agentCall) integer(name string) int {
	v, _ := c.args[name].(int)
	return v
}

// boolean returns a boolean argument, false when absent.
func (c *agentCall) boolean(name string) bool {
	v, _ := c.args[name].(bool)
	return v
}

// strs returns an array argument, nil when absent.
func (c *agentCall) strs(name string) []string {
	v, _ := c.args[name].([]string)
	return v
}

// agentToolInfo is a tool as the catalog lists it.
type agentToolInfo struct {
	Name        string         `json:"name"`
	Title       string         `json:"title"`
	Description string         `json:"description"`
	Access      string         `json:"access"`
	Mutates     bool           `json:"mutates"`
	Methods     []string       `json:"methods"`
	URL         string         `json:"url"`
	InputSchema map[string]any `json:"inputSchema"`
	Example     map[string]any `json:"example,omitempty"`
}

// agentIndex is the agent API's entry document.
type agentIndex struct {
	Name           string          `json:"name"`
	Version        string          `json:"version"`
	Description    string          `json:"description"`
	Server         VersionResponse `json:"server"`
	Authentication agentAuthInfo   `json:"authentication"`
	Endpoints      agentEndpoints  `json:"endpoints"`
	Conventions    []string        `json:"conventions"`
	Tools          []agentToolInfo `json:"tools"`
}

type agentAuthInfo struct {
	Mode     string `json:"mode"`
	YourRole string `json:"yourRole"`
	HowTo    string `json:"howTo"`
}

type agentEndpoints struct {
	Index   string `json:"index"`
	Tools   string `json:"tools"`
	Call    string `json:"call"`
	Guide   string `json:"guide"`
	LLMsTxt string `json:"llmsTxt"`
	OpenAPI string `json:"openapi"`
	Events  string `json:"events"`
}

// agentConventions are the rules every tool follows, listed in the index and
// the guide so a client learns them once.
var agentConventions = []string{
	"Call a tool with GET and query parameters, or POST a JSON object of arguments to the same URL. Tools that change state accept POST only.",
	"POST " + agentBasePath + "/call with {\"tool\": name, \"arguments\": {...}} calls any tool from one URL.",
	"Every answer is {ok, tool, summary, data, next}. On failure ok is false and error holds code, message and hint.",
	"next lists follow-up calls with ready arguments; prefer them over guessing parameters.",
	"Array arguments accept a JSON array, a repeated query parameter or a comma-separated string.",
	"Durations are seconds; dates are as recorded (YYYY-MM-DD or RFC 3339). Links are absolute URLs of this server.",
	"Results are bounded: list tools take limit and return a cursor or offset for the next page.",
	"tools?format=mcp|anthropic|openai|openai-responses lists the tools you may call as a model client's tool definitions.",
	"Calls are rate limited per credential; a 429 answer carries Retry-After and error.retryAfterSeconds.",
}

// agentToolSet indexes the tools by name, in catalog order.
type agentToolSet struct {
	tools  []*agentTool
	byName map[string]*agentTool
}

func newAgentToolSet(tools []*agentTool) *agentToolSet {
	set := &agentToolSet{tools: tools, byName: make(map[string]*agentTool, len(tools))}
	for _, tool := range tools {
		set.byName[tool.Name] = tool
	}
	return set
}

func (s *agentToolSet) names() []string {
	names := make([]string, len(s.tools))
	for i, tool := range s.tools {
		names[i] = tool.Name
	}
	return names
}

// registerAgentAPI adds the agent API routes to g. They are registered on the
// prefix group, not the viewer or admin groups, so a denied call still gets
// the JSON envelope with a hint; each handler checks the role itself with
// requestRole, the same check those groups' middleware makes.
func (h *Handler) registerAgentAPI(g *fuego.Server) {
	ctx := h.backgroundCtx
	if ctx == nil {
		ctx = context.Background()
	}
	h.agentJobs = newAgentJobs(ctx, h.repoOperation)
	h.agentJobs.interruptStale()
	h.analyses = newAnalysisCache()
	h.manifests = newRecentCache[*storage.Manifest](manifestCacheSize)
	h.timelines = newRecentCache[*RecordingTimeline](manifestCacheSize)
	if limits := h.setting.API.RateLimit; limits.PerMinute > 0 || limits.ExpensivePerMinute > 0 {
		h.rateLimiter = newRateLimiter(limits, h.clock)
	}
	h.startEvents()
	tools := newAgentToolSet(h.agentTools())
	h.agentToolSet = tools
	bearerAuth := openapi3.SecurityRequirement{"bearerAuth": {}}

	fuego.GetStd(g, agentBasePath, h.serveAgentIndex, fuego.OptionTags("Agent"),
		fuego.OptionSummary("Agent API index"),
		fuego.OptionDescription("Entry point for assistants: conventions, authentication and the tool catalog with input schemas."))
	fuego.GetStd(g, agentBasePath+"/tools", h.serveAgentToolList, fuego.OptionTags("Agent"),
		fuego.OptionSummary("Agent tool catalog"))
	fuego.GetStd(g, agentBasePath+"/guide", h.serveAgentGuide, fuego.OptionTags("Agent"),
		fuego.OptionSummary("Agent API guide in Markdown"))
	fuego.GetStd(g, "/llms.txt", h.serveAgentGuide, fuego.OptionTags("Agent"),
		fuego.OptionSummary("Agent API guide for language models (llms.txt)"))
	fuego.GetStd(g, agentBasePath+"/events", h.serveRecordingEvents, fuego.OptionTags("Agent"),
		fuego.OptionSummary("Recording event stream"),
		fuego.OptionDescription("Server-sent events for added, saved, completed, failed and deleted recordings. Resume with Last-Event-ID or ?since=."))
	fuego.PostStd(g, agentBasePath+"/call", h.serveAgentCall, fuego.OptionTags("Agent"),
		fuego.OptionSummary("Call any agent tool"),
		fuego.OptionDescription(`Body: {"tool": "<name>", "arguments": {...}}.`))

	for _, tool := range tools.tools {
		handler := h.serveAgentTool(tool)
		options := []fuego.RouteOption{
			fuego.OptionTags("Agent"),
			fuego.OptionSummary(tool.Title),
			fuego.OptionDescription(tool.Description + "\n\nRequires the " + tool.Access + " role."),
		}
		if tool.Access == roleAdmin {
			options = append(options, fuego.OptionSecurity(bearerAuth))
		}
		path := agentBasePath + "/tools/" + tool.Name
		if !tool.Mutates {
			getOptions := slices.Clone(options)
			for _, p := range tool.Params {
				getOptions = append(getOptions, queryOption(p))
			}
			fuego.GetStd(g, path, handler, getOptions...)
		} else {
			// Answers GET with a 405 envelope that says to POST, rather
			// than leaving GET to the unknown-tool route.
			fuego.GetStd(g, path, handler, fuego.OptionHide())
		}
		fuego.PostStd(g, path, handler, options...)
	}
	fuego.GetStd(g, agentBasePath+"/tools/{name}", h.serveUnknownAgentTool, fuego.OptionHide())
	fuego.PostStd(g, agentBasePath+"/tools/{name}", h.serveUnknownAgentTool, fuego.OptionHide())
}

// queryOption documents a tool parameter as a query parameter in OpenAPI.
func queryOption(p agentParam) fuego.RouteOption {
	var options []fuego.ParamOption
	if p.Required {
		options = append(options, fuego.ParamRequired())
	}
	switch p.Type {
	case paramInteger:
		return fuego.OptionQueryInt(p.Name, p.Description, options...)
	case paramBoolean:
		return fuego.OptionQueryBool(p.Name, p.Description, options...)
	default:
		return fuego.OptionQuery(p.Name, p.Description, options...)
	}
}

func (h *Handler) serveAgentIndex(w http.ResponseWriter, r *http.Request) {
	base := h.absoluteURL(r, "")
	role := h.requestPrincipal(r).role
	writeAgentJSON(w, http.StatusOK, agentIndex{
		Name:    "OCAP2 Web agent API",
		Version: agentAPIVersion,
		Description: "Read the mission recording archive of this OCAP2 server, and with an admin key run its maintenance commands. " +
			"Start with server_overview, then search_recordings or search_players.",
		Server: VersionResponse{BuildVersion: BuildVersion, BuildCommit: BuildCommit, BuildDate: BuildDate},
		Authentication: agentAuthInfo{
			Mode:     h.setting.Auth.Mode,
			YourRole: roleName(role),
			HowTo:    h.authHowTo(),
		},
		Endpoints: agentEndpoints{
			Index:   base + agentBasePath,
			Tools:   base + agentBasePath + "/tools",
			Call:    base + agentBasePath + "/call",
			Guide:   base + agentBasePath + "/guide",
			LLMsTxt: base + "/llms.txt",
			// The spec is served at the server root, outside prefixURL.
			OpenAPI: requestScheme(r) + "://" + requestHost(r) + "/swagger/openapi.json",
			Events:  base + agentBasePath + "/events",
		},
		Conventions: agentConventions,
		Tools:       h.agentToolInfos(r),
	})
}

func (h *Handler) agentToolInfos(r *http.Request) []agentToolInfo {
	infos := make([]agentToolInfo, len(h.agentToolSet.tools))
	for i, tool := range h.agentToolSet.tools {
		methods := []string{http.MethodGet, http.MethodPost}
		if tool.Mutates {
			methods = []string{http.MethodPost}
		}
		infos[i] = agentToolInfo{
			Name:        tool.Name,
			Title:       tool.Title,
			Description: tool.Description,
			Access:      tool.Access,
			Mutates:     tool.Mutates,
			Methods:     methods,
			URL:         h.absoluteURL(r, agentBasePath+"/tools/"+tool.Name),
			InputSchema: inputSchema(tool.Params),
			Example:     tool.Example,
		}
	}
	return infos
}

// inputSchema is the JSON Schema of a tool's arguments object.
func inputSchema(params []agentParam) map[string]any {
	properties := map[string]any{}
	required := []string{}
	for _, p := range params {
		property := map[string]any{"type": p.Type, "description": p.Description}
		if p.Type == paramArray {
			item := map[string]any{"type": paramString}
			if len(p.Enum) > 0 {
				item["enum"] = p.Enum
			}
			property["items"] = item
		} else if len(p.Enum) > 0 {
			property["enum"] = p.Enum
		}
		if p.Default != nil {
			property["default"] = p.Default
		}
		if p.Minimum != nil {
			property["minimum"] = *p.Minimum
		}
		if p.Maximum != nil {
			property["maximum"] = *p.Maximum
		}
		properties[p.Name] = property
		if p.Required {
			required = append(required, p.Name)
		}
	}
	return map[string]any{
		"type":                 "object",
		"properties":           properties,
		"required":             required,
		"additionalProperties": false,
	}
}

func (h *Handler) serveAgentTool(tool *agentTool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			if tool.Mutates {
				writeAgentFailure(w, tool.Name, &agentError{
					Status: http.StatusMethodNotAllowed, Code: "method_not_allowed",
					Message: tool.Name + " changes state and only accepts POST",
					Hint:    "POST a JSON object of arguments to this URL",
				})
				return
			}
			h.runAgentTool(w, r, tool, queryArguments(r.URL.Query()))
			return
		}
		raw, err := decodeAgentBody(w, r)
		if err != nil {
			writeAgentFailure(w, tool.Name, err)
			return
		}
		h.runAgentTool(w, r, tool, raw)
	}
}

// serveAgentCall calls the tool a JSON body names.
func (h *Handler) serveAgentCall(w http.ResponseWriter, r *http.Request) {
	raw, readErr := readAgentBody(w, r)
	if readErr != nil {
		writeAgentFailure(w, "", readErr)
		return
	}
	var body struct {
		Tool      string         `json:"tool"`
		Arguments map[string]any `json:"arguments"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		writeAgentFailure(w, "", agentErrorf(http.StatusBadRequest, "invalid_json",
			`send {"tool": "<name>", "arguments": {...}}`, "request body is not valid JSON: %v", err))
		return
	}
	tool, ok := h.agentToolSet.byName[body.Tool]
	if !ok {
		writeAgentFailure(w, body.Tool, h.unknownToolError(body.Tool))
		return
	}
	if body.Arguments == nil {
		body.Arguments = map[string]any{}
	}
	h.runAgentTool(w, r, tool, body.Arguments)
}

func (h *Handler) serveUnknownAgentTool(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	writeAgentFailure(w, name, h.unknownToolError(name))
}

func (h *Handler) unknownToolError(name string) *agentError {
	return agentErrorf(http.StatusNotFound, "unknown_tool",
		"available tools: "+strings.Join(h.agentToolSet.names(), ", "),
		"there is no tool named %q", name)
}

// runAgentTool authorizes, validates and runs one call and writes its answer.
// Calls of admin tools and of tools that change state are audited, whether
// they succeed, fail or are refused. A refused call needs no credential, so it
// is recorded without its arguments and within a budget of its own.
func (h *Handler) runAgentTool(w http.ResponseWriter, r *http.Request, tool *agentTool, raw map[string]any) {
	started := h.clock()
	p := h.requestPrincipal(r)
	response, status, arguments := h.callAgentTool(r, p, tool, raw)
	if response.OK {
		writeAgentJSON(w, status, response)
	} else {
		writeAgentFailure(w, tool.Name, response.Error)
	}
	if tool.Access == roleAdmin || tool.Mutates {
		code := ""
		if response.Error != nil {
			code = response.Error.Code
		}
		if arguments == nil {
			if !h.rejectedAudits.AllowN(h.clock(), 1) {
				return
			}
			arguments = map[string]any{}
		}
		h.recordAudit(r, p, tool.Name, arguments, status, code, started)
	}
}

// callAgentTool runs one call for p and returns its answer and HTTP status.
// The arguments it returns are those the caller sent that the tool declares, as
// validated: nil when the call was refused before they were looked at, and
// empty when they were not valid.
func (h *Handler) callAgentTool(r *http.Request, p principal, tool *agentTool, raw map[string]any) (agentResponse, int, map[string]any) {
	var arguments map[string]any
	fail := func(err *agentError) (agentResponse, int, map[string]any) {
		return agentResponse{Tool: tool.Name, Error: err}, err.Status, arguments
	}
	if !roleAllows(p.role, tool.Access) || !p.allowsTool(tool.Name) {
		return fail(h.accessError(p, tool))
	}
	if h.rateLimiter != nil {
		if ok, wait := h.rateLimiter.allow(p.rateKey(r), tool.Expensive); !ok {
			seconds := retryAfterSeconds(wait)
			return fail(&agentError{Status: http.StatusTooManyRequests, Code: "rate_limited",
				Message:           fmt.Sprintf("%s is over its call budget", p.subject),
				Hint:              fmt.Sprintf("retry in %d seconds; api.rateLimit sets the budget", seconds),
				RetryAfterSeconds: seconds})
		}
	}
	arguments = map[string]any{}
	args, err := normalizeArguments(tool, raw)
	if err != nil {
		return fail(err)
	}
	for name := range raw {
		if value, ok := args[name]; ok {
			arguments[name] = value
		}
	}
	result, runErr := tool.Run(r.Context(), &agentCall{h: h, r: r, p: p, role: p.role, args: args})
	if runErr != nil {
		var aerr *agentError
		if !errors.As(runErr, &aerr) {
			slog.Error("agent tool failed", "tool", tool.Name, "error", runErr)
			aerr = &agentError{Status: http.StatusInternalServerError, Code: "internal_error",
				Message: "the server could not complete the call", Hint: "retry later; the server log has the cause"}
		}
		return fail(aerr)
	}
	return agentResponse{Tool: tool.Name, OK: true, Summary: result.Summary, Data: result.Data, Next: result.Next}, http.StatusOK, arguments
}

func (h *Handler) accessError(p principal, tool *agentTool) *agentError {
	if p.role == roleNone {
		return agentErrorf(http.StatusUnauthorized, "unauthorized", h.authHowTo(),
			"%s requires the %s role and this request has no valid credential", tool.Name, tool.Access)
	}
	if !roleAllows(p.role, tool.Access) {
		return agentErrorf(http.StatusForbidden, "forbidden",
			"send an admin API key as Authorization: Bearer <key> or "+apiKeyHeader,
			"%s requires the admin role; this request acts as %s", tool.Name, p.role)
	}
	return agentErrorf(http.StatusForbidden, "forbidden",
		"this key may call: "+strings.Join(p.tools, ", "),
		"the key %s is not allowed to call %s", strings.TrimPrefix(p.subject, "key:"), tool.Name)
}

func (h *Handler) authHowTo() string {
	viewer := "Viewer tools are open to everyone in the public auth mode."
	if h.setting.Auth.Mode != "public" {
		viewer = "Viewer tools need a viewer or admin API key, or a login token from /api/v1/auth."
	}
	return viewer + " Send an API key as Authorization: Bearer <key> or " + apiKeyHeader +
		": <key>. Admin tools need a key from api.adminKeys or an admin login."
}

func roleName(role string) string {
	if role == roleNone {
		return "none"
	}
	return role
}

// Read the entire bounded request before dispatching a mutation.
func readAgentBody(w http.ResponseWriter, r *http.Request) ([]byte, *agentError) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxAgentBody))
	if err != nil {
		return nil, agentErrorf(http.StatusRequestEntityTooLarge, "body_too_large", "",
			"arguments must be at most %d bytes", maxAgentBody)
	}
	return body, nil
}

func decodeAgentBody(w http.ResponseWriter, r *http.Request) (map[string]any, *agentError) {
	body, err := readAgentBody(w, r)
	if err != nil {
		return nil, err
	}
	args := map[string]any{}
	if strings.TrimSpace(string(body)) == "" {
		return args, nil
	}
	if err := json.Unmarshal(body, &args); err != nil {
		return nil, agentErrorf(http.StatusBadRequest, "invalid_json",
			"send a JSON object of arguments, for example {\"limit\": 10}", "arguments are not a JSON object: %v", err)
	}
	return args, nil
}

// queryArguments reads arguments from a query string. Repeated parameters
// stay a list; single ones a string.
func queryArguments(values url.Values) map[string]any {
	args := make(map[string]any, len(values))
	for name, list := range values {
		if len(list) == 1 {
			args[name] = list[0]
		} else {
			args[name] = slices.Clone(list)
		}
	}
	return args
}

// normalizeArguments checks raw arguments against a tool's parameters and
// converts them to string, int, bool or []string, applying defaults.
func normalizeArguments(tool *agentTool, raw map[string]any) (map[string]any, *agentError) {
	params := make(map[string]agentParam, len(tool.Params))
	names := make([]string, len(tool.Params))
	for i, p := range tool.Params {
		params[p.Name] = p
		names[i] = p.Name
	}
	accepted := "parameters of " + tool.Name + ": " + strings.Join(names, ", ")
	if len(names) == 0 {
		accepted = tool.Name + " takes no parameters"
	}
	for name := range raw {
		if _, ok := params[name]; !ok {
			return nil, agentErrorf(http.StatusBadRequest, "unknown_argument", accepted, "unknown argument %q", name)
		}
	}
	args := make(map[string]any, len(tool.Params))
	for _, p := range tool.Params {
		value, present := raw[p.Name]
		if !present || !p.NonBlankItems && (value == nil || value == "") {
			if p.Required {
				return nil, agentErrorf(http.StatusBadRequest, "missing_argument", p.Description,
					"argument %q is required", p.Name)
			}
			if p.Default != nil {
				args[p.Name] = p.Default
			}
			continue
		}
		converted, err := convertArgument(p, value)
		if err != nil {
			return nil, agentErrorf(http.StatusBadRequest, "invalid_argument", p.Description,
				"argument %q %v", p.Name, err)
		}
		args[p.Name] = converted
	}
	return args, nil
}

func convertArgument(p agentParam, value any) (any, error) {
	switch p.Type {
	case paramInteger:
		// Integers are 32-bit unless the parameter declares a wider maximum.
		limit := math.MaxInt32
		if p.Maximum != nil && *p.Maximum > limit {
			limit = *p.Maximum
		}
		n, err := toInt(value, limit)
		if err != nil {
			return nil, err
		}
		if p.Minimum != nil && n < *p.Minimum {
			return nil, fmt.Errorf("must be at least %d", *p.Minimum)
		}
		if p.Maximum != nil && n > *p.Maximum {
			return nil, fmt.Errorf("must be at most %d", *p.Maximum)
		}
		return n, nil
	case paramBoolean:
		return toBool(value)
	case paramArray:
		list, err := toStrings(value, p.NonBlankItems)
		if err != nil {
			return nil, err
		}
		for _, item := range list {
			if err := checkEnum(p, item); err != nil {
				return nil, err
			}
		}
		return list, nil
	default:
		s, err := toArgString(value)
		if err != nil {
			return nil, err
		}
		return s, checkEnum(p, s)
	}
}

func checkEnum(p agentParam, value string) error {
	if len(p.Enum) > 0 && !slices.Contains(p.Enum, value) {
		return fmt.Errorf("must be one of %s, not %q", strings.Join(p.Enum, ", "), value)
	}
	return nil
}

// toInt reads a whole number no further from zero than limit.
func toInt(value any, limit int) (int, error) {
	switch v := value.(type) {
	case float64:
		if v != math.Trunc(v) || math.Abs(v) > float64(limit) {
			return 0, fmt.Errorf("must be a whole number, not %v", v)
		}
		return int(v), nil
	case string:
		n, err := strconv.Atoi(strings.TrimSpace(v))
		if err != nil || n > limit || n < -limit {
			return 0, fmt.Errorf("must be a whole number, not %q", v)
		}
		return n, nil
	default:
		return 0, fmt.Errorf("must be a whole number")
	}
}

func toBool(value any) (bool, error) {
	switch v := value.(type) {
	case bool:
		return v, nil
	case string:
		switch strings.ToLower(strings.TrimSpace(v)) {
		case "true", "1", "yes":
			return true, nil
		case "false", "0", "no":
			return false, nil
		}
		return false, fmt.Errorf("must be true or false, not %q", v)
	default:
		return false, fmt.Errorf("must be true or false")
	}
}

func toArgString(value any) (string, error) {
	switch v := value.(type) {
	case string:
		return strings.TrimSpace(v), nil
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64), nil
	default:
		return "", fmt.Errorf("must be a string")
	}
}

// toStrings reads a list from a JSON array, a repeated query parameter or a
// comma-separated string. For restrictions, a blank item is an error.
func toStrings(value any, nonBlankItems bool) ([]string, error) {
	var items []string
	switch v := value.(type) {
	case []string:
		for _, s := range v {
			items = append(items, strings.Split(s, ",")...)
		}
	case []any:
		for _, item := range v {
			s, err := toArgString(item)
			if err != nil {
				return nil, fmt.Errorf("must be a list of strings")
			}
			items = append(items, s)
		}
	default:
		s, err := toArgString(v)
		if err != nil {
			return nil, fmt.Errorf("must be a list of strings")
		}
		items = strings.Split(s, ",")
	}
	list := make([]string, 0, len(items))
	for _, item := range items {
		if item = strings.TrimSpace(item); item != "" {
			list = append(list, item)
		} else if nonBlankItems {
			return nil, fmt.Errorf("must not contain blank items")
		}
	}
	return list, nil
}

func writeAgentFailure(w http.ResponseWriter, tool string, err *agentError) {
	if err.RetryAfterSeconds > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(err.RetryAfterSeconds))
	}
	writeAgentJSON(w, err.Status, agentResponse{Tool: tool, OK: false, Error: err})
}

func writeAgentJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	encoder := json.NewEncoder(w)
	encoder.SetIndent("", "  ")
	_ = encoder.Encode(body) // the client is gone if this fails
}

// absoluteURL is path on this server as the client reached it, behind the
// configured prefix.
func (h *Handler) absoluteURL(r *http.Request, path string) string {
	return requestScheme(r) + "://" + requestHost(r) + strings.TrimRight(h.setting.PrefixURL, "/") + path
}

func intPtr(n int) *int { return &n }
