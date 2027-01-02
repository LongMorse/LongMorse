package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/auth"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/store"
)

type settingsPutRequest struct {
	Settings json.RawMessage `json:"settings"`
}

type threadPutRequest struct {
	Payload json.RawMessage `json:"payload"`
}

type threadDTO struct {
	ID        string          `json:"id"`
	Revision  int64           `json:"revision"`
	UpdatedAt string          `json:"updatedAt"`
	Payload   json.RawMessage `json:"payload"`
}

type serverThreadDTO struct {
	ID        string          `json:"id"`
	Revision  int64           `json:"revision"`
	Deleted   bool            `json:"deleted"`
	UpdatedAt string          `json:"updatedAt"`
	Payload   json.RawMessage `json:"payload"`
}

func (s *Server) requireSyncAuth(w http.ResponseWriter, r *http.Request) (store.SessionPrincipal, error) {
	principal, ok, _, err := s.sessionMgr.AuthenticateRequest(r.Context(), w, r)
	if err != nil {
		return store.SessionPrincipal{}, err
	}
	if !ok {
		return store.SessionPrincipal{}, apperr.Unauthorized("unauthorized", "authentication required")
	}
	if allowed, retry := s.syncUserLimiter.Allow(principal.UserID); !allowed {
		return store.SessionPrincipal{}, apperr.RateLimited(retry, "sync rate limit exceeded")
	}
	return principal, nil
}

func (s *Server) handleGetSettings(w http.ResponseWriter, r *http.Request) error {
	principal, err := s.requireSyncAuth(w, r)
	if err != nil {
		return err
	}
	rec, err := s.syncStore.GetSettings(r.Context(), principal.UserID)
	if err != nil {
		return err
	}
	if rec.Revision == 0 {
		return writeJSON(w, http.StatusOK, map[string]any{
			"revision": 0,
			"settings": nil,
		})
	}
	etag := revETag(rec.Revision)
	if matchesETag(r.Header.Get("If-None-Match"), etag) {
		w.Header().Set("ETag", etag)
		w.WriteHeader(http.StatusNotModified)
		return nil
	}
	w.Header().Set("ETag", etag)
	return writeJSON(w, http.StatusOK, map[string]any{
		"revision": rec.Revision,
		"settings": rec.PayloadJSON,
	})
}

func (s *Server) handlePutSettings(w http.ResponseWriter, r *http.Request) error {
	if err := auth.CheckCSRF(r); err != nil {
		return err
	}
	principal, err := s.requireSyncAuth(w, r)
	if err != nil {
		return err
	}

	var req settingsPutRequest
	if err := decodeJSONBody(w, r, config.MaxSettingsBodyBytes, &req); err != nil {
		return err
	}
	if !isJSONObject(req.Settings) {
		return apperr.InvalidInput("invalid_settings", "settings must be a JSON object")
	}

	rec, err := s.syncStore.PutSettings(r.Context(), principal.UserID, req.Settings, s.now().UTC())
	if err != nil {
		return err
	}
	w.Header().Set("ETag", revETag(rec.Revision))
	return writeJSON(w, http.StatusOK, map[string]any{
		"revision": rec.Revision,
		"settings": rec.PayloadJSON,
	})
}

func (s *Server) handleListThreads(w http.ResponseWriter, r *http.Request) error {
	principal, err := s.requireSyncAuth(w, r)
	if err != nil {
		return err
	}
	records, err := s.syncStore.ListActiveThreads(r.Context(), principal.UserID)
	if err != nil {
		return err
	}
	out := make([]threadDTO, 0, len(records))
	for _, rec := range records {
		out = append(out, toThreadDTO(rec))
	}
	return writeJSON(w, http.StatusOK, map[string]any{
		"threads":          out,
		"maxActiveThreads": s.maxActiveThreads,
	})
}

func (s *Server) handleGetThread(w http.ResponseWriter, r *http.Request) error {
	principal, err := s.requireSyncAuth(w, r)
	if err != nil {
		return err
	}
	threadID := r.PathValue("id")
	if threadID == "" {
		return apperr.InvalidInput("invalid_thread_id", "thread id is required")
	}
	rec, err := s.syncStore.GetThread(r.Context(), principal.UserID, threadID)
	if err != nil {
		return err
	}
	w.Header().Set("ETag", revETag(rec.Revision))
	return writeJSON(w, http.StatusOK, toThreadDTO(rec))
}

