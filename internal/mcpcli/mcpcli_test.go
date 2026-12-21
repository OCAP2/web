package mcpcli

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/OCAP2/web/internal/server"
	"github.com/go-fuego/fuego"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const (
	adminKey  = "synthetic-admin-key-0001"
	viewerKey = "synthetic-viewer-key-001"
)

// ocapServer serves a real agent API under /ocap with synthetic keys and
// one synthetic recording, and returns its base URL.
func ocapServer(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	data, maps := filepath.Join(dir, "data"), filepath.Join(dir, "maps")
	for _, d := range []string{data, maps, filepath.Join(dir, "markers"), filepath.Join(dir, "ammo")} {
		require.NoError(t, os.MkdirAll(d, 0o755))
	}
	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = repo.Close() })
	require.NoError(t, repo.Store(t.Context(), &server.Operation{WorldName: "altis", MissionName: "Synthetic Op",
		Filename: "synthetic", Date: "2026-01-01", ConversionStatus: server.ConversionStatusCompleted}))
	markers, err := server.NewRepoMarker(filepath.Join(dir, "markers"))
	require.NoError(t, err)
	ammo, err := server.NewRepoAmmo(filepath.Join(dir, "ammo"))
	require.NoError(t, err)
	setting := server.Setting{
		PrefixURL: "/ocap", Secret: "synthetic-test-secret", Data: data, Maps: maps,
		Auth: server.Auth{Mode: "password", SessionTTL: time.Hour, Password: "synthetic-password"},
		API:  server.APIConfig{Enabled: true, AdminKeys: []string{adminKey}, ViewerKeys: []string{viewerKey}},
	}
	srv := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(server.OpenAPISecuritySchemes))
	server.NewHandler(srv, repo, markers, ammo, setting)
	ts := httptest.NewServer(srv.Mux)
	t.Cleanup(ts.Close)
	return ts.URL + "/ocap"
}

// connect builds the adapter for base and key and connects an MCP client to
// it in memory.
func connect(t *testing.T, base, key string) *mcp.ClientSession {
	t.Helper()
	client, err := newAPIClient(base, key, http.DefaultClient)
	require.NoError(t, err)
	srv, err := newServer(t.Context(), client, slog.New(slog.NewTextHandler(io.Discard, nil)))
	require.NoError(t, err)
	serverTransport, clientTransport := mcp.NewInMemoryTransports()
	ss, err := srv.Connect(t.Context(), serverTransport, nil)
	require.NoError(t, err)
	t.Cleanup(func() { _ = ss.Close() })
	session, err := mcp.NewClient(&mcp.Implementation{Name: "test-client", Version: "1"}, nil).Connect(t.Context(), clientTransport, nil)
	require.NoError(t, err)
	t.Cleanup(func() { _ = session.Close() })
	return session
}

func toolText(t *testing.T, result *mcp.CallToolResult, i int) string {
	t.Helper()
	require.Greater(t, len(result.Content), i)
	text, ok := result.Content[i].(*mcp.TextContent)
	require.True(t, ok)
	return text.Text
}

func TestAdapterOffersTheKeysTools(t *testing.T) {
	base := ocapServer(t)

	admin := connect(t, base, adminKey)
	tools, err := admin.ListTools(t.Context(), nil)
	require.NoError(t, err)
	byName := map[string]*mcp.Tool{}
	for _, tool := range tools.Tools {
		byName[tool.Name] = tool
	}
	require.Contains(t, byName, "delete_recordings")
	del := byName["delete_recordings"]
	assert.Equal(t, "Delete recordings", del.Title)
	require.NotNil(t, del.Annotations)
	assert.False(t, del.Annotations.ReadOnlyHint)
	require.NotNil(t, del.Annotations.DestructiveHint)
	assert.True(t, *del.Annotations.DestructiveHint)
	require.NotNil(t, del.Annotations.OpenWorldHint)
	assert.False(t, *del.Annotations.OpenWorldHint)
	assert.True(t, byName["search_recordings"].Annotations.ReadOnlyHint)
	init := admin.InitializeResult()
	require.NotNil(t, init)
	assert.Equal(t, "ocap2-web", init.ServerInfo.Name)
	assert.Contains(t, init.Instructions, "This connection acts as admin on "+base)
	assert.Nil(t, init.Capabilities.Logging, "the deprecated logging capability is not offered")

	viewer := connect(t, base, viewerKey)
	viewerTools, err := viewer.ListTools(t.Context(), nil)
	require.NoError(t, err)
	assert.Less(t, len(viewerTools.Tools), len(tools.Tools), "a viewer key gets the viewer tools only")
	for _, tool := range viewerTools.Tools {
		assert.NotEqual(t, "delete_recordings", tool.Name)
	}
}

