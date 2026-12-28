import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPluginBrowseParams,
  createDefaultSyncedSettings,
  encodeContentVariantQuery,
  isFieldVisible,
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

test("storage: visibleForWork filters isFieldVisible, encodeContentVariantQuery, and buildPluginBrowseParams transitively", () => {
  const schema: SettingsSchema = {
    type: "object",
    properties: {
      always: {
        type: "boolean",
        scope: "thread",
        label: "Always",
        default: true,
      },
      exactOpt: {
        type: "boolean",
        scope: "thread",
        label: "Exact Option",
        default: true,
        visibleForWork: { canonicalWorkId: "reading-plan/five-day-2027" },
      },
      prefixTrack: {
        type: "enum",
        scope: "global",
        label: "Track",
        options: [
          { value: "all", label: "All" },
          { value: "ot", label: "OT" },
        ],
        default: "all",
        visibleForWork: { canonicalWorkIdPrefix: "reading-plan/" },
      },
      childOfPrefix: {
        type: "boolean",
        scope: "thread",
        label: "Child",
        default: false,
        visibleWhen: { setting: "prefixTrack", equals: "all" },
      },
    },
  };
  const synced = createDefaultSyncedSettings();
  const thread = {
    language: "en",
    pluginSettings: { exactOpt: false, childOfPrefix: true },
  };

  // Matching exact + prefix Work.
  const exactParams = encodeContentVariantQuery(
    "bible",
    schema,
    synced,
    thread,
    "reading-plan/five-day-2027",
  );
  assert.equal(exactParams.get("bible.always"), "true");
  assert.equal(exactParams.get("bible.exactOpt"), "false");
  assert.equal(exactParams.get("bible.prefixTrack"), "all");
  assert.equal(exactParams.get("bible.childOfPrefix"), "true");
  assert.equal(
    isFieldVisible(
      schema.properties["childOfPrefix"]!,
      "en",
      schema,
      { prefixTrack: "all" },
      "reading-plan/five-day-2027",
    ),
    true,
  );

  // Prefix match without exact match.
  const prefixParams = buildPluginBrowseParams(
    "bible",
    schema,
    synced,
    thread,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "reading-plan/rcl-year-a",
  );
  assert.equal(prefixParams.get("bible.always"), "true");
  assert.equal(prefixParams.get("bible.exactOpt"), null);
  assert.equal(prefixParams.get("bible.prefixTrack"), "all");
  assert.equal(prefixParams.get("bible.childOfPrefix"), "true");

  // Non-matching Work and undefined/empty canonicalWorkId hide exact, prefix, and transitive child.
  for (const wid of ["bible-usx", "", undefined]) {
    const p = encodeContentVariantQuery("bible", schema, synced, thread, wid);
    assert.equal(p.get("bible.always"), "true");
    assert.equal(p.get("bible.exactOpt"), null);
    assert.equal(p.get("bible.prefixTrack"), null);
    assert.equal(p.get("bible.childOfPrefix"), null);
    assert.equal(
      isFieldVisible(schema.properties["exactOpt"]!, "en", schema, {}, wid),
      false,
    );
    assert.equal(
      isFieldVisible(
        schema.properties["childOfPrefix"]!,
        "en",
        schema,
        { prefixTrack: "all" },
        wid,
      ),
      false,
    );
  }
});

test("storage: visibleForWork hides dependsOn children transitively and guards cycles", () => {
  const schema: SettingsSchema = {
    type: "object",
    properties: {
      parent: {
        type: "enum",
        scope: "thread",
        label: "Parent",
        options: [{ value: "a", label: "A" }],
        default: "a",
        visibleForWork: { canonicalWorkId: "reading-plan/five-day-2027" },
      },
      depChild: {
        type: "enum",
        scope: "thread",
        label: "Dependent Child",
        dependsOn: "parent",
        optionsByValue: {
          "*": [{ value: "x", label: "X" }],
        },
        defaultByValue: { "*": "x" },
      },
      cycA: {
        type: "boolean",
        scope: "thread",
        label: "Cycle A",
        default: true,
        visibleWhen: { setting: "cycB", equals: true },
      },
      cycB: {
        type: "boolean",
        scope: "thread",
        label: "Cycle B",
        default: true,
        visibleWhen: { setting: "cycA", equals: true },
      },
    },
  };
  const synced = createDefaultSyncedSettings();
  const thread = { language: "en", pluginSettings: {} };

  assert.equal(
    isFieldVisible(schema.properties["depChild"]!, "en", schema, {}, "other"),
    false,
  );
  assert.equal(
    encodeContentVariantQuery("p", schema, synced, thread, "other").get(
      "p.depChild",
    ),
    null,
  );
  assert.equal(
    isFieldVisible(
      schema.properties["depChild"]!,
      "en",
      schema,
      {},
      "reading-plan/five-day-2027",
    ),
    true,
  );
  // Cycle terminates cleanly instead of overflowing stack.
  assert.equal(
    isFieldVisible(schema.properties["cycA"]!, "en", schema, {}, "other"),
    true,
  );
});
