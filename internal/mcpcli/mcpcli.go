// Package mcpcli implements `ocap-webserver mcp`: a Model Context Protocol
// server on stdio that forwards every tool call to the agent API of an OCAP2
// Web server, so a desktop assistant can use that server without glue code.
//
// The HTTP API stays the single source of truth. The tools, their input
// schemas and behavior hints come from the server's catalog in the MCP
// format, already narrowed to what the given API key may call, and every
// call is checked, rate limited and audited by the server as any other API
// call is. The adapter holds no state of its own.
package mcpcli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/OCAP2/web/internal/server"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	agentPath = "/api/v1/agent"
	// defaultTimeout bounds one HTTP request; reading a large recording
	// takes a while.
	defaultTimeout = 5 * time.Minute
	// toolListTTL is how long a client may keep the tool list. The catalog
	// changes only with a server upgrade or a change of the key's tools.
	toolListTTL = 5 * time.Minute
	// maxResponse bounds the body read from the server.
	maxResponse = 64 << 20
)

// Run is the entry point for `ocap-webserver mcp ...`. Returns the process
// exit code.
func Run(args []string) int {
	return run(context.Background(), args, os.Stdin, os.Stdout, os.Stderr, os.Getenv)
}

func run(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer, getenv func(string) string) int {
	fs := flag.NewFlagSet("mcp", flag.ContinueOnError)
	fs.SetOutput(stderr)
	baseURL := fs.String("url", "", "Base URL of the OCAP2 Web server, with its prefix (default $OCAP_URL)")
	key := fs.String("key", "", "API key (default $OCAP_API_KEY; prefer the variable, which other users cannot see)")
	timeout := fs.Duration("timeout", defaultTimeout, "Timeout of one request to the server")
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: ocap-webserver mcp --url https://ocap.example.com [--key KEY]")
		fmt.Fprintln(stderr)
		fmt.Fprintln(stderr, "Serves the server's agent API as a Model Context Protocol server on stdin and")
		fmt.Fprintln(stderr, "stdout, for assistants that start MCP servers as local commands. Logs go to stderr.")
		fmt.Fprintln(stderr)
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}
	if fs.NArg() > 0 {
		fmt.Fprintf(stderr, "ocap-webserver mcp: unexpected argument %q\n", fs.Arg(0))
		return 2
	}
	if *key == "" {
		*key = getenv("OCAP_API_KEY")
	}
	if *baseURL == "" {
		*baseURL = getenv("OCAP_URL")
	}
	client, err := newAPIClient(*baseURL, *key, &http.Client{Timeout: *timeout})
	if err != nil {
		fmt.Fprintf(stderr, "ocap-webserver mcp: %v\n", err)
		return 2
	}
	logger := slog.New(slog.NewTextHandler(stderr, nil))
	srv, err := newServer(ctx, client, logger)
	if err != nil {
		fmt.Fprintf(stderr, "ocap-webserver mcp: %v\n", err)
		return 1
	}
	logger.Info("serving the OCAP2 Web agent API over MCP", "url", client.base)
	transport := &mcp.IOTransport{Reader: io.NopCloser(stdin), Writer: nopWriteCloser{stdout}}
	if err := srv.Run(ctx, transport); err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, context.Canceled) {
		fmt.Fprintf(stderr, "ocap-webserver mcp: %v\n", err)
		return 1
	}
	return 0
}

type nopWriteCloser struct{ io.Writer }

func (nopWriteCloser) Close() error { return nil }

// apiClient calls one server's agent API with one key.
type apiClient struct {
	base string
	key  string
	http *http.Client
}

func newAPIClient(base, key string, client *http.Client) (*apiClient, error) {
	u, err := url.Parse(strings.TrimSpace(base))
	if base == "" || err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, errors.New("--url must be the server's http or https address, such as https://ocap.example.com")
	}
	// The base URL is reported to clients in the initialization instructions
	// and to operators in logs and errors. Accept only the origin and prefix.
	if u.User != nil || u.ForceQuery || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("--url must not contain credentials, a query, or a fragment")
	}
	// The key goes only to the configured origin: a redirect to another
	// scheme, host or port, which Go's default policy follows with the
	// Authorization header for some of them, ends the request instead.
	origin := u.Scheme + "://" + u.Host
	guarded := *client
	guarded.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if target := req.URL.Scheme + "://" + req.URL.Host; !strings.EqualFold(target, origin) {
			return fmt.Errorf("refusing redirect from %s to %s: the API key is only sent to %s", origin, target, origin)
		}
		if len(via) > 0 && req.Method != via[len(via)-1].Method {
			return fmt.Errorf("refusing redirect that changes method from %s to %s", via[len(via)-1].Method, req.Method)
		}
		if len(via) >= 10 {
			return errors.New("stopped after 10 redirects")
		}
		return nil
	}
	return &apiClient{base: strings.TrimRight(u.String(), "/"), key: key, http: &guarded}, nil
}

// do sends a request to the agent API and returns the answer's status and
// body.
func (c *apiClient) do(ctx context.Context, method, path string, body []byte) (int, []byte, error) {
	req, err := http.NewRequestWithContext(ctx, method, c.base+agentPath+path, bytes.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "ocap-webserver-mcp/"+server.BuildVersion)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.key != "" {
		req.Header.Set("Authorization", "Bearer "+c.key)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse))
	return resp.StatusCode, data, err
}

