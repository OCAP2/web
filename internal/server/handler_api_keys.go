package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/go-fuego/fuego"
)

const (
	defaultAuditPage = 50
	maxAuditPage     = 200
)

// APIKeyList is the admin page's view of the API keys.
type APIKeyList struct {
	Keys []apiKeyRecord `json:"keys"`
	// ConfigKeys counts the keys in setting.json, which are not listed.
	ConfigKeys struct {
		Admin  int `json:"admin"`
		Viewer int `json:"viewer"`
	} `json:"configKeys"`
	// Tools a key can be restricted to; empty when the agent API is off.
	Tools []APIKeyTool `json:"tools"`
}

// APIKeyTool is an agent tool a key can be restricted to.
type APIKeyTool struct {
	Name   string `json:"name"`
	Title  string `json:"title"`
	Access string `json:"access"`
}

// CreateAPIKeyRequest is the body of a key creation.
type CreateAPIKeyRequest struct {
	Name  string          `json:"name"`
	Role  string          `json:"role"`
	Tools json.RawMessage `json:"tools"`
	// ExpiresAt is an RFC 3339 time; empty never expires.
	ExpiresAt string `json:"expiresAt"`
}

// CreatedAPIKey is a new key and its secret, shown this once.
type CreatedAPIKey struct {
	Key    apiKeyRecord `json:"key"`
	Secret string       `json:"secret"`
}

// AuditPage is a page of the audit log.
type AuditPage struct {
	Entries []auditEntry `json:"entries"`
	// Total counts the matching entries of every page.
	Total int `json:"total"`
	// NextBeforeID is the beforeId of the next page; absent on the last.
	NextBeforeID int64 `json:"nextBeforeId,omitempty"`
}

// ListAPIKeys returns the managed keys and what the admin page needs to make
// one.
func (h *Handler) ListAPIKeys(c ContextNoBody) (*APIKeyList, error) {
	keys, err := h.apiKeys.list(c.Context())
	if err != nil {
		return nil, err
	}
	list := &APIKeyList{Keys: keys, Tools: []APIKeyTool{}}
	list.ConfigKeys.Admin, list.ConfigKeys.Viewer = len(h.setting.API.AdminKeys), len(h.setting.API.ViewerKeys)
	if h.agentToolSet != nil {
		for _, tool := range h.agentToolSet.tools {
			list.Tools = append(list.Tools, APIKeyTool{Name: tool.Name, Title: tool.Title, Access: tool.Access})
		}
	}
	return list, nil
}

// CreateAPIKey makes a managed key and returns its secret, which is not
// stored.
func (h *Handler) CreateAPIKey(c ContextNoBody) (*CreatedAPIKey, error) {
	var req CreateAPIKeyRequest
	decoder := json.NewDecoder(http.MaxBytesReader(nil, c.Request().Body, maxAgentBody))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&req); err != nil {
		return nil, fuego.BadRequestError{Err: err, Detail: "send {name, role, tools, expiresAt}"}
	}
	if err := decoder.Decode(new(json.RawMessage)); err != io.EOF {
		return nil, fuego.BadRequestError{Detail: "send exactly one JSON object within the request size limit"}
	}
	var tools []string
	if req.Tools != nil {
		if err := json.Unmarshal(req.Tools, &tools); err != nil || tools == nil {
			return nil, fuego.BadRequestError{Err: err, Detail: "tools must be an array of tool names"}
		}
	}
	var expires *time.Time
	if req.ExpiresAt != "" {
		t, err := time.Parse(time.RFC3339, req.ExpiresAt)
		if err != nil {
			return nil, fuego.BadRequestError{Err: err, Detail: "expiresAt must be an RFC 3339 time"}
		}
		expires = &t
	}
	record, secret, err := h.createAPIKey(c.Context(), h.authorizedPrincipal(c.Request()), newAPIKeyRequest{
		Name: req.Name, Role: req.Role, Tools: tools, ExpiresAt: expires,
	})
	if err != nil {
		return nil, err
	}
	c.SetStatus(http.StatusCreated)
	return &CreatedAPIKey{Key: record, Secret: secret}, nil
}

