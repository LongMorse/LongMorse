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

	validBrowse := readFixture(t, "browse.valid.json")
	if err := v.ValidateBrowseResponse(mutateJSON(t, validBrowse, func(m map[string]any) {
		m["nodes"] = []any{
			map[string]any{
				"id":        "u1",
				"kind":      "unit",
				"title":     "Unit",
				"workId":    "w1",
				"workTitle": "Work",
				"language":  "invalid_lang_tag!",
			},
		}
	})); err == nil {
		t.Fatal("expected error for invalid BCP-47 language tag in BrowseNode")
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

	if err := v.ValidateBrowseResponse(mutateJSON(t, validBrowse, func(m map[string]any) {
		m["nodes"] = []any{
			map[string]any{
				"id":              "g1",
				"kind":            "group",
				"title":           "Group",
				"workId":          "w1",
				"workTitle":       "Work",
				"libraryEntry":    true,
				"acquisition":     "on-demand",
				"canonicalWorkId": "Bad UpperCase!",
			},
		}
	})); err == nil {
		t.Fatal("expected error for invalid canonicalWorkId in BrowseNode")
	}

	if err := v.ValidateBrowseResponse(mutateJSON(t, validBrowse, func(m map[string]any) {
		m["nodes"] = []any{
			map[string]any{
				"id":             "g1",
				"kind":           "group",
				"title":          "Group",
				"workId":         "w1",
				"workTitle":      "Work",
				"topBarNavDepth": 3,
			},
		}
	})); err == nil {
		t.Fatal("expected error for out-of-range topBarNavDepth=3 in BrowseNode")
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
