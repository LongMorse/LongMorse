package tck_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/LongMorse/LongMorse/internal/tck"
)

func mustWriteTCKResp(t *testing.T, w http.ResponseWriter, body []byte) {
	t.Helper()
	if _, err := w.Write(body); err != nil {
		t.Errorf("write mock response: %v", err)
	}
}

func shaHex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func assertCheckStatus(t *testing.T, report tck.Report, name, wantStatus string) {
	t.Helper()
	for _, c := range report.Checks {
		if c.Name == name {
			if c.Status != wantStatus {
				t.Fatalf("check %s status = %q (detail=%q), want %q", name, c.Status, c.Detail, wantStatus)
			}
			return
		}
	}
	t.Fatalf("check %s missing from report: %+v", name, report.Checks)
}

func TestTCKConformantPluginWithWorkerAndCleanup(t *testing.T) {
	workerJS := []byte(`import { helper } from "./helper.js"; export default helper;`)
	helperJS := []byte(`export const helper = 42;`)
	wasmBytes := []byte{0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00}
	workerHash := shaHex(workerJS)

	var deleteCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-LongMorse-User-Id") != "tck-user-1" || r.Header.Get("X-LongMorse-Language") != "en" {
			t.Errorf("missing expected LongMorse headers: %+v", r.Header)
		}
		switch r.URL.Path {
		case "/v1/healthz":
			w.WriteHeader(http.StatusOK)
		case "/v1/manifest":
			if r.Header.Get("If-None-Match") == `"m-v1"` {
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("ETag", `"m-v1"`)
			w.Header().Set("Content-Type", "application/json")
			raw, err := json.Marshal(map[string]any{
				"apiVersion":                   1,
				"id":                           "standard-ebooks",
				"version":                      "0.1.0",
				"displayName":                  "Standard Ebooks",
				"minCoreDocumentSchemaVersion": 1,
				"maxCoreDocumentSchemaVersion": 1,
				"requiresAuthenticatedUser":    true,
				"capabilities": map[string]any{
					"browse": true, "search": true, "localExtensions": []string{".epub"}, "userCleanup": true,
				},
				"clientPlugin": map[string]any{
					"entry":  "/v1/client/worker.js",
					"sha256": workerHash,
					"assets": []string{"/v1/client/worker.js", "/v1/client/helper.js", "/v1/client/parser.wasm"},
				},
			})
			if err != nil {
				t.Errorf("marshal manifest: %v", err)
				return
			}
			mustWriteTCKResp(t, w, raw)
		case "/v1/browse":
			w.Header().Set("Content-Type", "application/json")
			if r.URL.Query().Get("node") == "" {
				mustWriteTCKResp(t, w, []byte(`{"nodes":[{"id":"shelf-1","kind":"group","title":"Fiction","workId":"book-1","workTitle":"Book 1"}]}`))
				return
			}
			mustWriteTCKResp(t, w, []byte(`{"nodes":[{"id":"book-1/ch-1","kind":"unit","title":"Chapter 1","workId":"book-1","workTitle":"Book 1","role":"bodymatter"}]}`))
		case "/v1/search":
			w.Header().Set("Content-Type", "application/json")
			mustWriteTCKResp(t, w, []byte(`{"nodes":[]}`))
		case "/v1/content/book-1/ch-1":
			w.Header().Set("Content-Type", "application/epub+zip")
			mustWriteTCKResp(t, w, []byte("PK-mock-epub-bytes"))
		case "/v1/client/worker.js":
			w.Header().Set("Content-Type", "application/javascript")
			mustWriteTCKResp(t, w, workerJS)
		case "/v1/client/helper.js":
			w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
			mustWriteTCKResp(t, w, helperJS)
		case "/v1/client/parser.wasm":
			w.Header().Set("Content-Type", "application/wasm")
			mustWriteTCKResp(t, w, wasmBytes)
		case "/v1/users/tck-user-1":
			if r.Method != http.MethodDelete {
				http.NotFound(w, r)
				return
			}
			if deleteCalls.Add(1) == 1 {
				w.WriteHeader(http.StatusNoContent)
			} else {
				w.WriteHeader(http.StatusNotFound)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	runner, err := tck.NewRunner(tck.Config{BaseURL: srv.URL + "/"})
	if err != nil {
		t.Fatalf("NewRunner: %v", err)
	}
	report := runner.Run(context.Background())
	if !report.Passed || report.Unreachable {
		t.Fatalf("expected conformant report pass, got %+v", report)
	}
	for _, name := range []string{"healthz", "manifest", "browse", "search", "content", "client_assets", "user_cleanup"} {
		assertCheckStatus(t, report, name, tck.StatusPass)
	}
}

func TestTCKConformantPluginReturningJSONDocument(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/healthz":
			w.WriteHeader(http.StatusOK)
		case "/v1/manifest":
			if r.Header.Get("If-None-Match") == `"doc-1"` {
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("ETag", `"doc-1"`)
			w.Header().Set("Content-Type", "application/json")
			mustWriteTCKResp(t, w, []byte(`{
				"apiVersion": 1,
				"id": "doc-only",
				"version": "1.0.0",
				"displayName": "Doc Only",
				"minCoreDocumentSchemaVersion": 1,
				"maxCoreDocumentSchemaVersion": 1,
				"requiresAuthenticatedUser": false,
				"capabilities": {"browse": true, "search": false, "localExtensions": [], "userCleanup": false}
			}`))
		case "/v1/browse":
			w.Header().Set("Content-Type", "application/json")
			mustWriteTCKResp(t, w, []byte(`{"nodes":[{"id":"u-1","kind":"unit","title":"Unit 1","workId":"w-1","workTitle":"Work 1"}]}`))
		case "/v1/content/u-1":
			w.Header().Set("Content-Type", "application/vnd.longmorse.doc+json")
			mustWriteTCKResp(t, w, []byte(`{
				"schemaVersion": 1,
				"pluginId": "doc-only",
				"unitId": "u-1",
				"parserVersion": 1,
				"language": "en",
				"title": "Unit 1",
				"role": "bodymatter",
				"blocks": [{"blockId": "b-1", "kind": "prose", "runs": [{"kind": "text", "text": "CQ CQ"}]}],
				"warnings": []
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	runner, err := tck.NewRunner(tck.Config{BaseURL: srv.URL})
	if err != nil {
		t.Fatalf("NewRunner: %v", err)
	}
	report := runner.Run(context.Background())
	if !report.Passed {
		t.Fatalf("expected pass, got %+v", report)
	}
	assertCheckStatus(t, report, "content", tck.StatusPass)
	assertCheckStatus(t, report, "outline", tck.StatusSkip)
	assertCheckStatus(t, report, "search", tck.StatusSkip)
	assertCheckStatus(t, report, "client_assets", tck.StatusSkip)
	assertCheckStatus(t, report, "user_cleanup", tck.StatusSkip)
}

func TestTCKWorkOutlineConformanceAndFailures(t *testing.T) {
	t.Run("conformant workOutline plugin passes with unique nodeIds", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/healthz":
				w.WriteHeader(http.StatusOK)
			case "/v1/manifest":
				if r.Header.Get("If-None-Match") == `"wo-1"` {
					w.WriteHeader(http.StatusNotModified)
					return
				}
				w.Header().Set("ETag", `"wo-1"`)
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, []byte(`{
					"apiVersion": 1,
					"id": "outline-doc",
					"version": "1.0.0",
					"displayName": "Outline Doc",
					"minCoreDocumentSchemaVersion": 1,
					"maxCoreDocumentSchemaVersion": 1,
					"requiresAuthenticatedUser": false,
					"capabilities": {"browse": true, "search": true, "workOutline": true, "localExtensions": [], "userCleanup": false}
				}`))
			case "/v1/browse":
				w.Header().Set("Content-Type", "application/json")
				if r.URL.Query().Get("node") == "" {
					mustWriteTCKResp(t, w, []byte(`{"nodes":[
						{"id":"ed-a","kind":"group","title":"Edition A","workId":"ed-a","workTitle":"Edition A","libraryEntry":true,"acquisition":"on-demand","canonicalWorkId":"anthology","editionLabel":"Ed A","topBarNavDepth":2},
						{"id":"ed-b","kind":"group","title":"Edition B","workId":"ed-b","workTitle":"Edition B","libraryEntry":true,"acquisition":"on-demand","canonicalWorkId":"anthology","editionLabel":"Ed B","topBarNavDepth":2}
					]}`))
					return
				}
				mustWriteTCKResp(t, w, []byte(`{"nodes":[{"id":"ed-a/part-1/ch-1","kind":"unit","title":"Ch 1","workId":"ed-a","workTitle":"Edition A","workRef":"ed-a","libraryEntry":false,"acquisition":"on-demand","canonicalUnitKey":"part-1/ch-1"}]}`))
			case "/v1/outline/ed-a":
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, []byte(`{
					"workId":"ed-a","workTitle":"Edition A","canonicalWorkId":"anthology","editionLabel":"Ed A","topBarNavDepth":2,
					"nodes":[{"nodeId":"ed-a/part-1","kind":"group","title":"Part 1","children":[{"nodeId":"ed-a/part-1/ch-1","kind":"unit","title":"Ch 1","unitId":"ed-a/part-1/ch-1","canonicalUnitKey":"part-1/ch-1"}]}]
				}`))
			case "/v1/outline/ed-b":
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, []byte(`{
					"workId":"ed-b","workTitle":"Edition B","canonicalWorkId":"anthology","editionLabel":"Ed B","topBarNavDepth":2,
					"nodes":[{"nodeId":"ed-b/part-1","kind":"group","title":"Part 1","children":[{"nodeId":"ed-b/part-1/ch-1","kind":"unit","title":"Ch 1","unitId":"ed-b/part-1/ch-1","canonicalUnitKey":"part-1/ch-1"}]}]
				}`))
			case "/v1/search":
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, []byte(`{"nodes":[]}`))
			case "/v1/content/ed-a/part-1/ch-1":
				w.Header().Set("Content-Type", "application/vnd.longmorse.doc+json")
				mustWriteTCKResp(t, w, []byte(`{
					"schemaVersion":1,"pluginId":"outline-doc","unitId":"ed-a/part-1/ch-1","parserVersion":1,"language":"en","title":"Ch 1","role":"bodymatter",
					"blocks":[{"blockId":"b1","kind":"prose","runs":[{"kind":"text","text":"Hello"}]}],"warnings":[]
				}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		runner, err := tck.NewRunner(tck.Config{BaseURL: srv.URL})
		if err != nil {
			t.Fatalf("NewRunner: %v", err)
		}
		report := runner.Run(context.Background())
		if !report.Passed {
			t.Fatalf("expected pass, got %+v", report)
		}
		assertCheckStatus(t, report, "browse", tck.StatusPass)
		assertCheckStatus(t, report, "outline", tck.StatusPass)
		assertCheckStatus(t, report, "content", tck.StatusPass)
	})

	t.Run("on-demand browse without capabilities.workOutline fails", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/healthz":
				w.WriteHeader(http.StatusOK)
			case "/v1/manifest":
				if r.Header.Get("If-None-Match") == `"m1"` {
					w.WriteHeader(http.StatusNotModified)
					return
				}
				w.Header().Set("ETag", `"m1"`)
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, []byte(`{"apiVersion":1,"id":"no-cap","version":"1.0.0","displayName":"No Cap","minCoreDocumentSchemaVersion":1,"maxCoreDocumentSchemaVersion":1,"requiresAuthenticatedUser":false,"capabilities":{"browse":true,"search":false,"localExtensions":[],"userCleanup":false}}`))
			case "/v1/browse":
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, []byte(`{"nodes":[{"id":"u1","kind":"unit","title":"U1","workId":"w1","workTitle":"W1","acquisition":"on-demand"}]}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		runner, err := tck.NewRunner(tck.Config{BaseURL: srv.URL})
		if err != nil {
			t.Fatalf("NewRunner: %v", err)
		}
		report := runner.Run(context.Background())
		if report.Passed {
			t.Fatal("expected failure when on-demand node lacks capabilities.workOutline")
		}
		assertCheckStatus(t, report, "browse", tck.StatusFail)
	})

	t.Run("duplicate nodeId across outlines fails outline check", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/healthz":
				w.WriteHeader(http.StatusOK)
			case "/v1/manifest":
				if r.Header.Get("If-None-Match") == `"m2"` {
					w.WriteHeader(http.StatusNotModified)
					return
				}
				w.Header().Set("ETag", `"m2"`)
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, []byte(`{"apiVersion":1,"id":"dup-id","version":"1.0.0","displayName":"Dup ID","minCoreDocumentSchemaVersion":1,"maxCoreDocumentSchemaVersion":1,"requiresAuthenticatedUser":false,"capabilities":{"browse":true,"search":false,"workOutline":true,"localExtensions":[],"userCleanup":false}}`))
			case "/v1/browse":
				w.Header().Set("Content-Type", "application/json")
				if r.URL.Query().Get("node") == "" {
					mustWriteTCKResp(t, w, []byte(`{"nodes":[
						{"id":"ed-a","kind":"group","title":"A","workId":"ed-a","workTitle":"A","libraryEntry":true,"acquisition":"on-demand"},
						{"id":"ed-b","kind":"group","title":"B","workId":"ed-b","workTitle":"B","libraryEntry":true,"acquisition":"on-demand"}
					]}`))
					return
				}
				mustWriteTCKResp(t, w, []byte(`{"nodes":[{"id":"ed-a/u1","kind":"unit","title":"U1","workId":"ed-a","workTitle":"A"}]}`))
			case "/v1/outline/ed-a":
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, []byte(`{"workId":"ed-a","workTitle":"A","nodes":[{"nodeId":"shared-node","kind":"unit","title":"U1","unitId":"ed-a/u1"}]}`))
			case "/v1/outline/ed-b":
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, []byte(`{"workId":"ed-b","workTitle":"B","nodes":[{"nodeId":"shared-node","kind":"unit","title":"U1","unitId":"ed-b/u1"}]}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		runner, err := tck.NewRunner(tck.Config{BaseURL: srv.URL})
		if err != nil {
			t.Fatalf("NewRunner: %v", err)
		}
		report := runner.Run(context.Background())
		if report.Passed {
			t.Fatal("expected failure on duplicate CatalogTreeNode.nodeId")
		}
		assertCheckStatus(t, report, "outline", tck.StatusFail)
	})

	t.Run("invalid WorkOutlineResponse schema fails outline check", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/healthz":
				w.WriteHeader(http.StatusOK)
			case "/v1/manifest":
				if r.Header.Get("If-None-Match") == `"m3"` {
					w.WriteHeader(http.StatusNotModified)
					return
				}
				w.Header().Set("ETag", `"m3"`)
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, []byte(`{"apiVersion":1,"id":"bad-outline","version":"1.0.0","displayName":"Bad Outline","minCoreDocumentSchemaVersion":1,"maxCoreDocumentSchemaVersion":1,"requiresAuthenticatedUser":false,"capabilities":{"browse":true,"search":false,"workOutline":true,"localExtensions":[],"userCleanup":false}}`))
			case "/v1/browse":
				w.Header().Set("Content-Type", "application/json")
				if r.URL.Query().Get("node") == "" {
					mustWriteTCKResp(t, w, []byte(`{"nodes":[{"id":"ed-a","kind":"group","title":"A","workId":"ed-a","workTitle":"A","libraryEntry":true,"acquisition":"on-demand"}]}`))
					return
				}
				mustWriteTCKResp(t, w, []byte(`{"nodes":[{"id":"ed-a/u1","kind":"unit","title":"U1","workId":"ed-a","workTitle":"A"}]}`))
			case "/v1/outline/ed-a":
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, []byte(`{"workId":"ed-a","workTitle":"A","nodes":[{"nodeId":"bad-unit","kind":"unit","title":"Missing unitId"}]}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		runner, err := tck.NewRunner(tck.Config{BaseURL: srv.URL})
		if err != nil {
			t.Fatalf("NewRunner: %v", err)
		}
		report := runner.Run(context.Background())
		if report.Passed {
			t.Fatal("expected failure on invalid WorkOutlineResponse schema")
		}
		assertCheckStatus(t, report, "outline", tck.StatusFail)
	})
}

func TestTCKFailureModes(t *testing.T) {
	t.Run("bad manifest, bare npm specifier, Set-Cookie, non-idempotent delete, redirect", func(t *testing.T) {
		badWorker := []byte(`import { parse } from "htmlparser2"; export default parse;`)
		badHash := shaHex(badWorker)
		var delAttempt atomic.Int32

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/healthz":
				w.WriteHeader(http.StatusOK)
			case "/v1/manifest":
				if r.Header.Get("If-None-Match") == `"v1"` {
					w.WriteHeader(http.StatusNotModified)
					return
				}
				w.Header().Set("ETag", `"v1"`)
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, []byte(`{
					"apiVersion": 1,
					"id": "bad-plugin",
					"version": "0.1.0",
					"displayName": "Bad Plugin",
					"minCoreDocumentSchemaVersion": 1,
					"maxCoreDocumentSchemaVersion": 1,
					"requiresAuthenticatedUser": false,
					"capabilities": {"browse": true, "search": true, "localExtensions": [], "userCleanup": true},
					"clientPlugin": {"entry": "/v1/client/worker.js", "sha256": "`+badHash+`", "assets": ["/v1/client/worker.js"]}
				}`))
			case "/v1/browse":
				http.SetCookie(w, &http.Cookie{Name: "leak", Value: "1"})
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, []byte(`{"nodes":[{"id":"u1","kind":"unit","title":"U1","workId":"w1","workTitle":"W1"}]}`))
			case "/v1/search":
				w.Header().Set("Location", "http://127.0.0.1/evil")
				w.WriteHeader(http.StatusFound)
			case "/v1/client/worker.js":
				w.Header().Set("Content-Type", "application/javascript")
				mustWriteTCKResp(t, w, badWorker)
			case "/v1/users/tck-user-1":
				if delAttempt.Add(1) == 1 {
					w.WriteHeader(http.StatusNoContent)
				} else {
					w.WriteHeader(http.StatusInternalServerError)
				}
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		runner, err := tck.NewRunner(tck.Config{BaseURL: srv.URL})
		if err != nil {
			t.Fatalf("NewRunner: %v", err)
		}
		report := runner.Run(context.Background())
		if report.Passed || report.Unreachable {
			t.Fatalf("expected Passed=false, Unreachable=false, got %+v", report)
		}
		assertCheckStatus(t, report, "browse", tck.StatusFail)
		assertCheckStatus(t, report, "search", tck.StatusFail)
		assertCheckStatus(t, report, "client_assets", tck.StatusFail)
		assertCheckStatus(t, report, "user_cleanup", tck.StatusFail)
	})

	t.Run("invalid manifest JSON fails manifest check", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/healthz" {
				w.WriteHeader(http.StatusOK)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			mustWriteTCKResp(t, w, []byte(`{"apiVersion":99}`))
		}))
		defer srv.Close()

		runner, err := tck.NewRunner(tck.Config{BaseURL: srv.URL})
		if err != nil {
			t.Fatalf("NewRunner: %v", err)
		}
		report := runner.Run(context.Background())
		if report.Passed {
			t.Fatal("expected bad manifest failure")
		}
		assertCheckStatus(t, report, "manifest", tck.StatusFail)
	})

	t.Run("timeout fails check without unreachable flag", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			time.Sleep(150 * time.Millisecond)
			w.WriteHeader(http.StatusOK)
		}))
		defer srv.Close()

		runner, err := tck.NewRunner(tck.Config{BaseURL: srv.URL, Timeout: 30 * time.Millisecond})
		if err != nil {
			t.Fatalf("NewRunner: %v", err)
		}
		report := runner.Run(context.Background())
		if report.Passed || report.Unreachable {
			t.Fatalf("expected timeout failure with Unreachable=false, got %+v", report)
		}
	})

	t.Run("unreachable host sets Unreachable=true", func(t *testing.T) {
		runner, err := tck.NewRunner(tck.Config{BaseURL: "http://127.0.0.1:1", Timeout: 500 * time.Millisecond})
		if err != nil {
			t.Fatalf("NewRunner: %v", err)
		}
		report := runner.Run(context.Background())
		if report.Passed || !report.Unreachable {
			t.Fatalf("expected Unreachable=true, got %+v", report)
		}
	})

	t.Run("NewRunner validation and FindBareSpecifiers", func(t *testing.T) {
		for _, bad := range []tck.Config{
			{BaseURL: ""},
			{BaseURL: "https://example.com"},
			{BaseURL: "http://user@example.com"},
			{BaseURL: "http://example.com?q=1"},
			{BaseURL: "http://127.0.0.1:8080", Timeout: -time.Second},
			{BaseURL: "http://127.0.0.1:8080", Language: "bad_lang!"},
		} {
			if _, err := tck.NewRunner(bad); err == nil {
				t.Fatalf("expected NewRunner error for %+v", bad)
			}
		}

		js := `
			import "./rel.js";
			import { x } from "../up.js";
			import "/abs.js";
			import "https://cdn.example/a.js";
			import "data:text/javascript,1";
			import("blob:xyz");
			import { Parser } from "htmlparser2";
			export * from "@scope/pkg";
			const m = import("lodash");
		`
		bare := tck.FindBareSpecifiers(js)
		if len(bare) != 3 || bare[0] != "htmlparser2" || bare[1] != "@scope/pkg" || bare[2] != "lodash" {
			t.Fatalf("unexpected bare specifiers: %v", bare)
		}
	})
}

func TestTCKScopedSearchAndFacets(t *testing.T) {
	manifestJSON := []byte(`{"apiVersion":1,"id":"opds-plugin","version":"0.1.0","displayName":"OPDS 2","minCoreDocumentSchemaVersion":1,"maxCoreDocumentSchemaVersion":1,"requiresAuthenticatedUser":false,"capabilities":{"browse":true,"search":true,"localExtensions":[".epub"],"userCleanup":false}}`)

	t.Run("accepts valid search scopes and facet 200 or 410 browse_token_expired", func(t *testing.T) {
		for _, facetStatus := range []int{http.StatusOK, http.StatusGone} {
			var sawFacetNode string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v1/healthz":
					w.WriteHeader(http.StatusOK)
				case "/v1/manifest":
					if r.Header.Get("If-None-Match") == `"m1"` {
						w.WriteHeader(http.StatusNotModified)
						return
					}
					w.Header().Set("ETag", `"m1"`)
					w.Header().Set("Content-Type", "application/json")
					mustWriteTCKResp(t, w, manifestJSON)
				case "/v1/browse":
					w.Header().Set("Content-Type", "application/json")
					node := r.URL.Query().Get("node")
					if node == "" {
						mustWriteTCKResp(t, w, []byte(`{
							"nodes":[{"id":"opds-main/book-1","kind":"unit","title":"Book 1","workId":"book-1","workTitle":"Book 1"}],
							"search":{"supported":true,"activeScope":"opds-main","scopes":[{"id":"opds-main","label":"Main","fields":[{"name":"author","label":"Author"}]}]},
							"facets":[{"title":"Sort","options":[{"id":"n/opds-main/active1","title":"Recent","active":true},{"id":"n/opds-main/next1","title":"Title"}]}]
						}`))
						return
					}
					sawFacetNode = node
					if facetStatus == http.StatusGone {
						w.WriteHeader(http.StatusGone)
						mustWriteTCKResp(t, w, []byte(`{"error":{"code":"browse_token_expired","message":"expired"}}`))
						return
					}
					mustWriteTCKResp(t, w, []byte(`{"nodes":[]}`))
				case "/v1/search":
					w.Header().Set("Content-Type", "application/json")
					mustWriteTCKResp(t, w, []byte(`{
						"nodes":[{"id":"opds-main/book-1","kind":"unit","title":"Book 1","workId":"book-1","workTitle":"Book 1"}],
						"facets":[{"title":"Lang","options":[{"id":"n/opds-main/en1","title":"English"}]}]
					}`))
				case "/v1/content/opds-main/book-1":
					w.Header().Set("Content-Type", "application/vnd.longmorse.doc+json")
					mustWriteTCKResp(t, w, []byte(`{"schemaVersion":1,"pluginId":"opds-plugin","unitId":"opds-main/book-1","parserVersion":1,"language":"en","title":"Book 1","role":"bodymatter","blocks":[{"blockId":"b1","kind":"divider"}],"warnings":[]}`))
				default:
					http.NotFound(w, r)
				}
			}))

			runner, err := tck.NewRunner(tck.Config{BaseURL: srv.URL})
			if err != nil {
				srv.Close()
				t.Fatalf("NewRunner: %v", err)
			}
			report := runner.Run(context.Background())
			srv.Close()
			if !report.Passed {
				t.Fatalf("expected pass for facet status %d, got %+v", facetStatus, report)
			}
			if sawFacetNode != "n/opds-main/en1" && sawFacetNode != "n/opds-main/next1" {
				t.Fatalf("expected TCK to visit non-active facet node, got %q", sawFacetNode)
			}
			assertCheckStatus(t, report, "browse", tck.StatusPass)
			assertCheckStatus(t, report, "search", tck.StatusPass)
		}
	})

	t.Run("rejects 410 wrong error code and invalid search schema", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/healthz":
				w.WriteHeader(http.StatusOK)
			case "/v1/manifest":
				if r.Header.Get("If-None-Match") == `"m2"` {
					w.WriteHeader(http.StatusNotModified)
					return
				}
				w.Header().Set("ETag", `"m2"`)
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, manifestJSON)
			case "/v1/browse":
				w.Header().Set("Content-Type", "application/json")
				if r.URL.Query().Get("node") == "" {
					mustWriteTCKResp(t, w, []byte(`{
						"nodes":[{"id":"b1","kind":"unit","title":"B1","workId":"b1","workTitle":"B1"}],
						"facets":[{"title":"Sort","options":[{"id":"n/f/1","title":"Title"}]}]
					}`))
					return
				}
				w.WriteHeader(http.StatusGone)
				mustWriteTCKResp(t, w, []byte(`{"error":{"code":"wrong_code","message":"bad"}}`))
			case "/v1/search":
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, []byte(`{"nodes":[],"search":{"supported":true}}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		runner, err := tck.NewRunner(tck.Config{BaseURL: srv.URL})
		if err != nil {
			t.Fatalf("NewRunner: %v", err)
		}
		report := runner.Run(context.Background())
		if report.Passed {
			t.Fatalf("expected failure for wrong 410 code and invalid search schema")
		}
		assertCheckStatus(t, report, "browse", tck.StatusFail)
		assertCheckStatus(t, report, "search", tck.StatusFail)
	})

	t.Run("validates /v1/help when capabilities.help is true", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/healthz":
				w.WriteHeader(http.StatusOK)
			case "/v1/manifest":
				if r.Header.Get("If-None-Match") == `"m-help"` {
					w.WriteHeader(http.StatusNotModified)
					return
				}
				w.Header().Set("ETag", `"m-help"`)
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, []byte(`{"apiVersion":1,"id":"help-doc","version":"1.0.0","displayName":"Help Doc","minCoreDocumentSchemaVersion":1,"maxCoreDocumentSchemaVersion":1,"requiresAuthenticatedUser":false,"capabilities":{"browse":true,"search":false,"localExtensions":[],"userCleanup":false,"help":true}}`))
			case "/v1/browse":
				w.Header().Set("Content-Type", "application/json")
				mustWriteTCKResp(t, w, []byte(`{"nodes":[{"id":"u1","kind":"unit","title":"Unit 1","workId":"w1","workTitle":"Work 1","acquisition":"download"}]}`))
			case "/v1/content/u1":
				w.Header().Set("Content-Type", "application/vnd.longmorse.doc+json")
				mustWriteTCKResp(t, w, []byte(`{"schemaVersion":1,"pluginId":"help-doc","unitId":"u1","parserVersion":1,"language":"en","title":"Unit 1","role":"bodymatter","blocks":[{"blockId":"b1","kind":"prose","runs":[{"kind":"text","text":"Hello"}]}],"warnings":[]}`))
			case "/v1/help":
				if r.Header.Get("If-None-Match") == `"h1"` {
					w.WriteHeader(http.StatusNotModified)
					return
				}
				w.Header().Set("ETag", `"h1"`)
				w.Header().Set("Content-Type", "application/vnd.longmorse.help+json")
				mustWriteTCKResp(t, w, []byte(`{"schemaVersion":1,"language":"en","sections":[{"id":"start","title":"Start","blocks":[{"kind":"paragraph","runs":[{"kind":"text","text":"Hi"}]}]}]}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		runner, err := tck.NewRunner(tck.Config{BaseURL: srv.URL})
		if err != nil {
			t.Fatalf("NewRunner: %v", err)
		}
		report := runner.Run(context.Background())
		if !report.Passed {
			t.Fatalf("expected TCK pass with capabilities.help, got %+v", report)
		}
		assertCheckStatus(t, report, "help", tck.StatusPass)
	})
}
