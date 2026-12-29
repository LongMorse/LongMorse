package contracts_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/LongMorse/LongMorse/contracts"
)

func readFixture(t *testing.T, name string) []byte {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("fixtures", name))
	if err != nil {
		t.Fatalf("read fixture %s: %v", name, err)
	}
	return raw
}

func mutateJSON(t *testing.T, raw []byte, mutate func(m map[string]any)) []byte {
	t.Helper()
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	mutate(doc)
	out, err := json.Marshal(doc)
	if err != nil {
		t.Fatalf("marshal mutated fixture: %v", err)
	}
	return out
}

func TestGoldenFixtures(t *testing.T) {
	v, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator() failed: %v", err)
	}

	cases := []struct {
		name     string
		fixture  string
		wantErr  bool
		validate func([]byte) error
	}{
		{name: "manifest valid", fixture: "manifest.valid.json", wantErr: false, validate: v.ValidatePluginManifest},
		{name: "manifest invalid", fixture: "manifest.invalid.json", wantErr: true, validate: v.ValidatePluginManifest},
		{name: "browse valid", fixture: "browse.valid.json", wantErr: false, validate: v.ValidateBrowseResponse},
		{name: "browse invalid", fixture: "browse.invalid.json", wantErr: true, validate: v.ValidateBrowseResponse},
		{name: "settings schema valid", fixture: "settings_schema.valid.json", wantErr: false, validate: v.ValidateSettingsSchema},
		{name: "settings schema invalid", fixture: "settings_schema.invalid.json", wantErr: true, validate: v.ValidateSettingsSchema},
		{name: "document valid", fixture: "document.valid.json", wantErr: false, validate: v.ValidateLongMorseDocument},
		{name: "document invalid", fixture: "document.invalid.json", wantErr: true, validate: v.ValidateLongMorseDocument},
		{name: "work outline valid", fixture: "work_outline.valid.json", wantErr: false, validate: v.ValidateWorkOutlineResponse},
		{name: "work outline invalid", fixture: "work_outline.invalid.json", wantErr: true, validate: v.ValidateWorkOutlineResponse},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw := readFixture(t, tc.fixture)
			err := tc.validate(raw)
			if tc.wantErr && err == nil {
				t.Fatalf("expected error for %s, got nil", tc.fixture)
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("unexpected error for %s: %v", tc.fixture, err)
			}
		})
	}
}

func TestDocumentRejections(t *testing.T) {
	v, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator() failed: %v", err)
	}
	valid := readFixture(t, "document.valid.json")

	cases := []struct {
		name   string
		mutate func(map[string]any)
	}{
		{
			name: "unknown schemaVersion",
			mutate: func(m map[string]any) {
				m["schemaVersion"] = 2
			},
		},
		{
			name: "invalid block kind",
			mutate: func(m map[string]any) {
				m["blocks"] = []any{
					map[string]any{"blockId": "b-1", "kind": "table"},
				}
			},
		},
		{
			name: "missing blockId",
			mutate: func(m map[string]any) {
				m["blocks"] = []any{
					map[string]any{"kind": "divider"},
				}
			},
		},
		{
			name: "unexpected fallbackText field",
			mutate: func(m map[string]any) {
				m["fallbackText"] = "legacy"
			},
		},
		{
			name: "prosign too short",
			mutate: func(m map[string]any) {
				m["blocks"] = []any{
					map[string]any{"blockId": "b-p", "kind": "prose", "runs": []any{map[string]any{"kind": "prosign", "prosign": "A"}}},
				}
			},
		},
		{
			name: "prosign too long",
			mutate: func(m map[string]any) {
				m["blocks"] = []any{
					map[string]any{"blockId": "b-p", "kind": "prose", "runs": []any{map[string]any{"kind": "prosign", "prosign": "ABCDEFGHI"}}},
				}
			},
		},
		{
			name: "prosign with angle brackets",
			mutate: func(m map[string]any) {
				m["blocks"] = []any{
					map[string]any{"blockId": "b-p", "kind": "prose", "runs": []any{map[string]any{"kind": "prosign", "prosign": "<AR>"}}},
				}
			},
		},
		{
			name: "prosign with whitespace",
			mutate: func(m map[string]any) {
				m["blocks"] = []any{
					map[string]any{"blockId": "b-p", "kind": "prose", "runs": []any{map[string]any{"kind": "prosign", "prosign": "A B"}}},
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mutated := mutateJSON(t, valid, tc.mutate)
			if err := v.ValidateLongMorseDocument(mutated); err == nil {
				t.Fatalf("expected validation error for %s", tc.name)
			}
		})
	}
}