// getJSON reads a JSON answer of the agent API into v.
func (c *apiClient) getJSON(ctx context.Context, path string, v any) error {
	status, body, err := c.do(ctx, http.MethodGet, path, nil)
	if err != nil {
		return fmt.Errorf("reach %s: %w", c.base+agentPath, err)
	}
	if status != http.StatusOK {
		return fmt.Errorf("GET %s answered %d: %s", agentPath+path, status, strings.TrimSpace(string(body[:min(len(body), 300)])))
	}
	if err := json.Unmarshal(body, v); err != nil {
		return fmt.Errorf("GET %s: not an agent API answer: %w", agentPath+path, err)
	}
	return nil
}

// agentIndex is what the adapter reads from the API's index.
type agentIndex struct {
	Description string `json:"description"`
	Server      struct {
		BuildVersion string `json:"BuildVersion"`
	} `json:"server"`
	Authentication struct {
		Mode     string `json:"mode"`
		YourRole string `json:"yourRole"`
		HowTo    string `json:"howTo"`
	} `json:"authentication"`
}

// remoteTool is a tool of the server's MCP-format catalog.
type remoteTool struct {
	Name        string               `json:"name"`
	Title       string               `json:"title"`
	Description string               `json:"description"`
	InputSchema json.RawMessage      `json:"inputSchema"`
	Annotations *mcp.ToolAnnotations `json:"annotations"`
}

// newServer reads the server's index and the tools the key may call, and
// returns an MCP server offering them.
func newServer(ctx context.Context, client *apiClient, logger *slog.Logger) (*mcp.Server, error) {
	var index agentIndex
	if err := client.getJSON(ctx, "", &index); err != nil {
		return nil, err
	}
	var catalog struct {
		Tools []remoteTool `json:"tools"`
	}
	if err := client.getJSON(ctx, "/tools?format=mcp", &catalog); err != nil {
		return nil, err
	}
	if len(catalog.Tools) == 0 {
		return nil, fmt.Errorf("the server offers no tools to this request (role %s). %s", index.Authentication.YourRole, index.Authentication.HowTo)
	}
	version := index.Server.BuildVersion
	if version == "" {
		version = "unknown"
	}
	ttl := int(toolListTTL / time.Millisecond)
	srv := mcp.NewServer(&mcp.Implementation{
		Name: "ocap2-web", Title: "OCAP2 Web", Version: version,
		Description: "Mission recordings, players and maintenance of an OCAP2 Web server",
	}, &mcp.ServerOptions{
		Instructions: fmt.Sprintf("%s This connection acts as %s on %s. Every answer has a summary, data, and next: follow-up calls with ready arguments.",
			index.Description, index.Authentication.YourRole, client.base),
		Logger: logger,
		// Tools only: no logging capability, which the 2026-07-28 revision
		// deprecates, and no list_changed notifications, since the catalog
		// is fixed for the life of the process.
		Capabilities: &mcp.ServerCapabilities{Tools: &mcp.ToolCapabilities{}},
		// The list depends on the key, so only this client may cache it.
		SetCacheable: func(_ context.Context, _ mcp.Request, c *mcp.Cacheable) {
			c.TTLMs, c.CacheScope = ttl, "private"
		},
	})
	for _, tool := range catalog.Tools {
		srv.AddTool(&mcp.Tool{
			Name: tool.Name, Title: tool.Title, Description: tool.Description,
			InputSchema: tool.InputSchema, Annotations: tool.Annotations,
		}, client.toolHandler(tool.Name))
	}
	return srv, nil
}

// envelope is the agent API's answer to a call.
type envelope struct {
	Tool    string `json:"tool"`
	OK      bool   `json:"ok"`
	Summary string `json:"summary"`
	Error   *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
		Hint    string `json:"hint"`
	} `json:"error"`
}

// toolHandler forwards calls of one tool. A failed call is reported as a
// tool error the model can read and act on, not as a protocol error.
func (c *apiClient) toolHandler(name string) mcp.ToolHandler {
	return func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		args := []byte(req.Params.Arguments)
		if len(bytes.TrimSpace(args)) == 0 || string(args) == "null" {
			args = []byte("{}")
		}
		status, body, err := c.do(ctx, http.MethodPost, "/tools/"+url.PathEscape(name), args)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return errorResult(fmt.Sprintf("the OCAP2 Web server could not be reached: %v", err)), nil
		}
		var env envelope
		if json.Unmarshal(body, &env) != nil || (!env.OK && env.Error == nil) {
			return errorResult(fmt.Sprintf("the OCAP2 Web server answered %d without an agent API answer", status)), nil
		}
		text := env.Summary
		if !env.OK {
			text = env.Error.Code + ": " + env.Error.Message
			if env.Error.Hint != "" {
				text += "\nHint: " + env.Error.Hint
			}
		}
		// The whole answer is the structured content, and its serialized
		// JSON follows the summary for clients that read text only.
		return &mcp.CallToolResult{
			Content:           []mcp.Content{&mcp.TextContent{Text: text}, &mcp.TextContent{Text: string(body)}},
			StructuredContent: json.RawMessage(body),
			IsError:           !env.OK,
		}, nil
	}
}

func errorResult(text string) *mcp.CallToolResult {
	return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: text}}, IsError: true}
}
