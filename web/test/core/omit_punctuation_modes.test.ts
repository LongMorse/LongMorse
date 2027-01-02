import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_OMIT_PUNCTUATION_MODES,
  INTER_WORD_GAP_DITS,
  OMITTABLE_PUNCTUATION,
  resolveOmitPunctuationMode,
  stripOmittedPunctuation,
} from "../../src/core/morse.js";
import { normalizeOmittedPunctuationModes } from "../../src/core/storage.js";
import { compileUnitTimeline } from "../../src/core/timeline.js";
import type { LongMorseDocument } from "../../src/core/types.js";

function docWithText(text: string): LongMorseDocument {
  return {
    schemaVersion: 1,
    pluginId: "test",
    unitId: "u1",
    parserVersion: 1,
    language: "en",
    title: "Test",
    role: "bodymatter",
    blocks: [{ blockId: "b1", kind: "prose", runs: [{ kind: "text", text }] }],
    warnings: [],
  };
}

test("Issue #57: DEFAULT_OMIT_PUNCTUATION_MODES covers all 18 OMITTABLE_PUNCTUATION marks", () => {
  assert.equal(OMITTABLE_PUNCTUATION.length, 18);
  for (const ch of OMITTABLE_PUNCTUATION) {
    const mode = DEFAULT_OMIT_PUNCTUATION_MODES[ch];
    assert.ok(mode === "delete" || mode === "space", `missing default for ${ch}`);
  }
  assert.equal(DEFAULT_OMIT_PUNCTUATION_MODES['"'], "delete");
  assert.equal(DEFAULT_OMIT_PUNCTUATION_MODES[":"], "space");
});

test("Issue #57: stripOmittedPunctuation handles delete/space defaults, aliases, positions, and overrides", () => {
  const all = new Set(OMITTABLE_PUNCTUATION);

  // Space-default marks separate strictly medial characters.
  assert.equal(stripOmittedPunctuation("well-known", all), "well known");
  assert.equal(stripOmittedPunctuation("foo\u2014bar", all), "foo bar");
  assert.equal(stripOmittedPunctuation("foo\u2013bar", all), "foo bar");
  assert.equal(stripOmittedPunctuation("and/or", all), "and or");
  assert.equal(stripOmittedPunctuation("foo_bar", all), "foo bar");
  assert.equal(stripOmittedPunctuation("A&B", all), "A B");
  assert.equal(stripOmittedPunctuation("3:16", all), "3 16");
  assert.equal(stripOmittedPunctuation("hello;world", all), "hello world");
  assert.equal(stripOmittedPunctuation("a+b=c", all), "a b c");

  // Repeated/adjacent omitted marks collapse to one space.
  assert.equal(stripOmittedPunctuation("foo--bar", all), "foo bar");
  assert.equal(stripOmittedPunctuation("foo/-bar", all), "foo bar");

  // Leading, trailing, and standalone omitted marks produce no extra spaces.
  assert.equal(stripOmittedPunctuation("-bar", all), "bar");
  assert.equal(stripOmittedPunctuation("foo-", all), "foo");
  assert.equal(stripOmittedPunctuation("---", all), "");
  assert.equal(stripOmittedPunctuation("\u2014", all), "");

  // Delete-default marks (including quotes & typographic aliases) never insert a space.
  assert.equal(stripOmittedPunctuation("don't", all), "dont");
  assert.equal(stripOmittedPunctuation("it\u2019s", all), "its");
  assert.equal(stripOmittedPunctuation('"hello,"', all), "hello");
  assert.equal(stripOmittedPunctuation("\u201chello!\u201d", all), "hello");
  assert.equal(stripOmittedPunctuation("3.14", all), "314");
  assert.equal(stripOmittedPunctuation("1,000", all), "1000");
  assert.equal(stripOmittedPunctuation("(foo-bar)", all), "foo bar");
  assert.equal(stripOmittedPunctuation("$9@x", all), "9x");

  // Explicit overrides invert defaults.
  assert.equal(
    stripOmittedPunctuation("3:16", new Set([":"]), { ":": "delete" }),
    "316",
  );
  assert.equal(
    stripOmittedPunctuation("foo(bar)baz", new Set(["(", ")"]), {
      "(": "space",
      ")": "space",
    }),
    "foo bar baz",
  );

  // Invalid mode falls back to default.
  assert.equal(
    resolveOmitPunctuationMode("-", { "-": "bogus" as "delete" }),
    "space",
  );
});

