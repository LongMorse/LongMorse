import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, "../..");
const schemasDir = path.join(repoRoot, "contracts", "schemas");
const fixturesDir = path.join(repoRoot, "contracts", "fixtures");

function loadJSON(filePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
}

function createValidator(): Ajv2020 {
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  (addFormats as unknown as (instance: Ajv2020) => void)(ajv);

  const schemaFiles = [
    "SettingsSchema.schema.json",
    "PluginManifest.schema.json",
    "BrowseResponse.schema.json",
    "LongMorseDocument.schema.json",
    "WorkOutlineResponse.schema.json",
    "HelpDocument.schema.json",
  ];

  for (const file of schemaFiles) {
    ajv.addSchema(loadJSON(path.join(schemasDir, file)));
  }
  return ajv;
}

const SCHEMA_IDS = {
  manifest: "https://longmorse.net/schemas/v1/PluginManifest.schema.json",
  browse: "https://longmorse.net/schemas/v1/BrowseResponse.schema.json",
  settings: "https://longmorse.net/schemas/v1/SettingsSchema.schema.json",
  document: "https://longmorse.net/schemas/v1/LongMorseDocument.schema.json",
  workOutline: "https://longmorse.net/schemas/v1/WorkOutlineResponse.schema.json",
  helpDocument: "https://longmorse.net/schemas/v1/HelpDocument.schema.json",
} as const;

void test("offline-guard blocks unmocked network fetch", async () => {
  await assert.rejects(
    () => globalThis.fetch("https://example.com/blocked"),
    /Network fetch\(\) is blocked in offline unit tests/,
  );
});

void test("golden valid and invalid contract fixtures", () => {
  const ajv = createValidator();

  const cases: Array<{ name: string; schemaId: string; fixture: string; expected: boolean }> = [
    { name: "manifest.valid.json", schemaId: SCHEMA_IDS.manifest, fixture: "manifest.valid.json", expected: true },
    { name: "manifest.invalid.json", schemaId: SCHEMA_IDS.manifest, fixture: "manifest.invalid.json", expected: false },
    { name: "browse.valid.json", schemaId: SCHEMA_IDS.browse, fixture: "browse.valid.json", expected: true },
    { name: "browse.invalid.json", schemaId: SCHEMA_IDS.browse, fixture: "browse.invalid.json", expected: false },
    { name: "settings_schema.valid.json", schemaId: SCHEMA_IDS.settings, fixture: "settings_schema.valid.json", expected: true },
    { name: "settings_schema.invalid.json", schemaId: SCHEMA_IDS.settings, fixture: "settings_schema.invalid.json", expected: false },
    { name: "document.valid.json", schemaId: SCHEMA_IDS.document, fixture: "document.valid.json", expected: true },
    { name: "document.invalid.json", schemaId: SCHEMA_IDS.document, fixture: "document.invalid.json", expected: false },
    { name: "work_outline.valid.json", schemaId: SCHEMA_IDS.workOutline, fixture: "work_outline.valid.json", expected: true },
    { name: "work_outline.invalid.json", schemaId: SCHEMA_IDS.workOutline, fixture: "work_outline.invalid.json", expected: false },
  ];

  for (const tc of cases) {
    const validate = ajv.getSchema(tc.schemaId);
    assert.ok(validate, `missing compiled schema ${tc.schemaId}`);
    const payload = loadJSON(path.join(fixturesDir, tc.fixture));
    const ok = validate(payload);
    assert.equal(ok, tc.expected, `${tc.name} failed expectation: ${ajv.errorsText(validate.errors)}`);
  }
});

