package server

import (
	"net/http"
	"testing"
	"time"

	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRateLimiterBudgets(t *testing.T) {
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	l := newRateLimiter(APIRateLimit{PerMinute: 3, ExpensivePerMinute: 1}, func() time.Time { return now })

	ok, _ := l.allow("a", true)
	assert.True(t, ok)
	ok, wait := l.allow("a", true)
	assert.False(t, ok, "the expensive budget is spent")
	assert.Equal(t, time.Minute, wait)
	// The refused expensive call did not use the general budget.
	for range 2 {
		ok, _ = l.allow("a", false)
		assert.True(t, ok)
	}
	ok, wait = l.allow("a", false)
	assert.False(t, ok)
	assert.Equal(t, 20*time.Second, wait)
	ok, _ = l.allow("b", false)
	assert.True(t, ok, "callers have their own budgets")

	now = now.Add(20 * time.Second)
	ok, _ = l.allow("a", false)
	assert.True(t, ok, "the budget refills")

	// Idle callers are forgotten on the next sweep.
	now = now.Add(rateIdleAfter)
	ok, _ = l.allow("c", false)
	assert.True(t, ok)
	assert.Len(t, l.callers, 1)

	unlimited := newRateLimiter(APIRateLimit{PerMinute: 0, ExpensivePerMinute: 1}, func() time.Time { return now })
	for range 5 {
		ok, _ = unlimited.allow("a", false)
		assert.True(t, ok, "0 turns a budget off")
	}

	assert.Equal(t, 1, retryAfterSeconds(time.Millisecond))
	assert.Equal(t, 20, retryAfterSeconds(20*time.Second))
}

func TestAgentCallsAreRateLimited(t *testing.T) {
	a := newAgentHarness(t, "public")
	a.seedArchive()
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	a.h.rateLimiter = newRateLimiter(APIRateLimit{PerMinute: 2}, func() time.Time { return now })

	for range 2 {
		status, _ := a.call("whoami", "", nil)
		require.Equal(t, http.StatusOK, status)
	}
	rec := a.serve(http.MethodPost, "/ocap"+agentBasePath+"/tools/whoami", "", "{}")
	require.Equal(t, http.StatusTooManyRequests, rec.Code)
	assert.Equal(t, "30", rec.Header().Get("Retry-After"))
	env := decodeEnvelope(t, rec)
	assert.Equal(t, "rate_limited", env.Error.Code)
	assert.Equal(t, 30, env.Error.RetryAfterSeconds)
	assert.Equal(t, "anonymous is over its call budget", env.Error.Message)

	status, _ := a.call("whoami", testViewerKey, nil)
	assert.Equal(t, http.StatusOK, status, "a key has its own budget")
	assert.Len(t, a.h.rateLimiter.callers, 2)
}

func TestRegisterAgentAPIStartsTheRateLimiter(t *testing.T) {
	a := newAgentHarness(t, "public")
	assert.Nil(t, a.h.rateLimiter, "no budget configured")
	limited := &Handler{setting: Setting{API: APIConfig{RateLimit: APIRateLimit{ExpensivePerMinute: 1}}}}
	limited.registerAgentAPI(fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithSecurity(OpenAPISecuritySchemes)))
	require.NotNil(t, limited.rateLimiter)
}
