package server

import (
	"math"
	"sync"
	"time"

	"golang.org/x/time/rate"
)

// rateIdleAfter is how long a caller's buckets are kept unused. Buckets refill
// within a minute, so a caller idle this long starts over with full ones.
const rateIdleAfter = 2 * time.Minute

// rateLimiter gives each caller a budget of agent API calls per minute, and a
// smaller one for the calls that read a whole recording.
type rateLimiter struct {
	perMinute, expensivePerMinute int
	now                           func() time.Time

	mu        sync.Mutex
	callers   map[string]*callerBudget
	lastSweep time.Time
}

type callerBudget struct {
	all, expensive *rate.Limiter
	seen           time.Time
}

func newRateLimiter(limits APIRateLimit, now func() time.Time) *rateLimiter {
	return &rateLimiter{perMinute: limits.PerMinute, expensivePerMinute: limits.ExpensivePerMinute,
		now: now, callers: map[string]*callerBudget{}}
}

func perMinuteLimiter(n int) *rate.Limiter {
	if n <= 0 {
		return nil
	}
	return rate.NewLimiter(rate.Limit(float64(n)/60), n)
}

// allow takes one call from caller's budget, and one from its expensive
// budget when expensive is set. When either is spent it takes nothing and
// returns how long until the call would be allowed.
func (l *rateLimiter) allow(caller string, expensive bool) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	l.sweep(now)
	budget := l.callers[caller]
	if budget == nil {
		budget = &callerBudget{all: perMinuteLimiter(l.perMinute), expensive: perMinuteLimiter(l.expensivePerMinute)}
		l.callers[caller] = budget
	}
	budget.seen = now
	var taken []*rate.Reservation
	limiters := []*rate.Limiter{budget.all}
	if expensive {
		limiters = append(limiters, budget.expensive)
	}
	for _, limiter := range limiters {
		if limiter == nil {
			continue
		}
		reservation := limiter.ReserveN(now, 1)
		if delay := reservation.DelayFrom(now); delay > 0 {
			reservation.CancelAt(now)
			for _, r := range taken {
				r.CancelAt(now)
			}
			return false, delay
		}
		taken = append(taken, reservation)
	}
	return true, 0
}

// sweep forgets callers idle long enough to have full buckets again, at most
// once a minute. Caller holds l.mu.
func (l *rateLimiter) sweep(now time.Time) {
	if now.Sub(l.lastSweep) < time.Minute {
		return
	}
	l.lastSweep = now
	for caller, budget := range l.callers {
		if now.Sub(budget.seen) >= rateIdleAfter {
			delete(l.callers, caller)
		}
	}
}

// retryAfterSeconds rounds a wait up to whole seconds for Retry-After.
func retryAfterSeconds(wait time.Duration) int {
	return int(math.Ceil(wait.Seconds()))
}
