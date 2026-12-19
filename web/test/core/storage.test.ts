import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPluginBrowseParams,
  createDefaultSyncedSettings,
} from "../../src/core/storage.js";
import type { SettingsSchema } from "../../src/core/types.js";

test("storage: buildPluginBrowseParams encodes sorted scope and field_* params alongside plugin settings", () => {
  const schema: SettingsSchema = {
    type: "object",
    properties: {
      edition: {
        type: "enum",
        scope: "thread",
        label: "Edition",
        options: [
          { value: "classic", label: "Classic" },
          { value: "modern", label: "Modern" },
        ],
        default: "modern",
      },
      markers: {
        type: "boolean",
        scope: "global",
        label: "Markers",
        presentation: { annotationType: "marker", whenFalse: "hide" },
        default: true,
      },
    },
  };
  const synced = createDefaultSyncedSettings();
  const thread = {
    language: "en",
    pluginSettings: { edition: "classic" },
  };

  const params = buildPluginBrowseParams(
    "epub",
    schema,
    synced,
    thread,
    undefined,
    "  whale  ",
    "n/opds-main/cursor1",
    "  opds-main ",
    {
      title: "  Moby Dick ",
      empty: "   ",
      author: "Melville",
      blank: "",
    },
  );

  assert.equal(params.get("epub.edition"), "classic");
  assert.equal(params.get("epub.markers"), null);
  assert.equal(params.get("node"), null);
  assert.equal(params.get("q"), "whale");
  assert.equal(params.get("cursor"), "n/opds-main/cursor1");
  assert.equal(params.get("scope"), "opds-main");
  assert.equal(params.get("field_author"), "Melville");
  assert.equal(params.get("field_title"), "Moby Dick");
  assert.equal(params.has("field_empty"), false);
  assert.equal(params.has("field_blank"), false);

  // Verify deterministic key ordering: plugin settings first, then q, cursor, scope, sorted fields.
  assert.deepEqual([...params.keys()], [
    "epub.edition",
    "q",
    "cursor",
    "scope",
    "field_author",
    "field_title",
  ]);
});

test("storage: buildPluginBrowseParams supports filter-only queries and omits whitespace scope/q", () => {
  const synced = createDefaultSyncedSettings();
  const params = buildPluginBrowseParams(
    "epub",
    undefined,
    synced,
    null,
    undefined,
    "   ",
    undefined,
    "   ",
    {
      subject: "Poetry",
      language: "  en ",
      ignored: "\t\n ",
    },
  );

  assert.equal(params.has("q"), false);
  assert.equal(params.has("scope"), false);
  assert.deepEqual([...params.entries()], [
    ["field_language", "en"],
    ["field_subject", "Poetry"],
  ]);
});
