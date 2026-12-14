package server

import (
	"fmt"
	"net/http"
	"strings"
)

// serveAgentGuide writes the agent API guide in Markdown, generated from the
// tool catalog so it cannot drift from what the server accepts. It is served
// as /llms.txt too, where language-model clients look for a site's guide.
func (h *Handler) serveAgentGuide(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write([]byte(h.agentGuide(r))) // the client is gone if this fails
}

func (h *Handler) agentGuide(r *http.Request) string {
	base := h.absoluteURL(r, agentBasePath)
	var b strings.Builder
	b.WriteString("# OCAP2 Web agent API\n\n")
	b.WriteString("> Mission recordings of this Arma 3 OCAP2 server as tools for scripts and assistants: search recordings and players, analyze a mission, read statistics, download recordings and, with an admin key, run the server's maintenance commands.\n\n")
	fmt.Fprintf(&b, "Index with input schemas: %s\n\n", base)
	b.WriteString("## Calling a tool\n\n")
	for _, convention := range agentConventions {
		b.WriteString("- " + convention + "\n")
	}
	b.WriteString("\n```\n")
	fmt.Fprintf(&b, "GET  %s/tools/search_recordings?query=assault&limit=5\n", base)
	fmt.Fprintf(&b, "POST %s/tools/analyze_recording   {\"id\": \"42\", \"sections\": [\"summary\", \"combat\"]}\n", base)
	fmt.Fprintf(&b, "POST %s/call   {\"tool\": \"player_profile\", \"arguments\": {\"name\": \"Smith\"}}\n", base)
	b.WriteString("```\n\n")
	b.WriteString("## Authentication\n\n")
	fmt.Fprintf(&b, "This server's auth mode is `%s`. %s\n\n", h.setting.Auth.Mode, h.authHowTo())
	b.WriteString("Recording producers upload with `POST /api/v1/operations/add` and the server `secret`; that credential is not an API key and does not open these tools.\n\n")
	for _, section := range []struct{ title, access string }{
		{"Viewer tools", roleViewer},
		{"Admin tools", roleAdmin},
	} {
		b.WriteString("## " + section.title + "\n\n")
		for _, tool := range h.agentToolSet.tools {
			if tool.Access != section.access {
				continue
			}
			method := "GET or POST"
			if tool.Mutates {
				method = "POST"
			}
			fmt.Fprintf(&b, "### %s\n\n%s\n\n%s `%s/tools/%s`\n", tool.Name, tool.Description, method, base, tool.Name)
			if len(tool.Params) > 0 {
				b.WriteString("\n")
			}
			for _, p := range tool.Params {
				b.WriteString(paramLine(p))
			}
			b.WriteString("\n")
		}
	}
	return b.String()
}

// paramLine describes one parameter as a Markdown list item.
func paramLine(p agentParam) string {
	kind := p.Type
	if p.Type == paramArray {
		kind = "list"
	}
	var notes []string
	if p.Required {
		notes = append(notes, "required")
	}
	if len(p.Enum) > 0 {
		notes = append(notes, "one of "+strings.Join(p.Enum, ", "))
	}
	if p.Default != nil {
		notes = append(notes, fmt.Sprintf("default %v", p.Default))
	}
	if p.Minimum != nil && p.Maximum != nil {
		notes = append(notes, fmt.Sprintf("%d to %d", *p.Minimum, *p.Maximum))
	}
	line := fmt.Sprintf("- `%s` (%s", p.Name, kind)
	if len(notes) > 0 {
		line += "; " + strings.Join(notes, "; ")
	}
	return line + "): " + p.Description + "\n"
}