func TestAdapterForwardsCalls(t *testing.T) {
	base := ocapServer(t)
	session := connect(t, base, adminKey)

	result, err := session.CallTool(t.Context(), &mcp.CallToolParams{Name: "whoami"})
	require.NoError(t, err)
	assert.False(t, result.IsError)
	assert.Equal(t, "This request acts as admin.", toolText(t, result, 0))
	var answer map[string]any
	require.NoError(t, json.Unmarshal([]byte(toolText(t, result, 1)), &answer))
	assert.Equal(t, true, answer["ok"])
	structured, err := json.Marshal(result.StructuredContent)
	require.NoError(t, err)
	assert.Contains(t, string(structured), `"subject":"config:admin#1"`)

	result, err = session.CallTool(t.Context(), &mcp.CallToolParams{Name: "search_recordings", Arguments: map[string]any{"query": "Synthetic"}})
	require.NoError(t, err)
	assert.False(t, result.IsError)
	assert.Contains(t, toolText(t, result, 1), "Synthetic Op")

	// A failed call is a tool error with the server's code and hint.
	result, err = session.CallTool(t.Context(), &mcp.CallToolParams{Name: "get_recording", Arguments: map[string]any{"id": "nothing"}})
	require.NoError(t, err)
	assert.True(t, result.IsError)
	assert.True(t, strings.HasPrefix(toolText(t, result, 0), "not_found: "), toolText(t, result, 0))
	assert.Contains(t, toolText(t, result, 0), "\nHint: ")

	result, err = session.CallTool(t.Context(), &mcp.CallToolParams{Name: "search_recordings", Arguments: map[string]any{"bogus": 1}})
	require.NoError(t, err)
	assert.True(t, result.IsError)
	assert.Contains(t, toolText(t, result, 0), "unknown_argument")

	_, err = session.CallTool(t.Context(), &mcp.CallToolParams{Name: "no_such_tool"})
	require.Error(t, err, "an unknown tool is a protocol error")
}

// fakeAPI answers the agent API's index and catalog with fixed bodies and
// the tool calls with call.
func fakeAPI(t *testing.T, index, catalog string, call http.HandlerFunc) string {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/agent", func(w http.ResponseWriter, r *http.Request) {
		if index == "" {
			http.Error(w, "down for maintenance", http.StatusServiceUnavailable)
			return
		}
		_, _ = io.WriteString(w, index)
	})
	mux.HandleFunc("GET /api/v1/agent/tools", func(w http.ResponseWriter, r *http.Request) {
		assert.Equal(t, "mcp", r.URL.Query().Get("format"))
		assert.Equal(t, "Bearer synthetic-key", r.Header.Get("Authorization"))
		_, _ = io.WriteString(w, catalog)
	})
	if call != nil {
		mux.HandleFunc("POST /api/v1/agent/tools/{name}", call)
	}
	ts := httptest.NewServer(mux)
	t.Cleanup(ts.Close)
	return ts.URL
}

const (
	fakeIndex   = `{"description":"Synthetic.","server":{"BuildVersion":""},"authentication":{"yourRole":"viewer","howTo":"Send a key."}}`
	fakeCatalog = `{"tools":[{"name":"echo","title":"Echo","description":"Echoes.","inputSchema":{"type":"object","properties":{}},"annotations":{"readOnlyHint":true}}]}`
)

