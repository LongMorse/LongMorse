package obs

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestParseAlertsConfig(t *testing.T) {
	// Disabled config needs no pushover settings.
	disabled, err := ParseAlertsConfig([]byte(`{"enabled":false}`))
	if err != nil || disabled.Enabled {
		t.Fatalf("disabled config = (%+v, %v), want Enabled=false nil", disabled, err)
	}

	// Enabled config validates templates, level, priority, and credentials.
	valid, err := ParseAlertsConfig([]byte(`{
		"enabled": true,
		"minLevel": "warn",
		"alertsOnly": true,
		"titleTemplate": "[{{.Level}}] {{.AlertEvent}}",
		"messageTemplate": "{{.Message}} host={{index .Attrs \"host\"}}",
		"pushover": {
			"appToken": "app-tok",
			"userKey": "user-key",
			"priority": 1,
			"sound": "pushover"
		}
	}`))
	if err != nil {
		t.Fatalf("valid config failed: %v", err)
	}
	if valid.AppToken.String() != "[REDACTED]" || valid.UserKey.String() != "[REDACTED]" {
		t.Fatalf("pushover secrets must be redacted")
	}
	title, msg, err := valid.Render(AlertEvent{
		Level:      "WARN",
		Message:    "disk low",
		AlertEvent: "disk_space",
		Attrs:      map[string]any{"host": "lm-1"},
	})
	if err != nil || title != "[WARN] disk_space" || msg != "disk low host=lm-1" {
		t.Fatalf("Render = (%q, %q, %v)", title, msg, err)
	}

	invalidCases := []string{
		`{`,
		`{"enabled":true}`,
		`{"enabled":true,"minLevel":"debug","pushover":{"appToken":"a","userKey":"u"}}`,
		`{"enabled":true,"titleTemplate":"{{.Bad","pushover":{"appToken":"a","userKey":"u"}}`,
		`{"enabled":true,"messageTemplate":"{{.Bad","pushover":{"appToken":"a","userKey":"u"}}`,
		`{"enabled":true,"pushover":{"appToken":"","userKey":"u"}}`,
		`{"enabled":true,"pushover":{"appToken":"a","userKey":"u","priority":2}}`,
	}
	for i, raw := range invalidCases {
		if _, err := ParseAlertsConfig([]byte(raw)); err == nil {
			t.Errorf("case %d: expected error for %s", i, raw)
		}
	}
}

func TestPushoverNotifierFilteringAndDelivery(t *testing.T) {
	var (
		mu       sync.Mutex
		received []url.Values
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			t.Errorf("ParseForm: %v", err)
		}
		mu.Lock()
		received = append(received, r.PostForm)
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	cfg, err := ParseAlertsConfig([]byte(`{
		"enabled": true,
		"minLevel": "warn",
		"titleTemplate": "LM {{.Level}}",
		"messageTemplate": "{{.Message}} ip={{index .Attrs \"ip\"}}",
		"pushover": {
			"appToken": "secret-app-token",
			"userKey": "secret-user-key",
			"endpoint": "` + srv.URL + `",
			"priority": -1,
			"sound": "intermission"
		}
	}`))
	if err != nil {
		t.Fatalf("ParseAlertsConfig: %v", err)
	}

	var logBuf, errBuf bytes.Buffer
	notifier := NewPushoverNotifier(cfg, &errBuf)
	logger := NewLogger(&logBuf).WithNotifier(notifier).WithClock(func() time.Time {
		return time.Date(2026, 12, 24, 2, 0, 0, 0, time.UTC)
	})

	logger.Info("ignored info", "ip", "1.2.3.4")
	logger.Warn("something warned", "ip", "5.6.7.8")
	logger.Alert("auth_rate_limit_hit", "register", "rate limit hit", time.Hour, "ip", "9.9.9.9")
	notifier.Close()

	if errBuf.Len() != 0 {
		t.Fatalf("unexpected notifier stderr output: %s", errBuf.String())
	}
	if strings.Contains(logBuf.String(), "secret-app-token") || strings.Contains(logBuf.String(), "secret-user-key") {
		t.Fatalf("logs leaked pushover secrets: %s", logBuf.String())
	}

	mu.Lock()
	defer mu.Unlock()
	if len(received) != 2 {
		t.Fatalf("expected 2 Pushover messages (warn + alert error), got %d: %+v", len(received), received)
	}
	if received[0].Get("title") != "LM WARN" || received[0].Get("message") != "something warned ip=5.6.7.8" {
		t.Fatalf("unexpected warn payload: %+v", received[0])
	}
	if received[0].Get("token") != "secret-app-token" || received[0].Get("user") != "secret-user-key" {
		t.Fatalf("missing pushover credentials: %+v", received[0])
	}
	if received[0].Get("priority") != "-1" || received[0].Get("sound") != "intermission" {
		t.Fatalf("missing priority/sound: %+v", received[0])
	}
	if received[1].Get("title") != "LM ERROR" || !strings.Contains(received[1].Get("message"), "rate limit hit ip=9.9.9.9") {
		t.Fatalf("unexpected alert payload: %+v", received[1])
	}
}

func TestPushoverNotifierAlertsOnlyAndHTTPError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()

	cfg, err := ParseAlertsConfig([]byte(`{
		"enabled": true,
		"minLevel": "error",
		"alertsOnly": true,
		"pushover": {
			"appToken": "app",
			"userKey": "user",
			"endpoint": "` + srv.URL + `"
		}
	}`))
	if err != nil {
		t.Fatalf("ParseAlertsConfig: %v", err)
	}

	var errBuf bytes.Buffer
	notifier := NewPushoverNotifier(cfg, &errBuf)
	logger := NewLogger(&bytes.Buffer{}).WithNotifier(notifier)
	logger.Error("regular error ignored")
	logger.Alert("sighup_reload_failed", "plugins.json", "reload failed", 0)
	notifier.Close()

	if !strings.Contains(errBuf.String(), "HTTP 500") {
		t.Fatalf("expected HTTP 500 diagnostic on stderr, got %q", errBuf.String())
	}
}
