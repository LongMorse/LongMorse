// Package contracts embeds the canonical JSON Schemas for LongMorse's five
// external plugin boundaries and provides offline Draft 2020-12 validation.
package contracts

import (
	"bytes"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

// SchemaFS holds the canonical JSON Schema files for external plugin contracts.
//
//go:embed schemas/*.schema.json
var SchemaFS embed.FS

// Canonical schema file names inside SchemaFS under schemas/.
const (
	SchemaPluginManifest      = "PluginManifest.schema.json"
	SchemaBrowseResponse      = "BrowseResponse.schema.json"
	SchemaSettingsSchema      = "SettingsSchema.schema.json"
	SchemaLongMorseDocument   = "LongMorseDocument.schema.json"
	SchemaWorkOutlineResponse = "WorkOutlineResponse.schema.json"
	SchemaHelpDocument        = "HelpDocument.schema.json"
)

var allSchemaNames = []string{
	SchemaSettingsSchema,
	SchemaPluginManifest,
	SchemaBrowseResponse,
	SchemaLongMorseDocument,
	SchemaWorkOutlineResponse,
	SchemaHelpDocument,
}

// PluginManifest mirrors the /v1/manifest payload defined in plugin-contract.md.
type PluginManifest struct {
	APIVersion                   int                 `json:"apiVersion"`
	ID                           string              `json:"id"`
	Version                      string              `json:"version"`
	OutlineSchemaVersion         int                 `json:"outlineSchemaVersion,omitempty"`
	DisplayName                  string              `json:"displayName"`
	MinCoreDocumentSchemaVersion int                 `json:"minCoreDocumentSchemaVersion"`
	MaxCoreDocumentSchemaVersion int                 `json:"maxCoreDocumentSchemaVersion"`
	RequiresAuthenticatedUser    bool                `json:"requiresAuthenticatedUser"`
	Capabilities                 PluginCapabilities  `json:"capabilities"`
	SettingsSchema               json.RawMessage     `json:"settingsSchema,omitempty"`
	ClientPlugin                 *ClientPluginBundle `json:"clientPlugin,omitempty"`
}

// PluginCapabilities describes optional features supported by a server plugin.
type PluginCapabilities struct {
	Browse          bool     `json:"browse"`
	Search          bool     `json:"search"`
	LocalExtensions []string `json:"localExtensions"`
	UserCleanup     bool     `json:"userCleanup"`
	WorkOutline     bool     `json:"workOutline,omitempty"`
	UpstreamOAuth   bool     `json:"upstreamOAuth,omitempty"`
	Help            bool     `json:"help,omitempty"`
}

// ClientPluginBundle describes a Web Worker bundle served via /v1/client/*.
type ClientPluginBundle struct {
	Entry  string   `json:"entry"`
	SHA256 string   `json:"sha256"`
	Assets []string `json:"assets"`
}

// BrowseResponse mirrors the /v1/browse and /v1/search response envelope.
type BrowseResponse struct {
	Nodes      []BrowseNode              `json:"nodes"`
	NextCursor string                    `json:"nextCursor,omitempty"`
	Search     *BrowseSearchCapabilities `json:"search,omitempty"`
	Facets     []BrowseFacetGroup        `json:"facets,omitempty"`
}

// BrowseSearchCapabilities describes scoped search support for a browse/search response.
type BrowseSearchCapabilities struct {
	Supported   bool                `json:"supported"`
	ActiveScope string              `json:"activeScope,omitempty"`
	Scopes      []BrowseSearchScope `json:"scopes,omitempty"`
}

// BrowseSearchScope describes one selectable catalog search scope and its optional fields.
type BrowseSearchScope struct {
	ID     string              `json:"id"`
	Label  string              `json:"label"`
	Fields []BrowseSearchField `json:"fields,omitempty"`
}

// BrowseSearchField describes an optional structured field in a plugin search template.
type BrowseSearchField struct {
	Name        string `json:"name"`
	Label       string `json:"label"`
	Placeholder string `json:"placeholder,omitempty"`
}

// BrowseFacetGroup describes a collapsible facet filter group returned with browse/search results.
type BrowseFacetGroup struct {
	Title   string              `json:"title"`
	Options []BrowseFacetOption `json:"options"`
}

// BrowseFacetOption represents one opaque hypermedia facet filter link.
type BrowseFacetOption struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Count  *int   `json:"count,omitempty"`
	Active *bool  `json:"active,omitempty"`
}