func TestAdapterCallFailures(t *testing.T) {
	answers := map[string]func(w http.ResponseWriter){
		"html": func(w http.ResponseWriter) {
			w.WriteHeader(http.StatusBadGateway)
			_, _ = io.WriteString(w, "<html>bad gateway</html>")
		},
		"no-envelope": func(w http.ResponseWriter) { _, _ = io.WriteString(w, `{"ok":false}`) },
		"no-hint": func(w http.ResponseWriter) {
			_, _ = io.WriteString(w, `{"ok":false,"error":{"code":"rate_limited","message":"slow down"}}`)
		},
	}
	var mu sync.Mutex
	mode := "html"
	var gotBody string
	base := fakeAPI(t, fakeIndex, fakeCatalog, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		defer mu.Unlock()
		gotBody = string(body)
		answers[mode](w)
	})
	session := connect(t, base, "synthetic-key")
	assert.Equal(t, "unknown", session.InitializeResult().ServerInfo.Version)

	call := func(m string) *mcp.CallToolResult {
		mu.Lock()
		mode = m
		mu.Unlock()
		result, err := session.CallTool(t.Context(), &mcp.CallToolParams{Name: "echo"})
		require.NoError(t, err)
		require.True(t, result.IsError)
		return result
	}
	assert.Equal(t, "the OCAP2 Web server answered 502 without an agent API answer", toolText(t, call("html"), 0))
	assert.Equal(t, "{}", gotBody, "no arguments are sent as an empty object")
	assert.Equal(t, "the OCAP2 Web server answered 200 without an agent API answer", toolText(t, call("no-envelope"), 0))
	assert.Equal(t, "rate_limited: slow down", toolText(t, call("no-hint"), 0))
}

func TestAdapterServerGone(t *testing.T) {
	ts := httptest.NewServer(http.NotFoundHandler())
	client, err := newAPIClient(ts.URL, "", http.DefaultClient)
	require.NoError(t, err)
	ts.Close()
	result, err := client.toolHandler("echo")(t.Context(), &mcp.CallToolRequest{Params: &mcp.CallToolParamsRaw{Name: "echo", Arguments: json.RawMessage("null")}})
	require.NoError(t, err)
	assert.True(t, result.IsError)
	assert.Contains(t, toolText(t, result, 0), "could not be reached")

	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, err = client.toolHandler("echo")(ctx, &mcp.CallToolRequest{Params: &mcp.CallToolParamsRaw{Name: "echo"}})
	require.ErrorIs(t, err, context.Canceled, "a cancelled call is the client's own doing")

	client.base = "http://bad host"
	_, _, err = client.do(t.Context(), http.MethodGet, "", nil)
	require.Error(t, err)
}

// A proxy that redirects to another origin, here another port of the same
// host, never receives the key: discovery and tool calls stop at the
// redirect. A redirect within the configured origin is followed.
func TestAdapterKeepsTheKeyOnItsOrigin(t *testing.T) {
	var mu sync.Mutex
	var leaked []string
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		leaked = append(leaked, r.Header.Get("Authorization"))
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer other.Close()
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/agent/loop":
			http.Redirect(w, r, "/api/v1/agent/loop", http.StatusFound)
		case "/api/v1/agent/same":
			http.Redirect(w, r, "/api/v1/agent/here", http.StatusTemporaryRedirect)
		case "/api/v1/agent/here":
			_, _ = io.WriteString(w, r.Header.Get("Authorization"))
		default:
			http.Redirect(w, r, other.URL+r.URL.RequestURI(), http.StatusTemporaryRedirect)
		}
	}))
	defer origin.Close()

	client, err := newAPIClient(origin.URL, adminKey, http.DefaultClient)
	require.NoError(t, err)
	_, err = newServer(t.Context(), client, slog.New(slog.NewTextHandler(io.Discard, nil)))
	require.ErrorContains(t, err, "refusing redirect", "discovery stops at the redirect")
	result, err := client.toolHandler("whoami")(t.Context(), &mcp.CallToolRequest{Params: &mcp.CallToolParamsRaw{Name: "whoami", Arguments: json.RawMessage("{}")}})
	require.NoError(t, err)
	assert.True(t, result.IsError, "the tool call stops at the redirect")
	mu.Lock()
	assert.Empty(t, leaked, "the other origin received no request")
	mu.Unlock()

	status, body, err := client.do(t.Context(), http.MethodGet, "/same", nil)
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, status)
	assert.Equal(t, "Bearer "+adminKey, string(body), "a same-origin redirect keeps working")
	_, _, err = client.do(t.Context(), http.MethodGet, "/loop", nil)
	require.ErrorContains(t, err, "stopped after 10 redirects")
}