test("Issue #57: timeline collapses gaps on standalone omitted words and preserves paragraph pauses", () => {
  const baseline = compileUnitTimeline(docWithText("foo bar"), {
    omitPunctuation: ["-"],
  });
  const withHyphen = compileUnitTimeline(docWithText("foo - bar"), {
    omitPunctuation: ["-"],
  });
  const withEmDash = compileUnitTimeline(docWithText("foo \u2014 bar"), {
    omitPunctuation: ["-"],
  });
  assert.equal(withHyphen.totalDits, baseline.totalDits);
  assert.equal(withEmDash.totalDits, baseline.totalDits);
  assert.equal(withHyphen.totalWordSpaces, baseline.totalWordSpaces);
  assert.equal(withEmDash.totalWordSpaces, baseline.totalWordSpaces);

  // Medial hyphen encodes as two words separated by one word space.
  const medial = compileUnitTimeline(docWithText("well-known"), {
    omitPunctuation: ["-"],
  });
  const spaced = compileUnitTimeline(docWithText("well known"), {
    omitPunctuation: ["-"],
  });
  assert.equal(medial.totalDits, spaced.totalDits);
  assert.equal(medial.totalWordSpaces, 1);

  // Leading and trailing standalone omitted tokens do not inflate totalDits.
  const single = compileUnitTimeline(docWithText("foo"), {
    omitPunctuation: ["-"],
  });
  const trailing = compileUnitTimeline(docWithText("foo -"), {
    omitPunctuation: ["-"],
  });
  const leading = compileUnitTimeline(docWithText("- foo"), {
    omitPunctuation: ["-"],
  });
  assert.equal(trailing.totalDits, single.totalDits);
  assert.equal(leading.totalDits, single.totalDits);
  assert.equal(trailing.totalWordSpaces, 0);
  assert.equal(leading.totalWordSpaces, 0);

  // Silent paragraph pause after a standalone omitted token is preserved.
  const twoParas: LongMorseDocument = {
    schemaVersion: 1,
    pluginId: "test",
    unitId: "u2",
    parserVersion: 1,
    language: "en",
    title: "Test",
    role: "bodymatter",
    blocks: [
      { blockId: "b1", kind: "prose", runs: [{ kind: "text", text: "foo -" }] },
      { blockId: "b2", kind: "prose", runs: [{ kind: "text", text: "bar" }] },
    ],
    warnings: [],
  };
  const twoParasBase: LongMorseDocument = {
    ...twoParas,
    blocks: [
      { blockId: "b1", kind: "prose", runs: [{ kind: "text", text: "foo" }] },
      { blockId: "b2", kind: "prose", runs: [{ kind: "text", text: "bar" }] },
    ],
  };
  const pauseWithDash = compileUnitTimeline(twoParas, {
    paragraphSeparator: "silence",
    omitPunctuation: ["-"],
  });
  const pauseBase = compileUnitTimeline(twoParasBase, {
    paragraphSeparator: "silence",
    omitPunctuation: ["-"],
  });
  assert.equal(pauseWithDash.totalDits, pauseBase.totalDits);
  assert.ok(
    pauseWithDash.totalDits > baseline.totalDits - INTER_WORD_GAP_DITS,
    "expected silent paragraph pause preserved",
  );

  // Header is unaffected by omission.
  const withHeader: LongMorseDocument = {
    ...docWithText("a-b"),
    header: { display: "Sec-1", announceInMorse: "Sec-1" },
  };
  const tl = compileUnitTimeline(withHeader, { omitPunctuation: ["-"] });
  assert.equal(
    tl.tokens[0]?.characters.length,
    5,
    "header hyphen must remain keyed (S, E, C, -, 1)",
  );
});

test("Issue #57: normalizeOmittedPunctuationModes validates keys, modes, and prunes defaults", () => {
  assert.deepEqual(normalizeOmittedPunctuationModes(undefined), {});
  assert.deepEqual(normalizeOmittedPunctuationModes(null), {});
  assert.deepEqual(normalizeOmittedPunctuationModes(["-"]), {});
  assert.deepEqual(normalizeOmittedPunctuationModes("space"), {});

  const raw = JSON.parse(
    `{"-":"space",":":"delete","(":"space","x":"space","!":"invalid","__proto__":"space","constructor":"delete"}`,
  );
  const normalized = normalizeOmittedPunctuationModes(raw);
  assert.deepEqual(normalized, {
    ":": "delete",
    "(": "space",
  });
  assert.equal(Object.hasOwn(normalized, "-"), false);
  assert.equal(Object.hasOwn(normalized, "constructor"), false);
});