void test("targeted contract rejections match Go validation", () => {
  const ajv = createValidator();
  const validateDoc = ajv.getSchema(SCHEMA_IDS.document);
  const validateBrowse = ajv.getSchema(SCHEMA_IDS.browse);
  const validateSettings = ajv.getSchema(SCHEMA_IDS.settings);
  assert.ok(validateDoc && validateBrowse && validateSettings);

  const validDoc = loadJSON(path.join(fixturesDir, "document.valid.json"));

  assert.equal(validateDoc({ ...validDoc, schemaVersion: 2 }), false, "reject unknown schemaVersion");
  assert.equal(
    validateDoc({ ...validDoc, blocks: [{ blockId: "b-1", kind: "table" }] }),
    false,
    "reject invalid block kind",
  );
  assert.equal(
    validateDoc({ ...validDoc, blocks: [{ kind: "divider" }] }),
    false,
    "reject missing blockId",
  );
  for (const badProsign of ["A", "ABCDEFGHI", "<AR>", "A B"]) {
    assert.equal(
      validateDoc({
        ...validDoc,
        blocks: [{ blockId: "b-p", kind: "prose", runs: [{ kind: "prosign", prosign: badProsign }] }],
      }),
      false,
      `reject invalid prosign ${badProsign}`,
    );
  }

  assert.equal(
    validateBrowse({
      nodes: [{ id: "u1", kind: "unit", title: "Unit", workTitle: "Work" }],
    }),
    false,
    "reject missing workId",
  );

  assert.equal(
    validateSettings({
      type: "object",
      properties: {
        nested: { type: "object", scope: "global", label: "Nested" },
      },
    }),
    false,
    "reject nested object setting",
  );

  assert.equal(
    validateBrowse({
      nodes: [
        {
          id: "g1",
          kind: "group",
          title: "Group",
          workId: "w1",
          workTitle: "Work",
          canonicalWorkId: "Bad Space",
        },
      ],
    }),
    false,
    "reject invalid canonicalWorkId",
  );

  assert.equal(
    validateBrowse({
      nodes: [
        {
          id: "g1",
          kind: "group",
          title: "Group",
          workId: "w1",
          workTitle: "Work",
          topBarNavDepth: 3,
        },
      ],
    }),
    true,
    "allow topBarNavDepth=3",
  );

  assert.equal(
    validateBrowse({
      nodes: [
        {
          id: "g1",
          kind: "group",
          title: "Group",
          workId: "w1",
          workTitle: "Work",
          topBarNavDepth: 4,
        },
      ],
    }),
    false,
    "reject topBarNavDepth=4",
  );

  const validateOutlineDepth = ajv.getSchema(SCHEMA_IDS.workOutline);
  assert.ok(validateOutlineDepth);
  assert.equal(
    validateOutlineDepth({
      workId: "w1",
      workTitle: "Work",
      topBarNavDepth: 3,
      nodes: [{ nodeId: "w1/u1", kind: "unit", title: "Unit 1", unitId: "w1/u1" }],
    }),
    true,
    "allow topBarNavDepth=3 in WorkOutlineResponse",
  );
  assert.equal(
    validateOutlineDepth({
      workId: "w1",
      workTitle: "Work",
      topBarNavDepth: 4,
      nodes: [{ nodeId: "w1/u1", kind: "unit", title: "Unit 1", unitId: "w1/u1" }],
    }),
    false,
    "reject topBarNavDepth=4 in WorkOutlineResponse",
  );

  assert.equal(
    validateBrowse({
      nodes: [
        {
          id: "u1",
          kind: "unit",
          title: "A Christmas Carol",
          workId: "gutenberg/24022",
          workTitle: "A Christmas Carol",
          editionDetail: "PG #24022 · Illus. Rackham · 151 KB",
        },
      ],
    }),
    true,
    "accept valid editionDetail",
  );

  for (const [label, badDetail] of [
    ["empty editionDetail", ""],
    ["oversized editionDetail", "a".repeat(257)],
  ] as const) {
    assert.equal(
      validateBrowse({
        nodes: [
          {
            id: "u1",
            kind: "unit",
            title: "A Christmas Carol",
            workId: "gutenberg/24022",
            workTitle: "A Christmas Carol",
            editionDetail: badDetail,
          },
        ],
      }),
      false,
      `reject ${label}`,
    );
  }

  const validateOutline = ajv.getSchema(SCHEMA_IDS.workOutline);
  assert.ok(validateOutline);
  assert.equal(
    validateOutline({
      workId: "ed-a",
      workTitle: "Work A",
      nodes: [{ nodeId: "u1", kind: "unit", title: "Ch 1" }],
    }),
    false,
    "reject outline unit missing unitId",
  );
  assert.equal(
    validateOutline({
      workId: "ed-a",
      workTitle: "Work A",
      nodes: [{ nodeId: "u1", kind: "unit", title: "Ch 1", unitId: "u1", children: [] }],
    }),
    false,
    "reject outline unit with children",
  );
  assert.equal(
    validateOutline({
      workId: "ed-a",
      workTitle: "Work A",
      nodes: [{ nodeId: "g1", kind: "group", title: "Part 1", unitId: "u1" }],
    }),
    false,
    "reject outline group with unitId",
  );
  assert.equal(
    validateOutline({
      workId: "ed-a",
      workTitle: "Work A",
      nodes: [{ nodeId: "u1", kind: "unit", title: "Ch 1", unitId: "u1", canonicalUnitKey: "Bad Key" }],
    }),
    false,
    "reject invalid canonicalUnitKey",
  );

  const validateHelp = ajv.getSchema(SCHEMA_IDS.helpDocument);
  assert.ok(validateHelp);
  assert.equal(
    validateHelp({
      schemaVersion: 1,
      language: "en",
      title: "Guide",
      intro: [{ kind: "paragraph", runs: [{ kind: "text", text: "Intro" }] }],
      sections: [
        {
          id: "controls",
          title: "Controls",
          blocks: [
            {
              kind: "list",
              ordered: false,
              items: [
                {
                  runs: [{ kind: "strong", text: "Link" }, { kind: "link", text: "home", href: "https://longmorse.net/" }],
                  children: {
                    ordered: true,
                    items: [{ runs: [{ kind: "code", text: "<AA>" }] }],
                  },
                },
              ],
            },
            { kind: "note", tone: "warning", runs: [{ kind: "text", text: "Careful" }] },
          ],
        },
      ],
    }),
    true,
    "accept valid HelpDocument",
  );
  assert.equal(
    validateHelp({
      schemaVersion: 1,
      language: "en",
      sections: [
        {
          id: "s1",
          title: "S1",
          blocks: [{ kind: "paragraph", runs: [{ kind: "link", text: "x", href: "javascript:alert(1)" }] }],
        },
      ],
    }),
    false,
    "reject javascript: HelpDocument link",
  );

  // visibleForWork and affectsOutline on SettingsSchema
  assert.equal(
    validateSettings({
      type: "object",
      properties: {
        f: {
          type: "boolean",
          scope: "thread",
          label: "Exact",
          default: true,
          visibleForWork: { canonicalWorkId: "reading-plan/five-day-2027" },
          affectsOutline: true,
        },
      },
    }),
    true,
    "allow exact visibleForWork and affectsOutline",
  );
  assert.equal(
    validateSettings({
      type: "object",
      properties: {
        f: {
          type: "boolean",
          scope: "global",
          label: "Prefix",
          default: false,
          visibleForWork: { canonicalWorkIdPrefix: "reading-plan/" },
          affectsOutline: false,
        },
      },
    }),
    true,
    "allow prefix visibleForWork and affectsOutline=false",
  );
  for (const [label, field] of [
    ["empty visibleForWork", { type: "boolean", scope: "thread", label: "X", default: true, visibleForWork: {} }],
    [
      "both visibleForWork keys",
      {
        type: "boolean",
        scope: "thread",
        label: "X",
        default: true,
        visibleForWork: { canonicalWorkId: "a", canonicalWorkIdPrefix: "a/" },
      },
    ],
    [
      "invalid visibleForWork pattern",
      { type: "boolean", scope: "thread", label: "X", default: true, visibleForWork: { canonicalWorkId: "Bad Space" } },
    ],
    [
      "unknown visibleForWork key",
      { type: "boolean", scope: "thread", label: "X", default: true, visibleForWork: { workId: "a" } },
    ],
    [
      "non-boolean affectsOutline",
      { type: "boolean", scope: "thread", label: "X", default: true, affectsOutline: "yes" },
    ],
  ] as const) {
    assert.equal(
      validateSettings({ type: "object", properties: { f: field } }),
      false,
      `reject ${label}`,
    );
  }
});
