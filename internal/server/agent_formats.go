package server

import (
	"net/http"
	"strings"
)

// Tool catalog formats GET /api/v1/agent/tools?format= returns. Each lists
// only the tools the request may call, in the shape a client passes to its
// model or protocol as is.
const (
	formatMCP             = "mcp"
	formatAnthropic       = "anthropic"
	formatOpenAI          = "openai"
	formatOpenAIResponses = "openai-responses"
)

var toolFormats = []string{formatMCP, formatAnthropic, formatOpenAI, formatOpenAIResponses}

// callableTools are the tools p may call, in catalog order.
func (h *Handler) callableTools(p principal) []*agentTool {
	var tools []*agentTool
	for _, tool := range h.agentToolSet.tools {
		if roleAllows(p.role, tool.Access) && p.allowsTool(tool.Name) {
			tools = append(tools, tool)
		}
	}
	return tools
}

// toolDescription is a tool's description with what a model needs to call
// it right.
func toolDescription(tool *agentTool) string {
	description := tool.Description
	if tool.Access == roleAdmin {
		description += " Requires the admin role."
	}
	return description
}

// formattedTools renders the tools p may call in format, or reports false for
// an unknown format.
func (h *Handler) formattedTools(p principal, format string) (any, bool) {
	tools := h.callableTools(p)
	switch format {
	case formatMCP:
		out := make([]map[string]any, len(tools))
		for i, tool := range tools {
			out[i] = map[string]any{
				"name": tool.Name, "title": tool.Title, "description": toolDescription(tool),
				"inputSchema": inputSchema(tool.Params), "annotations": mcpAnnotations(tool),
			}
		}
		return map[string]any{"tools": out}, true
	case formatAnthropic:
		out := make([]map[string]any, len(tools))
		for i, tool := range tools {
			out[i] = map[string]any{"name": tool.Name, "description": toolDescription(tool), "input_schema": inputSchema(tool.Params)}
		}
		return out, true
	case formatOpenAI:
		out := make([]map[string]any, len(tools))
		for i, tool := range tools {
			out[i] = map[string]any{"type": "function", "function": map[string]any{
				"name": tool.Name, "description": toolDescription(tool), "parameters": inputSchema(tool.Params),
			}}
		}
		return out, true
	case formatOpenAIResponses:
		out := make([]map[string]any, len(tools))
		for i, tool := range tools {
			out[i] = map[string]any{"type": "function", "name": tool.Name, "description": toolDescription(tool), "parameters": inputSchema(tool.Params)}
		}
		return out, true
	}
	return nil, false
}

// mcpAnnotations are a tool's MCP behavior hints.
func mcpAnnotations(tool *agentTool) map[string]any {
	annotations := map[string]any{"title": tool.Title, "readOnlyHint": !tool.Mutates, "openWorldHint": false}
	if tool.Mutates {
		annotations["destructiveHint"] = tool.Destructive
		annotations["idempotentHint"] = tool.Idempotent
	}
	return annotations
}

// serveAgentToolList lists the catalog, or with ?format= the tools the
// request may call in a client's tool format.
func (h *Handler) serveAgentToolList(w http.ResponseWriter, r *http.Request) {
	format := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("format")))
	if format == "" {
		writeAgentJSON(w, http.StatusOK, map[string]any{"tools": h.agentToolInfos(r)})
		return
	}
	out, ok := h.formattedTools(h.requestPrincipal(r), format)
	if !ok {
		writeAgentFailure(w, "", agentErrorf(http.StatusBadRequest, "invalid_argument",
			"format is one of: "+strings.Join(toolFormats, ", "), "unknown tool format %q", format))
		return
	}
	writeAgentJSON(w, http.StatusOK, out)
}