func TestManifestBrowseAndSettingsRejections(t *testing.T) {
	v, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator() failed: %v", err)
	}
	assertManifestAndSettingsRejections(t, v)
	assertBrowseTopBarAndEditionDetail(t, v)
	assertWorkOutlineRejections(t, v)
}

func assertManifestAndSettingsRejections(t *testing.T, v *contracts.Validator) {
	t.Helper()
	validManifest := readFixture(t, "manifest.valid.json")
	if err := v.ValidatePluginManifest(mutateJSON(t, validManifest, func(m map[string]any) {
		m["minCoreDocumentSchemaVersion"] = 2
		m["maxCoreDocumentSchemaVersion"] = 1
	})); err == nil {
		t.Fatal("expected error when maxCoreDocumentSchemaVersion < minCoreDocumentSchemaVersion")
	}
	if err := v.ValidatePluginManifest(mutateJSON(t, validManifest, func(m map[string]any) {
		m["clientPlugin"] = map[string]any{
			"entry":  "/not-client/worker.js",
			"sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
			"assets": []string{"/v1/client/worker.js"},
		}
	})); err == nil {
		t.Fatal("expected error when clientPlugin.entry does not start with /v1/client/")
	}
	validSettings := readFixture(t, "settings_schema.valid.json")
	if err := v.ValidateSettingsSchema(mutateJSON(t, validSettings, func(m map[string]any) {
		m["properties"] = map[string]any{
			"badField": map[string]any{
				"type":    "integer",
				"scope":   "global",
				"label":   "Bad",
				"min":     0,
				"max":     10,
				"step":    0,
				"default": 1,
			},
		}
	})); err == nil {
		t.Fatal("expected error when integer step < 1")
	}
	if err := v.ValidateJSON("NonExistent.schema.json", validManifest); err == nil {
		t.Fatal("expected error for unknown schema name")
	}
}

func assertBrowseTopBarAndEditionDetail(t *testing.T, v *contracts.Validator) {
	t.Helper()
	validBrowse := readFixture(t, "browse.valid.json")
	if err := v.ValidateBrowseResponse(mutateJSON(t, validBrowse, func(m map[string]any) {
		m["nodes"] = []any{map[string]any{
			"id": "u1", "kind": "unit", "title": "Unit", "workId": "w1", "workTitle": "Work", "language": "invalid_lang_tag!",
		}}
	})); err == nil {
		t.Fatal("expected error for invalid BCP-47 language tag in BrowseNode")
	}
	if err := v.ValidateBrowseResponse(mutateJSON(t, validBrowse, func(m map[string]any) {
		m["nodes"] = []any{map[string]any{
			"id": "g1", "kind": "group", "title": "Group", "workId": "w1", "workTitle": "Work",
			"libraryEntry": true, "acquisition": "on-demand", "canonicalWorkId": "Bad UpperCase!",
		}}
	})); err == nil {
		t.Fatal("expected error for invalid canonicalWorkId in BrowseNode")
	}
	if err := v.ValidateBrowseResponse(mutateJSON(t, validBrowse, func(m map[string]any) {
		m["nodes"] = []any{map[string]any{
			"id": "g1", "kind": "group", "title": "Group", "workId": "w1", "workTitle": "Work", "topBarNavDepth": 3,
		}}
	})); err != nil {
		t.Fatalf("expected topBarNavDepth=3 to be valid in BrowseNode, got %v", err)
	}
	if err := v.ValidateBrowseResponse(mutateJSON(t, validBrowse, func(m map[string]any) {
		m["nodes"] = []any{map[string]any{
			"id": "g1", "kind": "group", "title": "Group", "workId": "w1", "workTitle": "Work", "topBarNavDepth": 4,
		}}
	})); err == nil {
		t.Fatal("expected error for out-of-range topBarNavDepth=4 in BrowseNode")
	}
	if err := v.ValidateBrowseResponse(mutateJSON(t, validBrowse, func(m map[string]any) {
		m["nodes"] = []any{map[string]any{
			"id": "u1", "kind": "unit", "title": "A Christmas Carol", "workId": "gutenberg/24022",
			"workTitle": "A Christmas Carol", "editionDetail": "PG #24022 · Illus. Rackham · 151 KB",
		}}
	})); err != nil {
		t.Fatalf("expected valid editionDetail in BrowseNode, got %v", err)
	}
	longDetail := make([]byte, 257)
	for i := range longDetail {
		longDetail[i] = 'a'
	}
	for _, detailVal := range []string{"", string(longDetail)} {
		if err := v.ValidateBrowseResponse(mutateJSON(t, validBrowse, func(m map[string]any) {
			m["nodes"] = []any{map[string]any{
				"id": "u1", "kind": "unit", "title": "A Christmas Carol", "workId": "gutenberg/24022",
				"workTitle": "A Christmas Carol", "editionDetail": detailVal,
			}}
		})); err == nil {
			t.Fatalf("expected error for invalid editionDetail len=%d in BrowseNode", len(detailVal))
		}
	}
}