// RevokeAPIKey revokes a managed key.
func (h *Handler) RevokeAPIKey(c ContextNoBody) (any, error) {
	id, err := strconv.ParseInt(c.PathParam("id"), 10, 64)
	if err != nil {
		return nil, fuego.BadRequestError{Err: err, Detail: "id must be a key id"}
	}
	if err := h.revokeAPIKey(c.Context(), id); err != nil {
		return nil, err
	}
	c.SetStatus(http.StatusNoContent)
	return nil, nil
}

// ListAuditLog returns a page of the audit log, newest first.
func (h *Handler) ListAuditLog(c ContextNoBody) (*AuditPage, error) {
	limit, err := queryInt(c, "limit", maxAuditPage)
	if err != nil {
		return nil, fuego.BadRequestError{Err: err, Detail: err.Error()}
	}
	if limit == 0 {
		limit = defaultAuditPage
	}
	before, err := queryInt(c, "beforeId", math.MaxInt)
	if err != nil {
		return nil, fuego.BadRequestError{Err: err, Detail: err.Error()}
	}
	return h.repoOperation.ListAudit(c.Context(), auditFilter{
		Subject: strings.TrimSpace(c.QueryParam("subject")), Action: strings.TrimSpace(c.QueryParam("action")),
		Failed: c.QueryParam("failed") == "true", Limit: limit, Before: int64(before),
	})
}

// createAPIKey validates and makes a key, for the admin page and the agent
// API alike. Its errors are fuego errors with the status to answer with.
//
// A key never grants more than the credential that makes it: a key limited to
// tools makes none, since a new key would reach tools and routes it cannot,
// and a key that expires makes keys that expire no later.
func (h *Handler) createAPIKey(ctx context.Context, issuer principal, req newAPIKeyRequest) (apiKeyRecord, string, error) {
	if issuer.scoped() {
		return apiKeyRecord{}, "", fuego.ForbiddenError{Detail: "a key limited to tools cannot create keys"}
	}
	if issuer.expiresAt != nil && (req.ExpiresAt == nil || req.ExpiresAt.After(*issuer.expiresAt)) {
		req.ExpiresAt = issuer.expiresAt
	}
	req.CreatedBy = issuer.subject
	if req.Role != roleViewer && req.Role != roleAdmin {
		return apiKeyRecord{}, "", fuego.BadRequestError{Detail: fmt.Sprintf("role must be %s or %s", roleViewer, roleAdmin)}
	}
	tools := []string{}
	for _, name := range req.Tools {
		name = strings.TrimSpace(name)
		if name == "" {
			return apiKeyRecord{}, "", fuego.BadRequestError{Detail: "tool names must not be blank"}
		}
		if !slices.Contains(tools, name) {
			tools = append(tools, name)
		}
	}
	if len(tools) > 0 && h.agentToolSet == nil {
		return apiKeyRecord{}, "", fuego.BadRequestError{Detail: "a key can only be restricted to tools while the agent API is enabled"}
	}
	for _, name := range tools {
		tool, ok := h.agentToolSet.byName[name]
		if !ok {
			return apiKeyRecord{}, "", fuego.BadRequestError{Detail: fmt.Sprintf("there is no tool named %q", name)}
		}
		if !roleAllows(req.Role, tool.Access) {
			return apiKeyRecord{}, "", fuego.BadRequestError{Detail: fmt.Sprintf("%s needs the admin role", name)}
		}
	}
	req.Tools = tools
	record, secret, err := h.apiKeys.create(ctx, req)
	var invalid *apiKeyInvalid
	switch {
	case errors.As(err, &invalid) && invalid.conflict:
		return apiKeyRecord{}, "", fuego.ConflictError{Err: err, Detail: err.Error()}
	case errors.As(err, &invalid):
		return apiKeyRecord{}, "", fuego.BadRequestError{Err: err, Detail: err.Error()}
	case err != nil:
		return apiKeyRecord{}, "", err
	}
	return record, secret, nil
}

// revokeAPIKey revokes a key, answering 404 for an unknown or revoked one.
func (h *Handler) revokeAPIKey(ctx context.Context, id int64) error {
	revoked, err := h.apiKeys.revoke(ctx, id)
	if err != nil {
		return err
	}
	if !revoked {
		return fuego.NotFoundError{Detail: fmt.Sprintf("no active key %d", id)}
	}
	return nil
}