func TestNewServerFailures(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	build := func(base string) error {
		client, err := newAPIClient(base, "synthetic-key", http.DefaultClient)
		require.NoError(t, err)
		_, err = newServer(t.Context(), client, logger)
		return err
	}
	assert.ErrorContains(t, build(fakeAPI(t, "", fakeCatalog, nil)), "answered 503: down for maintenance")
	assert.ErrorContains(t, build(fakeAPI(t, "not json", fakeCatalog, nil)), "not an agent API answer")
	assert.ErrorContains(t, build(fakeAPI(t, fakeIndex, "not json", nil)), "GET /api/v1/agent/tools?format=mcp: not an agent API answer")
	assert.ErrorContains(t, build(fakeAPI(t, fakeIndex, `{"tools":[]}`, nil)), "offers no tools to this request (role viewer). Send a key.")

	ts := httptest.NewServer(http.NotFoundHandler())
	ts.Close()
	assert.ErrorContains(t, build(ts.URL), "reach "+ts.URL+"/api/v1/agent")

	for _, base := range []string{"", "ocap.example.com", "ftp://ocap.example.com", "http://[::1"} {
		_, err := newAPIClient(base, "", http.DefaultClient)
		assert.Error(t, err, base)
	}
}

// syncBuffer is a bytes.Buffer safe for the server goroutine and the test.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestRunServesStdio(t *testing.T) {
	base := ocapServer(t)
	stdinReader, stdinWriter := io.Pipe()
	stdout, stderr := &syncBuffer{}, &syncBuffer{}
	env := map[string]string{"OCAP_URL": base, "OCAP_API_KEY": viewerKey}
	done := make(chan int)
	go func() {
		done <- run(t.Context(), nil, stdinReader, stdout, stderr, func(k string) string { return env[k] })
	}()

	for _, line := range []string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"whoami","arguments":{}}}`,
	} {
		_, err := io.WriteString(stdinWriter, line+"\n")
		require.NoError(t, err)
	}
	require.Eventually(t, func() bool { return strings.Contains(stdout.String(), `"id":2`) }, 10*time.Second, 10*time.Millisecond)
	require.NoError(t, stdinWriter.Close())
	assert.Equal(t, 0, <-done)
	assert.Contains(t, stdout.String(), "This request acts as viewer.")
	assert.Contains(t, stderr.String(), "serving the OCAP2 Web agent API over MCP")
	assert.NotContains(t, stdout.String(), viewerKey)
	assert.NotContains(t, stderr.String(), viewerKey)
	for _, line := range strings.Split(strings.TrimSpace(stdout.String()), "\n") {
		assert.True(t, json.Valid([]byte(line)), "stdout holds only MCP messages: %s", line)
	}
}

func TestRunFlags(t *testing.T) {
	noEnv := func(string) string { return "" }
	var stderr bytes.Buffer
	assert.Equal(t, 0, run(t.Context(), []string{"--help"}, strings.NewReader(""), io.Discard, &stderr, noEnv))
	assert.Contains(t, stderr.String(), "Usage: ocap-webserver mcp")
	assert.Equal(t, 2, run(t.Context(), []string{"--bogus"}, strings.NewReader(""), io.Discard, io.Discard, noEnv))
	stderr.Reset()
	assert.Equal(t, 2, run(t.Context(), []string{"--url", "http://x", "extra"}, strings.NewReader(""), io.Discard, &stderr, noEnv))
	assert.Contains(t, stderr.String(), `unexpected argument "extra"`)
	stderr.Reset()
	assert.Equal(t, 2, run(t.Context(), nil, strings.NewReader(""), io.Discard, &stderr, noEnv))
	assert.Contains(t, stderr.String(), "--url must be")

	ts := httptest.NewServer(http.NotFoundHandler())
	ts.Close()
	stderr.Reset()
	assert.Equal(t, 1, run(t.Context(), []string{"--url", ts.URL, "--key", "k", "--timeout", "1s"}, strings.NewReader(""), io.Discard, &stderr, noEnv))
	assert.Contains(t, stderr.String(), "ocap-webserver mcp: reach")
}

func TestRunRejectsCredentialBearingBaseURL(t *testing.T) {
	const username = "synthetic-proxy-user"
	const secret = "synthetic-proxy-password"
	for _, base := range []string{
		"https://" + username + ":" + secret + "@ocap.example.test/ocap",
		"https://" + username + "@ocap.example.test/ocap",
		"https://ocap.example.test/ocap?token=" + secret,
		"https://ocap.example.test/ocap#" + secret,
		"https://" + username + ":" + secret + "@[invalid",
	} {
		env := func(key string) string {
			if key == "OCAP_URL" {
				return base
			}
			return secret
		}
		var stdout, stderr bytes.Buffer
		assert.Equal(t, 0, run(t.Context(), []string{"--help"}, strings.NewReader(""), &stdout, &stderr, env))
		assert.Contains(t, stderr.String(), "$OCAP_URL")
		assert.NotContains(t, stderr.String(), base)
		assert.NotContains(t, stderr.String(), secret)
		assert.NotContains(t, stderr.String(), username)

		for _, args := range [][]string{nil, {"--url", base}} {
			stderr.Reset()
			assert.Equal(t, 2, run(t.Context(), args, strings.NewReader(""), &stdout, &stderr, env))
			assert.Contains(t, stderr.String(), "--url must")
			assert.NotContains(t, stderr.String(), base)
			assert.NotContains(t, stderr.String(), secret)
			assert.NotContains(t, stderr.String(), username)
			assert.Empty(t, stdout.String(), "invalid configuration cannot initialize an MCP session")
		}
	}
}

func TestRunReportsTransportFailures(t *testing.T) {
	base := ocapServer(t)
	var stderr bytes.Buffer
	code := run(t.Context(), []string{"--url", base, "--key", viewerKey}, strings.NewReader("not json\n"), io.Discard, &stderr, func(string) string { return "" })
	assert.Equal(t, 1, code)
	assert.Contains(t, stderr.String(), "ocap-webserver mcp: ")
}

func TestRunHelp(t *testing.T) {
	assert.Equal(t, 0, Run([]string{"-h"}))
}

func TestToolRedirectPreservesArguments(t *testing.T) {
	for _, code := range []int{301, 302, 303, 307, 308} {
		t.Run(http.StatusText(code), func(t *testing.T) {
			origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/start") {
					http.Redirect(w, r, "/end", code)
					return
				}
				assert.Equal(t, http.MethodPost, r.Method)
				_, _ = io.Copy(w, r.Body)
			}))
			defer origin.Close()
			client, err := newAPIClient(origin.URL, adminKey, http.DefaultClient)
			require.NoError(t, err)
			args := []byte(`{"side":"WEST"}`)
			_, body, err := client.do(t.Context(), http.MethodPost, "/start", args)
			if code <= 303 {
				require.ErrorContains(t, err, "changes method")
				return
			}
			require.NoError(t, err)
			assert.Equal(t, args, body)
		})
	}
}