func assertWorkOutlineRejections(t *testing.T, v *contracts.Validator) {
	t.Helper()
	outlineDepth3 := []byte(`{"workId":"w1","workTitle":"Work","topBarNavDepth":3,"nodes":[{"nodeId":"w1/u1","kind":"unit","title":"Unit 1","unitId":"w1/u1"}]}`)
	if err := v.ValidateWorkOutlineResponse(outlineDepth3); err != nil {
		t.Fatalf("expected topBarNavDepth=3 to be valid in WorkOutlineResponse, got %v", err)
	}
	outlineDepth4 := []byte(`{"workId":"w1","workTitle":"Work","topBarNavDepth":4,"nodes":[{"nodeId":"w1/u1","kind":"unit","title":"Unit 1","unitId":"w1/u1"}]}`)
	if err := v.ValidateWorkOutlineResponse(outlineDepth4); err == nil {
		t.Fatal("expected error for out-of-range topBarNavDepth=4 in WorkOutlineResponse")
	}

	validOutline := readFixture(t, "work_outline.valid.json")
	outlineRejections := []struct {
		name   string
		mutate func(map[string]any)
	}{
		{
			name: "unit missing unitId",
			mutate: func(m map[string]any) {
				m["nodes"] = []any{map[string]any{"nodeId": "n1", "kind": "unit", "title": "Ch 1"}}
			},
		},
		{
			name: "unit with children",
			mutate: func(m map[string]any) {
				m["nodes"] = []any{map[string]any{"nodeId": "n1", "kind": "unit", "title": "Ch 1", "unitId": "u1", "children": []any{}}}
			},
		},
		{
			name: "group with unitId",
			mutate: func(m map[string]any) {
				m["nodes"] = []any{map[string]any{"nodeId": "n1", "kind": "group", "title": "Part 1", "unitId": "u1"}}
			},
		},
		{
			name: "invalid canonicalUnitKey",
			mutate: func(m map[string]any) {
				m["nodes"] = []any{map[string]any{"nodeId": "n1", "kind": "unit", "title": "Ch 1", "unitId": "u1", "canonicalUnitKey": "Part 1"}}
			},
		},
	}
	for _, tc := range outlineRejections {
		if err := v.ValidateWorkOutlineResponse(mutateJSON(t, validOutline, tc.mutate)); err == nil {
			t.Fatalf("expected work outline error for %s", tc.name)
		}
	}
}

