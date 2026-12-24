package obs

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"text/template"
	"time"

	"github.com/LongMorse/LongMorse/internal/secret"
)

const (
	// DefaultPushoverEndpoint is the Pushover Messages API URL.
	DefaultPushoverEndpoint = "https://api.pushover.net/1/messages.json"
	defaultAlertTitleTmpl   = "LongMorse [{{.Level}}]"
	defaultAlertMessageTmpl = `{{.Message}}{{if .AlertEvent}} ({{.AlertEvent}}: {{.AlertSubject}}){{end}}{{with index .Attrs "error"}}: {{.}}{{end}}{{with index .Attrs "ip"}} [ip={{.}}]{{end}}`
	alertQueueSize          = 32
	alertSendTimeout        = 5 * time.Second
)

// AlertEvent is the data passed to Go text/template alert formatters.
type AlertEvent struct {
	Time         time.Time
	Level        string
	Message      string
	Alert        bool
	AlertEvent   string
	AlertSubject string
	Attrs        map[string]any
}

// Notifier receives structured log events for optional asynchronous delivery.
type Notifier interface {
	Notify(ev AlertEvent)
}

// AlertsConfig configures optional push alerting loaded from LONGMORSE_ALERTS_FILE.
type AlertsConfig struct {
	Enabled         bool            `json:"enabled"`
	MinLevel        string          `json:"minLevel"`
	AlertsOnly      bool            `json:"alertsOnly"`
	TitleTemplate   string          `json:"titleTemplate"`
	MessageTemplate string          `json:"messageTemplate"`
	Pushover        *PushoverConfig `json:"pushover,omitempty"`
}

// PushoverConfig configures Pushover API delivery.
type PushoverConfig struct {
	AppToken string `json:"appToken"`
	UserKey  string `json:"userKey"`
	Endpoint string `json:"endpoint,omitempty"`
	Priority int    `json:"priority,omitempty"`
	Sound    string `json:"sound,omitempty"`
}

// CompiledAlertsConfig holds validated configuration, parsed templates, and redacted secrets.
type CompiledAlertsConfig struct {
	Enabled     bool
	MinLevel    slog.Level
	AlertsOnly  bool
	TitleTmpl   *template.Template
	MessageTmpl *template.Template
	AppToken    secret.String
	UserKey     secret.String
	Endpoint    string
	Priority    int
	Sound       string
}

// LoadAlertsConfig reads and validates an alerts JSON config file.
func LoadAlertsConfig(path string) (CompiledAlertsConfig, error) {
	raw, err := os.ReadFile(path) //nolint:gosec // operator-configured path
	if err != nil {
		return CompiledAlertsConfig{}, fmt.Errorf("read alerts config: %w", err)
	}
	return ParseAlertsConfig(raw)
}

// ParseAlertsConfig parses and validates alerts JSON configuration bytes.
func ParseAlertsConfig(raw []byte) (CompiledAlertsConfig, error) {
	var cfg AlertsConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return CompiledAlertsConfig{}, fmt.Errorf("parse alerts config JSON: %w", err)
	}
	if !cfg.Enabled {
		return CompiledAlertsConfig{Enabled: false}, nil
	}
	minLevel, err := parseAlertLevel(cfg.MinLevel)
	if err != nil {
		return CompiledAlertsConfig{}, err
	}
	titleStr := cfg.TitleTemplate
	if strings.TrimSpace(titleStr) == "" {
		titleStr = defaultAlertTitleTmpl
	}
	msgStr := cfg.MessageTemplate
	if strings.TrimSpace(msgStr) == "" {
		msgStr = defaultAlertMessageTmpl
	}
	titleTmpl, err := template.New("title").Parse(titleStr)
	if err != nil {
		return CompiledAlertsConfig{}, fmt.Errorf("parse titleTemplate: %w", err)
	}
	msgTmpl, err := template.New("message").Parse(msgStr)
	if err != nil {
		return CompiledAlertsConfig{}, fmt.Errorf("parse messageTemplate: %w", err)
	}
	if cfg.Pushover == nil {
		return CompiledAlertsConfig{}, fmt.Errorf("alerts enabled but no pushover target configured")
	}
	if strings.TrimSpace(cfg.Pushover.AppToken) == "" || strings.TrimSpace(cfg.Pushover.UserKey) == "" {
		return CompiledAlertsConfig{}, fmt.Errorf("pushover.appToken and pushover.userKey are required when enabled")
	}
	if cfg.Pushover.Priority < -2 || cfg.Pushover.Priority > 1 {
		return CompiledAlertsConfig{}, fmt.Errorf("pushover.priority must be between -2 and 1")
	}
	endpoint := strings.TrimSpace(cfg.Pushover.Endpoint)
	if endpoint == "" {
		endpoint = DefaultPushoverEndpoint
	}
	return CompiledAlertsConfig{
		Enabled:     true,
		MinLevel:    minLevel,
		AlertsOnly:  cfg.AlertsOnly,
		TitleTmpl:   titleTmpl,
		MessageTmpl: msgTmpl,
		AppToken:    secret.New(strings.TrimSpace(cfg.Pushover.AppToken)),
		UserKey:     secret.New(strings.TrimSpace(cfg.Pushover.UserKey)),
		Endpoint:    endpoint,
		Priority:    cfg.Pushover.Priority,
		Sound:       strings.TrimSpace(cfg.Pushover.Sound),
	}, nil
}

func parseAlertLevel(raw string) (slog.Level, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "error":
		return slog.LevelError, nil
	case "warn", "warning":
		return slog.LevelWarn, nil
	case "info":
		return slog.LevelInfo, nil
	default:
		return 0, fmt.Errorf("unsupported minLevel %q (use info, warn, or error)", raw)
	}
}