// BrowseNode represents a browsable group or playable unit returned by a plugin.
type BrowseNode struct {
	ID               string `json:"id"`
	Kind             string `json:"kind"`
	Title            string `json:"title"`
	WorkID           string `json:"workId"`
	WorkTitle        string `json:"workTitle"`
	Subtitle         string `json:"subtitle,omitempty"`
	Language         string `json:"language,omitempty"`
	Role             string `json:"role,omitempty"`
	ContentType      string `json:"contentType,omitempty"`
	ByteSizeEstimate *int64 `json:"byteSizeEstimate,omitempty"`
	LibraryEntry     *bool  `json:"libraryEntry,omitempty"`
	Acquisition      string `json:"acquisition,omitempty"`
	WorkRef          string `json:"workRef,omitempty"`
	CanonicalWorkID  string `json:"canonicalWorkId,omitempty"`
	CanonicalUnitKey string `json:"canonicalUnitKey,omitempty"`
	EditionLabel     string `json:"editionLabel,omitempty"`
	EditionDetail    string `json:"editionDetail,omitempty"`
	TopBarNavDepth   *int   `json:"topBarNavDepth,omitempty"`
	Downloadable     *bool  `json:"downloadable,omitempty"`
}

// CatalogTreeNode represents a group or playable unit inside WorkOutlineResponse.
type CatalogTreeNode struct {
	NodeID           string            `json:"nodeId"`
	Kind             string            `json:"kind"`
	Title            string            `json:"title"`
	WorkID           string            `json:"workId,omitempty"`
	WorkTitle        string            `json:"workTitle,omitempty"`
	UnitID           string            `json:"unitId,omitempty"`
	PluginRef        string            `json:"pluginRef,omitempty"`
	CanonicalUnitKey string            `json:"canonicalUnitKey,omitempty"`
	Role             string            `json:"role,omitempty"`
	Subtitle         string            `json:"subtitle,omitempty"`
	Language         string            `json:"language,omitempty"`
	ByteSizeEstimate *int64            `json:"byteSizeEstimate,omitempty"`
	Children         []CatalogTreeNode `json:"children,omitempty"`
}

// WorkOutlineResponse mirrors the /v1/outline/{workRef...} response envelope.
type WorkOutlineResponse struct {
	WorkID          string            `json:"workId"`
	WorkTitle       string            `json:"workTitle"`
	Language        string            `json:"language,omitempty"`
	CanonicalWorkID string            `json:"canonicalWorkId,omitempty"`
	EditionLabel    string            `json:"editionLabel,omitempty"`
	TopBarNavDepth  *int              `json:"topBarNavDepth,omitempty"`
	Nodes           []CatalogTreeNode `json:"nodes"`
}

// LongMorseDocument mirrors the top-level fields of LongMorseDocument v1.
type LongMorseDocument struct {
	SchemaVersion int             `json:"schemaVersion"`
	PluginID      string          `json:"pluginId"`
	UnitID        string          `json:"unitId"`
	ParserVersion int             `json:"parserVersion"`
	Language      string          `json:"language"`
	Title         string          `json:"title"`
	Role          string          `json:"role"`
	Header        *DocumentHeader `json:"header,omitempty"`
	Blocks        json.RawMessage `json:"blocks"`
	Warnings      []string        `json:"warnings"`
}

// DocumentHeader holds optional display and CW announcement metadata for a unit.
type DocumentHeader struct {
	Display         string `json:"display"`
	AnnounceInMorse string `json:"announceInMorse,omitempty"`
}

// Validator validates JSON payloads against the embedded LongMorse contract schemas.
type Validator struct {
	schemas map[string]*jsonschema.Schema
}

// NewValidator compiles all embedded contract schemas strictly offline.
func NewValidator() (*Validator, error) {
	compiler := jsonschema.NewCompiler()
	resourceIDs := make(map[string]string, len(allSchemaNames))

	for _, name := range allSchemaNames {
		id, err := addEmbeddedSchema(compiler, name)
		if err != nil {
			return nil, err
		}
		resourceIDs[name] = id
	}

	compiled := make(map[string]*jsonschema.Schema, len(allSchemaNames))
	for _, name := range allSchemaNames {
		schema, err := compiler.Compile(resourceIDs[name])
		if err != nil {
			return nil, fmt.Errorf("compile schema %s: %w", name, err)
		}
		compiled[name] = schema
	}

	return &Validator{schemas: compiled}, nil
}

