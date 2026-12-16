package auth

import (
	"math"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"
)

const (
	secondsPerMinute  = 60.0
	maxTrackedBuckets = 10000
	staleBucketAge    = 15 * time.Minute
)

type tokenBucket struct {
	tokens   float64
	lastSeen time.Time
}

// Limiter is an in-memory per-key token-bucket rate limiter.
type Limiter struct {
	mu      sync.Mutex
	rate    float64 // tokens per second
	burst   float64
	now     func() time.Time
	buckets map[string]*tokenBucket
}

// NewLimiter creates a token-bucket rate limiter allowing perMinute refill with burst capacity.
func NewLimiter(perMinute, burst int) *Limiter {
	if perMinute <= 0 {
		perMinute = 1
	}
	if burst <= 0 {
		burst = 1
	}
	return &Limiter{
		rate:    float64(perMinute) / secondsPerMinute,
		burst:   float64(burst),
		now:     time.Now,
		buckets: make(map[string]*tokenBucket),
	}
}

// WithClock overrides the clock used for token refill calculations (useful in tests).
func (l *Limiter) WithClock(fn func() time.Time) *Limiter {
	if fn != nil {
		l.now = fn
	}
	return l
}

// Allow checks whether key may consume one token, returning (allowed, retryAfterSeconds).
func (l *Limiter) Allow(key string) (bool, int) {
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()

	if len(l.buckets) >= maxTrackedBuckets {
		l.pruneStaleLocked(now)
	}

	b, ok := l.buckets[key]
	if !ok {
		b = &tokenBucket{tokens: l.burst, lastSeen: now}
		l.buckets[key] = b
	} else {
		elapsed := now.Sub(b.lastSeen).Seconds()
		if elapsed > 0 {
			b.tokens = math.Min(l.burst, b.tokens+elapsed*l.rate)
			b.lastSeen = now
		}
	}

	if b.tokens >= 1.0 {
		b.tokens -= 1.0
		return true, 0
	}

	deficit := 1.0 - b.tokens
	retryAfter := int(math.Ceil(deficit / l.rate))
	if retryAfter < 1 {
		retryAfter = 1
	}
	return false, retryAfter
}

func (l *Limiter) pruneStaleLocked(now time.Time) {
	cutoff := now.Add(-staleBucketAge)
	for k, b := range l.buckets {
		if b.lastSeen.Before(cutoff) {
			delete(l.buckets, k)
		}
	}
}

// ClientIP extracts the client IP from RemoteAddr, honoring X-Forwarded-For only
// when RemoteAddr belongs to trustedProxies.
func ClientIP(r *http.Request, trustedProxies []netip.Prefix) string {
	remoteAddr := extractAddr(r.RemoteAddr)
	if !remoteAddr.IsValid() {
		return r.RemoteAddr
	}
	if !isTrustedProxy(remoteAddr, trustedProxies) {
		return remoteAddr.String()
	}

	xff := strings.Join(r.Header.Values("X-Forwarded-For"), ",")
	if xff == "" {
		return remoteAddr.String()
	}
	parts := strings.Split(xff, ",")
	for i := len(parts) - 1; i >= 0; i-- {
		addr, err := netip.ParseAddr(strings.TrimSpace(parts[i]))
		if err != nil {
			continue
		}
		if !isTrustedProxy(addr, trustedProxies) {
			return addr.String()
		}
	}
	// If all XFF hops are trusted, fall back to leftmost valid IP or remoteAddr.
	for _, part := range parts {
		if addr, err := netip.ParseAddr(strings.TrimSpace(part)); err == nil {
			return addr.String()
		}
	}
	return remoteAddr.String()
}

func extractAddr(raw string) netip.Addr {
	host := raw
	if h, _, err := net.SplitHostPort(raw); err == nil {
		host = h
	}
	addr, err := netip.ParseAddr(strings.TrimSpace(host))
	if err != nil {
		return netip.Addr{}
	}
	return addr.Unmap()
}

func isTrustedProxy(addr netip.Addr, trusted []netip.Prefix) bool {
	for _, p := range trusted {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}