// Render executes the compiled title and message templates against ev.
func (c CompiledAlertsConfig) Render(ev AlertEvent) (title, message string, err error) {
	var tb, mb bytes.Buffer
	if err := c.TitleTmpl.Execute(&tb, ev); err != nil {
		return "", "", fmt.Errorf("render titleTemplate: %w", err)
	}
	if err := c.MessageTmpl.Execute(&mb, ev); err != nil {
		return "", "", fmt.Errorf("render messageTemplate: %w", err)
	}
	return strings.TrimSpace(tb.String()), strings.TrimSpace(mb.String()), nil
}

// PushoverNotifier asynchronously formats and posts matching logs to Pushover.
type PushoverNotifier struct {
	cfg    CompiledAlertsConfig
	client *http.Client
	errOut io.Writer
	queue  chan AlertEvent
	wg     sync.WaitGroup
	once   sync.Once
}

// NewPushoverNotifier starts a background worker delivering matching log events to Pushover.
func NewPushoverNotifier(cfg CompiledAlertsConfig, errOut io.Writer) *PushoverNotifier {
	if errOut == nil {
		errOut = os.Stderr
	}
	n := &PushoverNotifier{
		cfg:    cfg,
		client: &http.Client{Timeout: alertSendTimeout},
		errOut: errOut,
		queue:  make(chan AlertEvent, alertQueueSize),
	}
	n.wg.Add(1)
	go n.run()
	return n
}

// Notify enqueues ev if it matches the configured level/alert filter.
// It never blocks request handling; excess events are dropped when the queue is full.
func (n *PushoverNotifier) Notify(ev AlertEvent) {
	if !n.cfg.Enabled {
		return
	}
	if parseLevelValue(ev.Level) < n.cfg.MinLevel {
		return
	}
	if n.cfg.AlertsOnly && !ev.Alert {
		return
	}
	select {
	case n.queue <- ev:
	default:
		_, _ = fmt.Fprintln(n.errOut, "pushover alert queue full; dropping event") //nolint:errcheck // best-effort stderr warning
	}
}

// Close drains queued alerts and stops the background worker.
func (n *PushoverNotifier) Close() {
	n.once.Do(func() {
		close(n.queue)
	})
	n.wg.Wait()
}

func (n *PushoverNotifier) run() {
	defer n.wg.Done()
	for ev := range n.queue {
		if err := n.sendOne(ev); err != nil {
			_, _ = fmt.Fprintf(n.errOut, "pushover alert send failed: %v\n", err) //nolint:errcheck // best-effort stderr warning
		}
	}
}

func (n *PushoverNotifier) sendOne(ev AlertEvent) error {
	title, message, err := n.cfg.Render(ev)
	if err != nil {
		return err
	}
	if message == "" {
		message = ev.Message
	}
	form := url.Values{}
	form.Set("token", n.cfg.AppToken.Raw())
	form.Set("user", n.cfg.UserKey.Raw())
	form.Set("message", message)
	if title != "" {
		form.Set("title", title)
	}
	if n.cfg.Priority != 0 {
		form.Set("priority", strconv.Itoa(n.cfg.Priority))
	}
	if n.cfg.Sound != "" {
		form.Set("sound", n.cfg.Sound)
	}
	ctx, cancel := context.WithTimeout(context.Background(), alertSendTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, n.cfg.Endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return fmt.Errorf("build request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := n.client.Do(req)
	if err != nil {
		return fmt.Errorf("post pushover: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()                    //nolint:errcheck // best-effort close
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096)) //nolint:errcheck // drain best-effort
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("pushover returned HTTP %d", resp.StatusCode)
	}
	return nil
}

func parseLevelValue(level string) slog.Level {
	switch strings.ToUpper(level) {
	case "ERROR":
		return slog.LevelError
	case "WARN":
		return slog.LevelWarn
	default:
		return slog.LevelInfo
	}
}

type alertingHandler struct {
	next     slog.Handler
	notifier Notifier
}

func (h *alertingHandler) Enabled(ctx context.Context, lvl slog.Level) bool {
	return h.next.Enabled(ctx, lvl)
}

func (h *alertingHandler) Handle(ctx context.Context, r slog.Record) error {
	err := h.next.Handle(ctx, r)
	if h.notifier != nil {
		h.notifier.Notify(recordToAlertEvent(r))
	}
	return err
}

func recordToAlertEvent(r slog.Record) AlertEvent {
	ev := AlertEvent{
		Time:    r.Time,
		Level:   r.Level.String(),
		Message: r.Message,
		Attrs:   make(map[string]any, r.NumAttrs()),
	}
	r.Attrs(func(a slog.Attr) bool {
		val := a.Value.Resolve().Any()
		ev.Attrs[a.Key] = val
		applyAlertMeta(&ev, a.Key, val)
		return true
	})
	return ev
}

func applyAlertMeta(ev *AlertEvent, key string, val any) {
	switch key {
	case "alert":
		if b, ok := val.(bool); ok {
			ev.Alert = b
		}
	case "alert_event":
		if s, ok := val.(string); ok {
			ev.AlertEvent = s
		}
	case "alert_subject":
		if s, ok := val.(string); ok {
			ev.AlertSubject = s
		}
	}
}

func (h *alertingHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	return &alertingHandler{next: h.next.WithAttrs(attrs), notifier: h.notifier}
}

func (h *alertingHandler) WithGroup(name string) slog.Handler {
	return &alertingHandler{next: h.next.WithGroup(name), notifier: h.notifier}
}