func TestBrowseSearchAndFacetsValidation(t *testing.T) {
	v, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator() failed: %v", err)
	}
	validBrowse := readFixture(t, "browse.valid.json")

	// Legacy BrowseResponse omitting search and facets remains valid.
	legacyBrowse := mutateJSON(t, validBrowse, func(m map[string]any) {
		delete(m, "search")
		delete(m, "facets")
	})
	if err := v.ValidateBrowseResponse(legacyBrowse); err != nil {
		t.Fatalf("legacy BrowseResponse failed validation: %v", err)
	}

	// supported: false without scopes is valid.
	unsupportedSearch := mutateJSON(t, validBrowse, func(m map[string]any) {
		m["search"] = map[string]any{"supported": false}
	})
	if err := v.ValidateBrowseResponse(unsupportedSearch); err != nil {
		t.Fatalf("supported=false without scopes failed validation: %v", err)
	}

	browseRejections := []struct {
		name   string
		mutate func(map[string]any)
	}{
		{
			name: "supported true without scopes",
			mutate: func(m map[string]any) {
				m["search"] = map[string]any{"supported": true}
			},
		},
		{
			name: "supported false with scopes",
			mutate: func(m map[string]any) {
				m["search"] = map[string]any{
					"supported": false,
					"scopes":    []any{map[string]any{"id": "s1", "label": "Catalog"}},
				}
			},
		},
		{
			name: "top-level fields on BrowseSearchCapabilities",
			mutate: func(m map[string]any) {
				search, ok := m["search"].(map[string]any)
				if !ok {
					t.Fatal("expected search object in browse fixture")
				}
				search["fields"] = []any{map[string]any{"name": "author", "label": "Author"}}
			},
		},
		{
			name: "dotted field name rejected",
			mutate: func(m map[string]any) {
				m["search"] = map[string]any{
					"supported": true,
					"scopes": []any{
						map[string]any{
							"id":     "s1",
							"label":  "Catalog",
							"fields": []any{map[string]any{"name": "bad.name", "label": "Bad"}},
						},
					},
				}
			},
		},
		{
			name: "more than 8 search fields",
			mutate: func(m map[string]any) {
				fields := make([]any, 0, 9)
				for i := 0; i < 9; i++ {
					fields = append(fields, map[string]any{"name": string(rune('a' + i)), "label": "Field"})
				}
				m["search"] = map[string]any{
					"supported": true,
					"scopes":    []any{map[string]any{"id": "s1", "label": "Catalog", "fields": fields}},
				}
			},
		},
		{
			name: "invalid scope id",
			mutate: func(m map[string]any) {
				m["search"] = map[string]any{
					"supported": true,
					"scopes":    []any{map[string]any{"id": "Bad/Scope", "label": "Catalog"}},
				}
			},
		},
		{
			name: "more than 10 facet groups",
			mutate: func(m map[string]any) {
				groups := make([]any, 0, 11)
				for i := 0; i < 11; i++ {
					groups = append(groups, map[string]any{
						"title":   "Group",
						"options": []any{map[string]any{"id": "opt-1", "title": "Option"}},
					})
				}
				m["facets"] = groups
			},
		},
		{
			name: "negative facet option count",
			mutate: func(m map[string]any) {
				m["facets"] = []any{
					map[string]any{
						"title":   "Sort",
						"options": []any{map[string]any{"id": "opt-1", "title": "Opt", "count": -1}},
					},
				}
			},
		},
		{
			name: "unknown property on facet option",
			mutate: func(m map[string]any) {
				m["facets"] = []any{
					map[string]any{
						"title":   "Sort",
						"options": []any{map[string]any{"id": "opt-1", "title": "Opt", "extra": true}},
					},
				}
			},
		},
	}

	for _, tc := range browseRejections {
		t.Run(tc.name, func(t *testing.T) {
			if err := v.ValidateBrowseResponse(mutateJSON(t, validBrowse, tc.mutate)); err == nil {
				t.Fatalf("expected BrowseResponse validation error for %s", tc.name)
			}
		})
	}

	assertHelpDocumentValidation(t, v)
}

func assertHelpDocumentValidation(t *testing.T, v *contracts.Validator) {
	t.Helper()
	validHelp := []byte(`{
		"schemaVersion": 1,
		"language": "en",
		"title": "User Guide",
		"intro": [
			{"kind": "paragraph", "runs": [{"kind": "text", "text": "Welcome."}]}
		],
		"sections": [
			{
				"id": "getting-started",
				"title": "Getting Started",
				"blocks": [
					{
						"kind": "list",
						"ordered": false,
						"items": [
							{
								"runs": [{"kind": "strong", "text": "Step"}, {"kind": "link", "text": "site", "href": "https://longmorse.net/"}],
								"children": {
									"ordered": true,
									"items": [{"runs": [{"kind": "code", "text": "<AA>"}]}]
								}
							}
						]
					},
					{"kind": "note", "tone": "info", "runs": [{"kind": "text", "text": "Offline ready."}]}
				]
			}
		]
	}`)
	if err := v.ValidateHelpDocument(validHelp); err != nil {
		t.Fatalf("expected valid HelpDocument, got %v", err)
	}
	for _, badHelp := range [][]byte{
		[]byte(`{"schemaVersion":1,"language":"en","sections":[{"id":"bad","title":"Bad","blocks":[{"kind":"paragraph","runs":[{"kind":"link","text":"xss","href":"javascript:alert(1)"}]}]}]}`),
		[]byte(`{"schemaVersion":1,"language":"en","sections":[{"id":"bad","title":"Bad","blocks":[{"kind":"html","runs":[{"kind":"text","text":"<p>nope</p>"}]}]}]}`),
	} {
		if err := v.ValidateHelpDocument(badHelp); err == nil {
			t.Fatalf("expected invalid HelpDocument error for %s", string(badHelp))
		}
	}
}

