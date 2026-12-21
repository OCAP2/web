package server

import (
	"context"
	"crypto/subtle"
	"fmt"
	"net/http"
	"slices"
	"time"
)

// Roles a request can act with. roleNone is an anonymous request in a
// non-public auth mode, or one whose credential failed to validate there.
const (
	roleNone   = ""
	roleViewer = "viewer"
	roleAdmin  = "admin"
)

// apiKeyHeader carries an API key for clients that cannot set Authorization.
const apiKeyHeader = "X-API-Key"

// principal is who a request acts as: its role, a subject the audit log and
// the rate limiter name it by, and for a managed key the tools it may call.
type principal struct {
	role    string
	subject string
	// keyID is the managed key the request carries, 0 for any other
	// credential.
	keyID int64
	// tools restricts a managed key to these agent tools; empty allows every
	// tool of its role.
	tools []string
	// expiresAt is when a managed key stops working, nil for any other
	// credential and for a key that never does.
	expiresAt *time.Time
}

// scoped reports whether the principal is restricted to some agent tools. A
// scoped key does not authorize the REST routes, whose operations do not map
// onto tools.
func (p principal) scoped() bool { return len(p.tools) > 0 }

// allowsTool reports whether the principal may call the named agent tool,
// its role permitting.
func (p principal) allowsTool(name string) bool {
	return !p.scoped() || slices.Contains(p.tools, name)
}

// requestPrincipal returns who a request acts as on the agent API. An API key
// is checked first, then a login token, and in the public auth mode everyone
// is a viewer.
func (h *Handler) requestPrincipal(r *http.Request) principal {
	if p, ok := h.apiKeyPrincipal(r); ok {
		return p
	}
	return h.loginPrincipal(r)
}

// restPrincipal returns who a request acts as on the REST routes.
// requireViewer and requireAdmin decide with it, so the agent API grants
// exactly what those routes grant to the same credential. A key scoped to
// some tools counts as no key there.
func (h *Handler) restPrincipal(r *http.Request) principal {
	if p, ok := h.apiKeyPrincipal(r); ok && !p.scoped() {
		return p
	}
	return h.loginPrincipal(r)
}

// requestRole returns the role a request acts with on the REST routes.
func (h *Handler) requestRole(r *http.Request) string {
	return h.restPrincipal(r).role
}

// authorizedPrincipalKey holds, in a request's context, the principal its
// route guard authorized.
type authorizedPrincipalKey struct{}

// withAuthorizedPrincipal records the principal a guard authorized r as.
func withAuthorizedPrincipal(r *http.Request, p principal) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), authorizedPrincipalKey{}, p))
}

// authorizedPrincipal is the principal the route guard authorized r as. The
// audit log and key issuance name it, not a fresh lookup: by the time a
// handler has run, the key may be revoked, as a key revoking itself is.
func (h *Handler) authorizedPrincipal(r *http.Request) principal {
	if p, ok := r.Context().Value(authorizedPrincipalKey{}).(principal); ok {
		return p
	}
	return h.restPrincipal(r)
}

// loginPrincipal is the principal of a request's login token, or the
// anonymous one.
func (h *Handler) loginPrincipal(r *http.Request) principal {
	if claims := h.jwt.Claims(bearerToken(r)); claims != nil {
		role := roleViewer
		if claims.Role == roleAdmin {
			role = roleAdmin
		}
		return principal{role: role, subject: "login:" + claims.Subject}
	}
	if h.setting.Auth.Mode == "public" {
		return principal{role: roleViewer, subject: "anonymous"}
	}
	return principal{role: roleNone, subject: "anonymous"}
}

// apiKeyPrincipal returns the principal of the API key the request carries,
// in X-API-Key or as a bearer token: a configured key or an active managed
// one.
func (h *Handler) apiKeyPrincipal(r *http.Request) (principal, bool) {
	key := r.Header.Get(apiKeyHeader)
	if key == "" {
		key = bearerToken(r)
	}
	if key == "" {
		return principal{}, false
	}
	if i := keyIndex(key, h.setting.API.AdminKeys); i >= 0 {
		return principal{role: roleAdmin, subject: fmt.Sprintf("config:admin#%d", i+1)}, true
	}
	if i := keyIndex(key, h.setting.API.ViewerKeys); i >= 0 {
		return principal{role: roleViewer, subject: fmt.Sprintf("config:viewer#%d", i+1)}, true
	}
	if h.apiKeys == nil {
		return principal{}, false
	}
	record, ok := h.apiKeys.lookup(r.Context(), key)
	if !ok {
		return principal{}, false
	}
	return principal{role: record.Role, subject: "key:" + record.Name, keyID: record.ID, tools: record.Tools, expiresAt: record.ExpiresAt}, true
}

// keyIndex compares key with every listed key in constant time, so the
// response time does not reveal how much of a key matched or which one, and
// returns the index of the match or -1.
func keyIndex(key string, keys []string) int {
	index := -1
	for i, listed := range keys {
		if subtle.ConstantTimeCompare([]byte(key), []byte(listed)) == 1 {
			index = i
		}
	}
	return index
}

// rateKey names the caller a rate limit applies to: the credential's
// subject, or the client address of an anonymous request.
func (p principal) rateKey(r *http.Request) string {
	if p.subject != "anonymous" {
		return p.subject
	}
	return "ip:" + clientHost(r)
}

// roleAllows reports whether a request acting with role may use a route that
// requires the role required.
func roleAllows(role, required string) bool {
	switch required {
	case roleAdmin:
		return role == roleAdmin
	default:
		return role != roleNone
	}
}