func addEmbeddedSchema(compiler *jsonschema.Compiler, name string) (string, error) {
	raw, err := fs.ReadFile(SchemaFS, "schemas/"+name)
	if err != nil {
		return "", fmt.Errorf("read embedded schema %s: %w", name, err)
	}

	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		return "", fmt.Errorf("parse embedded schema %s: %w", name, err)
	}

	docMap, ok := doc.(map[string]any)
	if !ok {
		return "", fmt.Errorf("embedded schema %s is not a JSON object", name)
	}

	id, ok := docMap["$id"].(string)
	if !ok || id == "" {
		return "", fmt.Errorf("embedded schema %s missing non-empty $id", name)
	}

	if err := compiler.AddResource(id, doc); err != nil {
		return "", fmt.Errorf("register schema resource %s: %w", name, err)
	}
	return id, nil
}

// ValidateJSON validates raw JSON bytes against the named embedded schema.
func (v *Validator) ValidateJSON(schemaName string, raw []byte) error {
	schema, ok := v.schemas[schemaName]
	if !ok {
		return fmt.Errorf("unknown schema %q", schemaName)
	}

	value, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		return fmt.Errorf("decode JSON for %s: %w", schemaName, err)
	}

	if err := schema.Validate(value); err != nil {
		return fmt.Errorf("validate against %s: %w", schemaName, err)
	}
	return nil
}

// ValidatePluginManifest validates a PluginManifest JSON payload and cross-field rules.
func (v *Validator) ValidatePluginManifest(raw []byte) error {
	if err := v.ValidateJSON(SchemaPluginManifest, raw); err != nil {
		return err
	}

	var manifest PluginManifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return fmt.Errorf("decode PluginManifest: %w", err)
	}
	if manifest.MaxCoreDocumentSchemaVersion < manifest.MinCoreDocumentSchemaVersion {
		return errors.New("maxCoreDocumentSchemaVersion must be >= minCoreDocumentSchemaVersion")
	}
	return nil
}

// ValidateBrowseResponse validates a BrowseResponse JSON payload.
func (v *Validator) ValidateBrowseResponse(raw []byte) error {
	return v.ValidateJSON(SchemaBrowseResponse, raw)
}

// ValidateSettingsSchema validates a SettingsSchema JSON payload.
func (v *Validator) ValidateSettingsSchema(raw []byte) error {
	return v.ValidateJSON(SchemaSettingsSchema, raw)
}

// ValidateLongMorseDocument validates a LongMorseDocument JSON payload.
func (v *Validator) ValidateLongMorseDocument(raw []byte) error {
	return v.ValidateJSON(SchemaLongMorseDocument, raw)
}

// HelpDocument mirrors HelpDocument v1 rendered in Menu -> Help & About.
type HelpDocument struct {
	SchemaVersion int           `json:"schemaVersion"`
	Language      string        `json:"language"`
	Title         string        `json:"title,omitempty"`
	Intro         []HelpBlock   `json:"intro,omitempty"`
	Sections      []HelpSection `json:"sections"`
}

// HelpSection represents one collapsible section inside HelpDocument.
type HelpSection struct {
	ID     string      `json:"id"`
	Title  string      `json:"title"`
	Blocks []HelpBlock `json:"blocks"`
}

// HelpBlock represents a paragraph, nested list, or note callout in a HelpDocument.
type HelpBlock struct {
	Kind    string         `json:"kind"`
	Runs    []HelpRun      `json:"runs,omitempty"`
	Ordered *bool          `json:"ordered,omitempty"`
	Items   []HelpListItem `json:"items,omitempty"`
	Tone    string         `json:"tone,omitempty"`
}

// HelpListItem represents a single list entry with optional nested sub-list.
type HelpListItem struct {
	Runs     []HelpRun    `json:"runs"`
	Children *HelpSublist `json:"children,omitempty"`
}

// HelpSublist represents a nested ordered or unordered list under a HelpListItem.
type HelpSublist struct {
	Ordered bool           `json:"ordered"`
	Items   []HelpListItem `json:"items"`
}

// HelpRun represents an inline run inside HelpDocument blocks and list items.
type HelpRun struct {
	Kind string `json:"kind"`
	Text string `json:"text"`
	Href string `json:"href,omitempty"`
}

// ValidateWorkOutlineResponse validates a WorkOutlineResponse JSON payload.
func (v *Validator) ValidateWorkOutlineResponse(raw []byte) error {
	return v.ValidateJSON(SchemaWorkOutlineResponse, raw)
}

// ValidateHelpDocument validates a HelpDocument JSON payload.
func (v *Validator) ValidateHelpDocument(raw []byte) error {
	return v.ValidateJSON(SchemaHelpDocument, raw)
}