func TestPluginManifestOutlineSchemaVersion(t *testing.T) {
	v, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator: %v", err)
	}
	base := func(extra string) []byte {
		return []byte(`{
			"apiVersion": 1,
			"id": "sample",
			"version": "1.0.0",
			"displayName": "Sample",
			"minCoreDocumentSchemaVersion": 1,
			"maxCoreDocumentSchemaVersion": 1,
			"requiresAuthenticatedUser": false,
			"capabilities": {"browse": true, "search": false, "localExtensions": [], "userCleanup": false}` + extra + `
		}`)
	}
	if err := v.ValidatePluginManifest(base("")); err != nil {
		t.Fatalf("manifest without outlineSchemaVersion should be valid: %v", err)
	}
	if err := v.ValidatePluginManifest(base(`, "outlineSchemaVersion": 1`)); err != nil {
		t.Fatalf("manifest with outlineSchemaVersion=1 should be valid: %v", err)
	}
	for _, extra := range []string{
		`, "outlineSchemaVersion": 0`,
		`, "outlineSchemaVersion": -1`,
		`, "outlineSchemaVersion": "1"`,
	} {
		if err := v.ValidatePluginManifest(base(extra)); err == nil {
			t.Fatalf("expected validation error for%s", extra)
		}
	}
}

func TestSettingsSchemaVisibleForWorkAndAffectsOutline(t *testing.T) {
	v, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator: %v", err)
	}
	wrap := func(fieldJSON string) []byte {
		return []byte(`{"type":"object","properties":{"f":` + fieldJSON + `}}`)
	}
	validCases := []string{
		`{"type":"boolean","scope":"thread","label":"Exact","default":true,"visibleForWork":{"canonicalWorkId":"reading-plan/five-day-2027"},"affectsOutline":true}`,
		`{"type":"boolean","scope":"global","label":"Prefix","default":false,"visibleForWork":{"canonicalWorkIdPrefix":"reading-plan/"},"affectsOutline":false}`,
		`{"type":"enum","scope":"thread","label":"Track","options":[{"value":"all","label":"All"}],"default":"all","visibleForWork":{"canonicalWorkIdPrefix":"reading-plan/"},"affectsOutline":true}`,
		`{"type":"integer","scope":"thread","label":"Days","min":1,"max":7,"step":1,"default":5,"visibleForWork":{"canonicalWorkId":"plan-a"}}`,
		`{"type":"string","scope":"thread","label":"Tag","maxLength":10,"default":"","visibleForWork":{"canonicalWorkIdPrefix":"plan-"}}`,
	}
	for _, tc := range validCases {
		if err := v.ValidateSettingsSchema(wrap(tc)); err != nil {
			t.Fatalf("expected valid settings schema for %s: %v", tc, err)
		}
	}
	invalidCases := []string{
		`{"type":"boolean","scope":"thread","label":"Empty","default":true,"visibleForWork":{}}`,
		`{"type":"boolean","scope":"thread","label":"Both","default":true,"visibleForWork":{"canonicalWorkId":"a","canonicalWorkIdPrefix":"a/"}}`,
		`{"type":"boolean","scope":"thread","label":"BadPat","default":true,"visibleForWork":{"canonicalWorkId":"Bad Space"}}`,
		`{"type":"boolean","scope":"thread","label":"UnknownKey","default":true,"visibleForWork":{"workId":"a"}}`,
		`{"type":"boolean","scope":"thread","label":"BadFlag","default":true,"affectsOutline":"yes"}`,
	}
	for _, tc := range invalidCases {
		if err := v.ValidateSettingsSchema(wrap(tc)); err == nil {
			t.Fatalf("expected invalid settings schema error for %s", tc)
		}
	}
}