func (s *Server) handlePutThread(w http.ResponseWriter, r *http.Request) error {
	if err := auth.CheckCSRF(r); err != nil {
		return err
	}
	principal, err := s.requireSyncAuth(w, r)
	if err != nil {
		return err
	}
	threadID := r.PathValue("id")
	if threadID == "" {
		return apperr.InvalidInput("invalid_thread_id", "thread id is required")
	}
	expectedRev, ok, err := parseRevIfMatch(r.Header.Get("If-Match"))
	if err != nil || !ok {
		return apperr.InvalidInput("invalid_if_match", `If-Match header must be "rev-<N>"`)
	}

	var req threadPutRequest
	if err := decodeJSONBody(w, r, config.MaxThreadBodyBytes, &req); err != nil {
		return err
	}
	if !isJSONObject(req.Payload) {
		return apperr.InvalidInput("invalid_thread_payload", "payload must be a JSON object")
	}

	res, err := s.syncStore.PutThread(
		r.Context(),
		principal.UserID,
		threadID,
		expectedRev,
		req.Payload,
		s.maxActiveThreads,
		config.MaxTotalThreadRowsPerUser,
		s.now().UTC(),
	)
	if err != nil {
		return err
	}
	if res.Conflict != nil {
		w.Header().Set("ETag", revETag(res.Conflict.Revision))
		return apperr.PreconditionFailed("Thread revision conflict.", toServerThreadDTO(*res.Conflict))
	}
	if res.CrossedQuotaAlert && s.logger != nil {
		s.logger.Alert("thread_quota_80", principal.UserID, "user reached 80% of active thread quota", config.QuotaAlertCooldown, "maxActiveThreads", s.maxActiveThreads)
	}

	w.Header().Set("ETag", revETag(res.Record.Revision))
	return writeJSON(w, http.StatusOK, toThreadDTO(res.Record))
}

func (s *Server) handleDeleteThread(w http.ResponseWriter, r *http.Request) error {
	if err := auth.CheckCSRF(r); err != nil {
		return err
	}
	principal, err := s.requireSyncAuth(w, r)
	if err != nil {
		return err
	}
	threadID := r.PathValue("id")
	if threadID == "" {
		return apperr.InvalidInput("invalid_thread_id", "thread id is required")
	}

	var expectedPtr *int64
	if rawIfMatch := strings.TrimSpace(r.Header.Get("If-Match")); rawIfMatch != "" {
		rev, ok, parseErr := parseRevIfMatch(rawIfMatch)
		if parseErr != nil || !ok {
			return apperr.InvalidInput("invalid_if_match", `If-Match header must be "rev-<N>"`)
		}
		expectedPtr = &rev
	}

	res, err := s.syncStore.DeleteThread(r.Context(), principal.UserID, threadID, expectedPtr, s.now().UTC())
	if err != nil {
		return err
	}
	if res.Conflict != nil {
		w.Header().Set("ETag", revETag(res.Conflict.Revision))
		return apperr.PreconditionFailed("Thread revision conflict.", toServerThreadDTO(*res.Conflict))
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func revETag(rev int64) string {
	return fmt.Sprintf(`"rev-%d"`, rev)
}

func parseRevIfMatch(raw string) (int64, bool, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, false, nil
	}
	unquoted := strings.Trim(trimmed, `"`)
	if !strings.HasPrefix(unquoted, "rev-") {
		return 0, false, fmt.Errorf("missing rev- prefix")
	}
	n, err := strconv.ParseInt(strings.TrimPrefix(unquoted, "rev-"), 10, 64)
	if err != nil || n < 0 {
		return 0, false, fmt.Errorf("invalid revision")
	}
	return n, true, nil
}

func matchesETag(headerVal, etag string) bool {
	if headerVal == "" {
		return false
	}
	for _, candidate := range strings.Split(headerVal, ",") {
		c := strings.TrimSpace(candidate)
		if c == "*" || c == etag {
			return true
		}
	}
	return false
}

func isJSONObject(raw json.RawMessage) bool {
	trimmed := strings.TrimSpace(string(raw))
	return strings.HasPrefix(trimmed, "{") && strings.HasSuffix(trimmed, "}")
}

func toThreadDTO(rec store.ThreadRecord) threadDTO {
	payload := rec.PayloadJSON
	if len(payload) == 0 {
		payload = json.RawMessage(`{}`)
	}
	return threadDTO{
		ID:        rec.ID,
		Revision:  rec.Revision,
		UpdatedAt: rec.UpdatedAt.UTC().Format(time.RFC3339Nano),
		Payload:   payload,
	}
}

func toServerThreadDTO(rec store.ThreadRecord) serverThreadDTO {
	payload := rec.PayloadJSON
	if len(payload) == 0 {
		payload = json.RawMessage(`{}`)
	}
	return serverThreadDTO{
		ID:        rec.ID,
		Revision:  rec.Revision,
		Deleted:   rec.Deleted(),
		UpdatedAt: rec.UpdatedAt.UTC().Format(time.RFC3339Nano),
		Payload:   payload,
	}
}
