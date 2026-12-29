import assert from "node:assert/strict";
import test from "node:test";
import { resolveSessionAbbreviations } from "../../src/core/abbreviations.js";
import { CORE_DOC_SCHEMA_VERSION } from "../../src/core/constants.js";
import {
  computeEffectiveRampSec,
  encodeProsignElements,
  encodeTextToCharacters,
  lookupMorse,
  normalizeMorseText,
  OMITTABLE_PUNCTUATION,
  parseSeparatorSpec,
  resolveTiming,
  stripOmittedPunctuation,
  validateParagraphSeparator,
  validatePoetryLineSeparator,
} from "../../src/core/morse.js";
import {
  advanceReveal,
  assembleLastSentenceRuns,
  assembleTranscriptRuns,
  assembleTranscriptText,
  beginScrub,
  commitPendingSeek,
  computeProgress,
  computeResumeTokenIndex,
  createPlaybackState,
  endScrub,
  endUnit,
  formatMMSS,
  getAnchorTokenIndex,
  isCurrentEpoch,
  jumpToUnitStart,
  loadTimeline,
  pause,
  play,
  rebuildTimelinePreservingSentence,
  rebuildTimelinePreservingToken,
  recordScheduledWindow,
  selectDefaultUnitNode,
  setExposeBeforePlaying,
  shouldAutoAdvanceAfterUnit,
  shouldStepToNextUnit,
  shouldStepToPreviousUnit,
  shouldStepWordToNextUnit,
  shouldStepWordToPreviousUnit,
  stepSentenceBackward,
  stepSentenceForward,
  stepWord,
  undoUnitStart,
  updateScrubByDeltaY,
} from "../../src/core/playback.js";
import { assignSentences } from "../../src/core/sentences.js";
import {
  buildUnitTransitionPrefix,
  compileUnitTimeline,
  findAlignedTokenIndex,
} from "../../src/core/timeline.js";
import {
  isAppError,
  type CatalogNodeRecord,
  type LongMorseDocument,
} from "../../src/core/types.js";

test("morse: lookupMorse, normalizeMorseText, resolveTiming, separators, and encodeTextToCharacters", () => {
  assert.equal(lookupMorse(""), undefined);
  assert.equal(lookupMorse("a"), ".-");
  assert.equal(lookupMorse("Á"), ".-");
  assert.equal(lookupMorse("—"), "-....-");
  assert.equal(lookupMorse("☃"), undefined);

  const norm = normalizeMorseText("“Café” — façade Æsop & 日本語!");
  assert.ok(norm.text.includes('"Café"'));
  assert.ok(norm.text.includes("facade"));
  assert.ok(norm.text.includes("Aesop"));
  assert.ok(norm.warnings.length > 0);

  assert.equal(normalizeMorseText('Who said--"Two').text, 'Who said - "Two');
  assert.equal(normalizeMorseText("and I--").text, "and I -");
  assert.equal(normalizeMorseText("dedicate -- we --- all").text, "dedicate - we - all");
  assert.equal(normalizeMorseText("battle-field").text, "battle-field");

  const dashTimeline = compileUnitTimeline({
    schemaVersion: 1,
    pluginId: "demo-src",
    unitId: "dash-test",
    parserVersion: 1,
    language: "en",
    title: "Dash Test",
    role: "bodymatter",
    blocks: [
      {
        blockId: "b-0001",
        kind: "prose",
        runs: [{ kind: "text", text: 'Who said--"Two' }],
      },
    ],
    warnings: [],
  });
  assert.deepEqual(
    dashTimeline.tokens.map((t) => t.text),
    ["Who", "said", "-", '"Two'],
  );

  const t1 = resolveTiming({ charWpm: 20 });
  assert.ok(Math.abs(t1.ditSec - 0.06) < 1e-9);
  assert.equal(t1.spaceDitSec, t1.ditSec);
  assert.equal(t1.additionalWordSpaceSec, 0);

  const t2 = resolveTiming({
    charWpm: 25,
    effectiveWpm: 12,
    additionalWordSpaceSec: 0.4,
  });
  assert.ok(t2.spaceDitSec > t2.ditSec);
  assert.equal(t2.additionalWordSpaceSec, 0.4);

  assert.equal(computeEffectiveRampSec(0, 20), 0);
  assert.ok(computeEffectiveRampSec(0.05, 20, 0.01) <= 0.01);

  assert.equal(validateParagraphSeparator("").errorCode, "empty");
  assert.equal(validatePoetryLineSeparator("").valid, true);
  assert.equal(validateParagraphSeparator("=".repeat(33)).errorCode, "too-long");
  assert.equal(validateParagraphSeparator("<AA>".repeat(9)).errorCode, "too-long");
  assert.equal(validateParagraphSeparator("<AA>".repeat(8)).valid, true);
  assert.equal(validateParagraphSeparator("a b").errorCode, "contains-space");
  assert.equal(validateParagraphSeparator("<A B>").errorCode, "contains-space");
  assert.equal(validateParagraphSeparator("☃").errorCode, "unsupported-char");
  assert.equal(validateParagraphSeparator("==").valid, true);
  assert.equal(validatePoetryLineSeparator("<AA>").valid, true);
  assert.equal(validatePoetryLineSeparator("~<aa>~").valid, true);
  assert.equal(validateParagraphSeparator("<AA").errorCode, "unclosed-prosign");
  assert.equal(validateParagraphSeparator("<A<B>>").errorCode, "unclosed-prosign");
  assert.equal(validateParagraphSeparator("AA>").errorCode, "unexpected-close-prosign");
  assert.equal(validateParagraphSeparator("<>").errorCode, "prosign-length");
  assert.equal(validateParagraphSeparator("<A>").errorCode, "prosign-length");
  assert.equal(validateParagraphSeparator("<ABCDEFGHI>").errorCode, "prosign-length");
  assert.equal(validateParagraphSeparator("<A~>").errorCode, "prosign-invalid-char");
  assert.equal(validateParagraphSeparator("<A☃>").errorCode, "prosign-invalid-char");

  assert.equal(parseSeparatorSpec("").kind, "empty");
  assert.equal(parseSeparatorSpec("~~").kind, "silent");
  const keyedSep = parseSeparatorSpec("~<AA>~");
  assert.equal(keyedSep.kind, "keyed");
  assert.equal(keyedSep.encodedSource, "<AA>");
  assert.equal(keyedSep.displayText, "<AA>");
  assert.ok(keyedSep.leadingPauseDits > 0);
  assert.ok(keyedSep.trailingPauseDits > 0);

  // <AA> encodes as one CharacterElements (.-.-, 1-dit intra-gaps = 11 dits total)
  const aaEl = encodeProsignElements("AA", 0, 0);
  assert.ok(aaEl);
  assert.equal(aaEl.elements.length, 4);
  assert.equal(aaEl.endDit, 11);
  assert.equal(encodeProsignElements("A", 0, 0), null);
  assert.equal(encodeProsignElements("A~", 0, 0), null);
  assert.equal(encodeProsignElements("A☃", 0, 0), null);

  // allowProsigns=false ignores <>, allowProsigns=true encodes <AA> as single character element
  const proseBrackets = encodeTextToCharacters("a<AA>b", 0, 0, false);
  assert.equal(proseBrackets.characters.length, 4);
  const prosignText = encodeTextToCharacters("<AA> <BT>", 0, 2, true);
  assert.equal(prosignText.characters.length, 2);
  assert.equal(prosignText.characters[0]?.elements.length, 4);
  assert.equal(prosignText.characters[1]?.precededByWordSpace, true);

  const encoded = encodeTextToCharacters("CQ~DE W1AW", 0, 2);
  assert.ok(encoded.characters.length > 0);
  assert.ok(encoded.endDit > 0);
});

test("sentences: handles endings, quotes, ellipsis, and boundaries", () => {
  const { sentences } = assignSentences([
    { kind: "separator", text: "==", blockBoundaryAfter: false },
    { kind: "word", text: '""', blockBoundaryAfter: false },
    { kind: "word", text: "One...", blockBoundaryAfter: false },
    { kind: "word", text: "two", blockBoundaryAfter: false },
    { kind: "word", text: 'waits."', blockBoundaryAfter: true },
    { kind: "word", text: "Next", blockBoundaryAfter: false },
    { kind: "word", text: "line!", blockBoundaryAfter: true },
    {
      kind: "header",
      text: "Header",
      standaloneSentence: true,
      blockBoundaryAfter: true,
    },
  ]);
  assert.equal(sentences.length, 3);
  assert.equal(sentences[0]?.startTokenIndex, 0);
  assert.equal(sentences[0]?.endTokenIndex, 4);
  assert.equal(sentences[2]?.startTokenIndex, 7);
});

test("timeline: compiles header.announceInMorse, heading, divider, poetry, and annotations", () => {
  const sampleDoc: LongMorseDocument = {
    schemaVersion: CORE_DOC_SCHEMA_VERSION,
    pluginId: "demo-src",
    unitId: "unit-1",
    parserVersion: 1,
    language: "en",
    title: "Chapter 1",
    role: "bodymatter",
    header: { display: "Chapter One", announceInMorse: "Chapter One" },
    blocks: [
      {
        blockId: "h1",
        kind: "heading",
        level: 2,
        runs: [{ kind: "text", text: "The Opening" }],
      },
      {
        blockId: "p1",
        kind: "prose",
        runs: [
          {
            kind: "annotation",
            annotationType: "sectionMarker",
            label: "1",
            playability: "visual-only",
          },
          { kind: "text", text: "Good morning friend." },
          {
            kind: "annotation",
            annotationType: "noteRef",
            label: "note1",
            playability: "keyed",
          },
          { kind: "text", text: "Listen now." },
        ],
      },
      { blockId: "d1", kind: "divider" },
      {
        blockId: "v1",
        kind: "poetry",
        lines: [
          [{ kind: "text", text: "Line one" }],
          [{ kind: "text", text: "Line two" }],
        ],
      },
    ],
    warnings: [],
  };

  const sessionMap = resolveSessionAbbreviations([], () => 0, "en");

  // Case A: visual-only hidden, keyed muted
  const hiddenTimeline = compileUnitTimeline(sampleDoc, {
    paragraphSeparator: "==",
    poetryLineSeparator: "|",
    abbreviationOptions: {
      enabled: true,
      showInTranscript: true,
      sessionMap,
    },
    presentationStates: {
      sectionMarker: {
        rule: { annotationType: "sectionMarker", whenFalse: "hide" },
        enabled: false,
      },
      noteRef: {
        rule: { annotationType: "noteRef", whenFalse: "mute" },
        enabled: false,
      },
    },
  });
  assert.equal(
    hiddenTimeline.tokens.some((t) => t.annotationLabel === "1"),
    false,
  );
  assert.equal(
    hiddenTimeline.tokens.some((t) => t.annotationLabel === "note1" && t.text === "note1"),
    false,
  );
  assert.ok(hiddenTimeline.tokens.some((t) => t.dividerBefore === true));
  assert.ok(hiddenTimeline.tokens.some((t) => t.kind === "header"));
  assert.ok(hiddenTimeline.tokens.some((t) => t.headingLevel === 2));

  // Case B: both enabled, keyed annotation produces Morse
  const fullTimeline = compileUnitTimeline(sampleDoc, {
    paragraphSeparator: "==",
    poetryLineSeparator: "",
    presentationStates: {
      sectionMarker: {
        rule: { annotationType: "sectionMarker", whenFalse: "hide" },
        enabled: true,
      },
      noteRef: {
        rule: { annotationType: "noteRef", whenFalse: "mute" },
        enabled: true,
      },
    },
  });
  assert.ok(fullTimeline.tokens.some((t) => t.annotationLabel === "1"));
  assert.ok(
    fullTimeline.tokens.some((t) => t.text === "note1" && t.characters.length > 0),
  );

  // Unsupported schemaVersion throws AppError("PARSE_ERROR")
  assert.throws(
    () => compileUnitTimeline({ ...sampleDoc, schemaVersion: 99 }),
    (err: unknown) => isAppError(err) && err.code === "PARSE_ERROR",
  );

  const prefix = buildUnitTransitionPrefix("~==", { extraWordSpaceDits: 1 });
  assert.ok(prefix.leadingGapDits > 0);
  assert.ok(prefix.items.length > 0);

  const silentPrefix = buildUnitTransitionPrefix("~~", { extraWordSpaceDits: 1 });
  assert.ok(silentPrefix.leadingGapDits > 0);
  assert.equal(silentPrefix.items.length, 0);

  const silentDocTimeline = compileUnitTimeline(sampleDoc, {
    paragraphSeparator: "~~",
    poetryLineSeparator: "~",
  });
  assert.ok(silentDocTimeline.tokens.some((t) => t.trailingNewline));

  // Empty blocks, trailing annotation-only prose, and invalid separator fallback
  const edgeDoc: LongMorseDocument = {
    schemaVersion: 1,
    pluginId: "demo-src",
    unitId: "u-edge",
    parserVersion: 1,
    language: "en",
    title: "Edge",
    role: "bodymatter",
    blocks: [
      { blockId: "e1", kind: "prose", runs: [{ kind: "text", text: "   " }] },
      { blockId: "e2", kind: "heading", level: 3, runs: [{ kind: "text", text: "   " }] },
      { blockId: "e3", kind: "poetry", lines: [[{ kind: "text", text: "  " }]] },
      {
        blockId: "e4",
        kind: "prose",
        runs: [
          { kind: "annotation", annotationType: "tag", label: "A", playability: "visual-only" },
          { kind: "annotation", annotationType: "tag", label: "B", playability: "visual-only" },
        ],
      },
    ],
    warnings: [],
  };
  const edgeTl = compileUnitTimeline(edgeDoc, {
    paragraphSeparator: "invalid sep",
    poetryLineSeparator: "invalid sep",
  });
  assert.equal(edgeTl.tokens.length, 1);
  assert.equal(edgeTl.tokens[0]?.annotationLabel, "A B");

  // Default poetryLineSeparator is <AA> (one single CharacterElements per line break)
  // and plugin-explicit prosign runs encode cleanly while raw <...> in text runs are stripped.
  const prosignDoc: LongMorseDocument = {
    schemaVersion: CORE_DOC_SCHEMA_VERSION,
    pluginId: "demo-src",
    unitId: "u-prosign",
    parserVersion: 1,
    language: "en",
    title: "Prosign Poetry",
    role: "bodymatter",
    blocks: [
      {
        blockId: "p-1",
        kind: "poetry",
        lines: [
          [{ kind: "text", text: "Line <one>" }, { kind: "prosign", prosign: "ar" }],
          [{ kind: "prosign", prosign: "sk", display: "END" }],
        ],
      },
      {
        blockId: "p-2",
        kind: "prose",
        runs: [{ kind: "prosign", prosign: "invalid~prosign" }],
      },
    ],
    warnings: [],
  };
  const prosignTl = compileUnitTimeline(prosignDoc);
  const sep = prosignTl.tokens.find((t) => t.kind === "separator");
  assert.equal(sep?.text, "<AA>");
  assert.equal(sep?.characters.length, 1);
  assert.equal(sep?.characters[0]?.elements.length, 4);
  const arTok = prosignTl.tokens.find((t) => t.text === "<AR>");
  assert.ok(arTok);
  assert.equal(arTok.characters.length, 1);
  const skTok = prosignTl.tokens.find((t) => t.text === "END");
  assert.ok(skTok);
  assert.equal(skTok.characters.length, 1);
  assert.equal(prosignTl.tokens.some((t) => t.text.includes("invalid")), false);
});

test("timeline: visual-only headings do not emit extra paragraph separators", () => {
  const doc: LongMorseDocument = {
    schemaVersion: CORE_DOC_SCHEMA_VERSION,
    pluginId: "bible",
    unitId: "eng_bsb/mat/5",
    parserVersion: 1,
    language: "en",
    title: "Matthew 5",
    role: "bodymatter",
    header: { display: "Matthew 5", announceInMorse: "Matthew 5" },
    blocks: [
      {
        blockId: "h1",
        kind: "heading",
        level: 2,
        runs: [
          {
            kind: "annotation",
            annotationType: "heading",
            label: "The Sermon on the Mount",
            playability: "visual-only",
          },
        ],
      },
      {
        blockId: "h2",
        kind: "heading",
        level: 2,
        runs: [
          {
            kind: "annotation",
            annotationType: "heading",
            label: "The Beatitudes",
            playability: "visual-only",
          },
        ],
      },
      {
        blockId: "p1",
        kind: "prose",
        runs: [{ kind: "text", text: "When Jesus saw the crowds" }],
      },
    ],
    warnings: [],
  };

  const tl = compileUnitTimeline(doc, { paragraphSeparator: "==" });
  const seps = tl.tokens.filter((t) => t.kind === "separator");
  assert.equal(seps.length, 1);
  const headings = tl.tokens.filter((t) => t.headingLevel === 2);
  assert.deepEqual(
    headings.map((h) => h.annotationLabel),
    ["The Sermon on the Mount", "The Beatitudes"],
  );
  assert.deepEqual(
    tl.tokens.map((t) => t.kind),
    ["header", "word", "word", "separator", "word", "word", "word", "word", "word"],
  );
});

test("playback: transitions, reveal modes, scrubbing, undo, rebuild, and transcript helpers", () => {
  const doc: LongMorseDocument = {
    schemaVersion: 1,
    pluginId: "demo",
    unitId: "u1",
    parserVersion: 1,
    language: "en",
    title: "T",
    role: "bodymatter",
    blocks: [
      {
        blockId: "b1",
        kind: "prose",
        runs: [
          {
            kind: "annotation",
            annotationType: "sec",
            label: "1",
            playability: "visual-only",
          },
          { kind: "text", text: "Alpha beta. Gamma delta!" },
        ],
      },
    ],
    warnings: [],
  };
  const timeline = compileUnitTimeline(doc);
  let state = createPlaybackState(timeline, 0);
  assert.equal(state.status, "idle");
  assert.equal(isCurrentEpoch(state, state.sessionEpoch), true);

  state = setExposeBeforePlaying(state, true);
  assert.equal(state.revealedThroughIndex, 0);

  state = play(state);
  assert.equal(state.status, "playing");
  state = recordScheduledWindow(
    state,
    state.sessionEpoch,
    [
      { tokenIndex: 0, endSec: 0.5 },
      { tokenIndex: 1, endSec: 1.0 },
    ],
    true,
    [
      { tokenIndex: 0, startSec: 0.1 },
      { tokenIndex: 1, startSec: 0.6 },
    ],
  );

  const adv1 = advanceReveal(state, 0.7, 0.1, 0.05, [
    { tokenIndex: 2, startSec: 0.72 },
  ]);
  state = adv1.state;
  assert.ok(state.heardThroughIndex >= 0);

  const pausedMid = pause(state);
  assert.equal(pausedMid.status, "paused");
  assert.equal(pause(pausedMid).status, "paused");

  state = play(pausedMid);
  state = recordScheduledWindow(
    state,
    state.sessionEpoch,
    [{ tokenIndex: timeline.tokens.length - 1, endSec: 2.0 }],
    true,
  );
  const advDone = advanceReveal(state, 5.0, 0.1, 0);
  assert.equal(advDone.unitEnded, true);
  assert.equal(advDone.state.status, "ended");

  // Re-playing after end restarts at 0
  let replayed = play(advDone.state);
  assert.equal(replayed.status, "playing");
  assert.equal(replayed.targetTokenIndex, 0);
  replayed = {
    ...replayed,
    heardThroughIndex: timeline.tokens.length - 1,
  };
  assert.equal(pause(replayed).status, "ended");

  state = pause(play(advDone.state));
  assert.equal(computeResumeTokenIndex(play(state)) >= 0, true);
  assert.equal(computeResumeTokenIndex(state) >= 0, true);
  assert.equal(getAnchorTokenIndex(state) >= 0, true);
  assert.equal(shouldStepToPreviousUnit(state), true);

  state = stepSentenceForward(state);
  assert.ok(state.pendingTargetTokenIndex !== null);
  state = commitPendingSeek(state);
  assert.equal(commitPendingSeek(state), state);
  assert.equal(shouldStepToNextUnit(state), true);

  // Stepping forward from the last sentence ends the unit (all tokens revealed), never jumping backwards.
  const endedByForward = stepSentenceForward(state);
  assert.equal(endedByForward.status, "ended");
  assert.equal(endedByForward.revealedThroughIndex, timeline.tokens.length - 1);
  // Stepping forward while already ended remains ended at unit end without jumping backwards.
  const stillEndedByForward = stepSentenceForward(endedByForward);
  assert.equal(stillEndedByForward.status, "ended");
  assert.equal(stillEndedByForward.revealedThroughIndex, timeline.tokens.length - 1);

  state = stepSentenceBackward(state, 1000, { charWpm: 20 });
  state = stepSentenceBackward(state, 1200, { charWpm: 20 });
  assert.ok(state.targetTokenIndex >= 0);
  assert.equal(stepSentenceBackward(endUnit(state), 2000, 0.06).status, "paused");

  const scrubStart = beginScrub(play(state));
  state = updateScrubByDeltaY(scrubStart.state, scrubStart.startWordPos, -36);
  const pausedDuringScrub = pause(state);
  assert.equal(pausedDuringScrub.wasPlayingBeforeScrub, false);
  state = endScrub(state);

  state = jumpToUnitStart(state, 2000);
  assert.equal(state.targetTokenIndex, 0);
  const expiredUndo = undoUnitStart(state, 999999);
  assert.equal(expiredUndo.undoState, null);
  state = jumpToUnitStart(state, 2000);
  state = undoUnitStart(state, 3000);
  assert.equal(state.undoState, null);

  state = rebuildTimelinePreservingSentence(state, timeline);
  state = rebuildTimelinePreservingToken(play(state), timeline);
  state = rebuildTimelinePreservingToken(endUnit(state), timeline);
  state = endUnit(state);
  assert.equal(state.status, "ended");

  const emptyTl = compileUnitTimeline({
    ...doc,
    blocks: [],
  });
  assert.equal(assembleTranscriptText(emptyTl, 0), "");
  assert.deepEqual(assembleTranscriptRuns(emptyTl, 0), []);
  assert.deepEqual(assembleLastSentenceRuns(emptyTl), []);
  assert.equal(computeProgress(createPlaybackState(emptyTl), { charWpm: 20 }).percent, 0);

  // Exercise empty-timeline & no-change advanceReveal branches in playback.ts
  let emptyState = createPlaybackState(emptyTl);
  emptyState = stepSentenceForward(emptyState);
  emptyState = stepSentenceBackward(emptyState, 0, 0.06);
  assert.equal(shouldStepToPreviousUnit(emptyState), false);
  assert.equal(shouldStepToNextUnit(emptyState), false);
  const emptyScrub = beginScrub(emptyState);
  emptyState = updateScrubByDeltaY(emptyScrub.state, emptyScrub.startWordPos, 20);
  emptyState = endScrub(emptyState);
  assert.equal(endScrub(emptyState), emptyState);

  const pausedAdv = advanceReveal(state, 0, 0.1, 0);
  assert.equal(pausedAdv.revealedChanged, false);
  const noChangeAdv = advanceReveal(play(state), 0, 0.1, 0);
  assert.equal(noChangeAdv.heardChanged, false);

  const heldState = loadTimeline(timeline, { holdInitialReveal: true, exposeWordBeforePlaying: true, autoplay: true });
  assert.equal(heldState.status, "playing");
  assert.equal(heldState.revealedThroughIndex, -1);

  assert.equal(loadTimeline(timeline, { startTokenIndex: 2 }).status, "paused");
  assert.equal(recordScheduledWindow(state, 999999, [], false), state);
  assert.equal(jumpToUnitStart(createPlaybackState(timeline, 1), 1000).targetTokenIndex, 0);
  assert.equal(rebuildTimelinePreservingToken(play(state), emptyTl).status, "ended");
  assert.equal(selectDefaultUnitNode([]), null);
  assert.equal(shouldAutoAdvanceAfterUnit(true, 0, 10, { role: "bodymatter" }), true);

  assert.ok(assembleTranscriptText(timeline, 3).includes("Alpha"));
  assert.ok(assembleTranscriptRuns(timeline, 3).length >= 2);
  assert.ok(assembleLastSentenceRuns(timeline).length >= 1);
  assert.equal(formatMMSS(125), "02:05");
  assert.equal(formatMMSS(-5), "00:00");

  const prog = computeProgress(state, { charWpm: 20, effectiveWpm: 12, additionalWordSpaceSec: 0.2 });
  assert.equal(prog.percent, 100);
  assert.equal(computeProgress(createPlaybackState(timeline, 0), { charWpm: 20, effectiveWpm: 12 }).elapsedSec, 0);

  const picked = selectDefaultUnitNode([
    {
      pluginId: "p",
      nodeId: "n0",
      parentId: null,
      orderIndex: 0,
      kind: "unit",
      title: "Intro",
      workId: "w",
      workTitle: "W",
      unitId: "intro",
      role: "frontmatter",
      origin: "remote",
      pluginRef: "intro",
    },
    {
      pluginId: "p",
      nodeId: "n1",
      parentId: null,
      orderIndex: 1,
      kind: "unit",
      title: "Ch 1",
      workId: "w",
      workTitle: "W",
      unitId: "ch1",
      role: "bodymatter",
      origin: "remote",
      pluginRef: "ch1",
    },
  ]);
  assert.equal(picked?.unitId, "ch1");

  // Ignores "group" nodes even when marked role: "bodymatter" without a unitId.
  const onlyGroups: CatalogNodeRecord[] = [
    {
      pluginId: "epub",
      nodeId: "local:imp1::part-1",
      parentId: null,
      orderIndex: 0,
      kind: "group",
      title: "Part I",
      workId: "local:imp1",
      workTitle: "Grouped Book",
      role: "bodymatter",
      origin: "local",
      pluginRef: "book.epub",
    },
  ];
  assert.equal(selectDefaultUnitNode(onlyGroups), null);

  const groupedPicked = selectDefaultUnitNode([
    onlyGroups[0]!,
    {
      pluginId: "epub",
      nodeId: "local:imp1::cover-note",
      parentId: "local:imp1::part-1",
      orderIndex: 1,
      kind: "unit",
      title: "Preface",
      workId: "local:imp1",
      workTitle: "Grouped Book",
      unitId: "local:imp1/preface",
      role: "frontmatter",
      origin: "local",
      pluginRef: "book.epub",
    },
    {
      pluginId: "epub",
      nodeId: "local:imp1::ch-1",
      parentId: "local:imp1::part-1",
      orderIndex: 2,
      kind: "unit",
      title: "Chapter 1",
      workId: "local:imp1",
      workTitle: "Grouped Book",
      unitId: "local:imp1/ch1",
      role: "bodymatter",
      origin: "local",
      pluginRef: "book.epub",
    },
  ]);
  assert.equal(groupedPicked?.unitId, "local:imp1/ch1");

  const fallbackFront = selectDefaultUnitNode([
    onlyGroups[0]!,
    {
      pluginId: "epub",
      nodeId: "local:imp1::preface",
      parentId: "local:imp1::part-1",
      orderIndex: 1,
      kind: "unit",
      title: "Preface",
      workId: "local:imp1",
      workTitle: "Grouped Book",
      unitId: "local:imp1/preface",
      role: "frontmatter",
      origin: "local",
      pluginRef: "book.epub",
    },
  ]);
  assert.equal(fallbackFront?.unitId, "local:imp1/preface");

  assert.equal(shouldAutoAdvanceAfterUnit(true, 3, 1, { role: "bodymatter" }), true);
  assert.equal(shouldAutoAdvanceAfterUnit(true, 3, 1, { role: "backmatter" }), false);
  assert.equal(shouldAutoAdvanceAfterUnit(false, 3, 0, { role: "bodymatter" }), false);
});

test("playback: stepWord skips separators, reveals final word, and tracks word-level unit boundaries", () => {
  const poetryDoc: LongMorseDocument = {
    schemaVersion: 1,
    pluginId: "text",
    unitId: "en/poetry/sample",
    parserVersion: 1,
    language: "en",
    title: "Sample",
    role: "bodymatter",
    blocks: [
      {
        blockId: "b-0001",
        kind: "poetry",
        lines: [
          [{ kind: "text", text: "I met" }],
          [{ kind: "text", text: "Who said" }],
        ],
      },
    ],
    warnings: [],
  };
  const tl = compileUnitTimeline(poetryDoc, {
    paragraphSeparator: "==",
    poetryLineSeparator: "<AA>",
  });
  // Tokens: [0:"I", 1:"met", 2:"<AA>" separator, 3:"Who", 4:"said"]
  assert.deepEqual(tl.wordTokenIndices, [0, 1, 3, 4]);

  // 1. Default (exposeWordBeforePlaying: false)
  let state = loadTimeline(tl, { exposeWordBeforePlaying: false });
  assert.equal(shouldStepWordToPreviousUnit(state), true);
  assert.equal(shouldStepWordToNextUnit(state), false);

  state = commitPendingSeek(stepWord(state, 1)); // -> word 1 ("met")
  assert.equal(state.targetTokenIndex, 1);
  assert.equal(state.revealedThroughIndex, 0);
  assert.equal(shouldStepWordToPreviousUnit(state), false);

  state = commitPendingSeek(stepWord(state, 1)); // skips separator 2 -> word 3 ("Who")
  assert.equal(state.targetTokenIndex, 3);
  assert.equal(state.revealedThroughIndex, 2);

  state = commitPendingSeek(stepWord(state, 1)); // -> word 4 ("said"), still unrevealed
  assert.equal(state.targetTokenIndex, 4);
  assert.equal(state.revealedThroughIndex, 3);
  assert.equal(shouldStepWordToNextUnit(state), false);
  // While actively playing on the last word, crossing to the next unit happens immediately instead of ending first.
  assert.equal(shouldStepWordToNextUnit(play(state)), true);

  state = commitPendingSeek(stepWord(state, 1)); // reveals word 4 -> ended
  assert.equal(state.status, "ended");
  assert.equal(shouldStepWordToNextUnit(state), true);
  assert.equal(shouldStepWordToPreviousUnit(state), false);
  assert.equal(stepWord(state, 1), state);

  // Step backward from ended -> paused on word 4 ("said"), then word 3 ("Who")
  state = commitPendingSeek(stepWord(state, -1));
  assert.equal(state.status, "paused");
  assert.equal(state.targetTokenIndex, 4);
  state = commitPendingSeek(stepWord(state, -1));
  assert.equal(state.targetTokenIndex, 3);
  state = commitPendingSeek(stepWord(state, -1)); // skips separator 2 -> word 1 ("met")
  assert.equal(state.targetTokenIndex, 1);
  state = commitPendingSeek(stepWord(state, -1)); // -> word 0 ("I")
  assert.equal(state.targetTokenIndex, 0);
  assert.equal(shouldStepWordToPreviousUnit(state), true);

  // 2. With exposeWordBeforePlaying: true, last word is already revealed so next-unit crossing is immediate
  const exposedLast = loadTimeline(tl, {
    startTokenIndex: 4,
    exposeWordBeforePlaying: true,
  });
  assert.equal(exposedLast.revealedThroughIndex, 4);
  assert.equal(shouldStepWordToNextUnit(exposedLast), true);

  // 3. Empty timeline guards
  const emptyTl = compileUnitTimeline({ ...poetryDoc, blocks: [] });
  const emptyState = createPlaybackState(emptyTl);
  assert.equal(shouldStepWordToPreviousUnit(emptyState), false);
  assert.equal(shouldStepWordToNextUnit(emptyState), false);
  assert.equal(stepWord(emptyState, 1).undoState, null);
});

test("timeline: preserves hidden annotation anchors and aligns editions backward by structural priority", () => {
  const docA: LongMorseDocument = {
    schemaVersion: 1,
    pluginId: "canon",
    unitId: "ed-a/ch-1",
    parserVersion: 1,
    language: "en",
    title: "Chapter 1",
    role: "bodymatter",
    blocks: [
      {
        blockId: "b1",
        kind: "prose",
        runs: [
          { kind: "annotation", annotationType: "verse", label: "1", playability: "visual-only" },
          { kind: "text", text: "First sentence words." },
          { kind: "annotation", annotationType: "verse", label: "2", playability: "visual-only" },
          { kind: "text", text: "Second part" },
          { kind: "annotation", annotationType: "footnote", label: "fn-a", playability: "visual-only" },
          { kind: "text", text: "continues here" },
        ],
      },
    ],
    warnings: [],
  };
  const docB: LongMorseDocument = {
    ...docA,
    unitId: "ed-b/ch-1",
    blocks: [
      {
        blockId: "b1",
        kind: "prose",
        runs: [
          { kind: "annotation", annotationType: "verse", label: "1", playability: "visual-only" },
          { kind: "text", text: "Different opening words here" },
          { kind: "annotation", annotationType: "verse", label: "2", playability: "visual-only" },
          { kind: "text", text: "Translated second" },
          { kind: "annotation", annotationType: "footnote", label: "fn-a", playability: "visual-only" },
          { kind: "text", text: "tail words" },
        ],
      },
    ],
  };

  // Even when verse numbers are hidden via presentation toggle, anchors persist on compiled tokens.
  const hiddenPres = {
    verse: { rule: { annotationType: "verse", whenFalse: "hide" as const }, enabled: false },
    footnote: { rule: { annotationType: "footnote", whenFalse: "hide" as const }, enabled: false },
  };
  const tlA = compileUnitTimeline(docA, { presentationStates: hiddenPres });
  const tlB = compileUnitTimeline(docB, { presentationStates: hiddenPres });

  assert.equal(tlA.tokens[0]?.annotationLabel, undefined);
  assert.deepEqual(tlA.tokens[0]?.annotationAnchors, [
    { annotationType: "verse", label: "1" },
  ]);

  // Cursor on "here" (after footnote fn-a, which follows verse 2) prioritizes structural "verse 2" over fn-a.
  const hereIdx = tlA.tokens.findIndex((t) => t.text === "here");
  const verse2InB = tlB.tokens.findIndex((t) =>
    t.annotationAnchors?.some((a) => a.annotationType === "verse" && a.label === "2"),
  );
  assert.ok(hereIdx > 0 && verse2InB > 0);
  assert.equal(findAlignedTokenIndex(tlA, hereIdx, tlB), verse2InB);

  // If verse 3 is missing in target edition, walks backward to verse 2 (nearest prior).
  const docExtraVerse: LongMorseDocument = {
    ...docA,
    blocks: [
      {
        blockId: "b1",
        kind: "prose",
        runs: [
          { kind: "annotation", annotationType: "verse", label: "2", playability: "visual-only" },
          { kind: "text", text: "Two" },
          { kind: "annotation", annotationType: "verse", label: "3", playability: "visual-only" },
          { kind: "text", text: "Three" },
        ],
      },
    ],
  };
  const tlExtra = compileUnitTimeline(docExtraVerse);
  assert.equal(findAlignedTokenIndex(tlExtra, 1, tlB), verse2InB);

  // If no prior annotation matches, falls back cleanly to tokenIndex 0.
  const docUnmatched: LongMorseDocument = {
    ...docA,
    blocks: [
      {
        blockId: "b1",
        kind: "prose",
        runs: [
          { kind: "annotation", annotationType: "verse", label: "99", playability: "visual-only" },
          { kind: "text", text: "Orphan verse" },
        ],
      },
    ],
  };
  assert.equal(findAlignedTokenIndex(compileUnitTimeline(docUnmatched), 1, tlB), 0);
  assert.equal(findAlignedTokenIndex(tlA, 0, compileUnitTimeline({ ...docB, blocks: [] })), 0);

  // Target with tokens but zero annotationAnchors falls back to 0.
  const docNoAnchors: LongMorseDocument = {
    ...docB,
    blocks: [{ blockId: "b1", kind: "prose", runs: [{ kind: "text", text: "Plain only" }] }],
  };
  assert.equal(findAlignedTokenIndex(tlA, hereIdx, compileUnitTimeline(docNoAnchors)), 0);

  // Secondary pass matches non-structural annotation when no structural anchor matches.
  const docFnOnly: LongMorseDocument = {
    ...docB,
    blocks: [
      {
        blockId: "b1",
        kind: "prose",
        runs: [
          { kind: "annotation", annotationType: "verse", label: "99", playability: "visual-only" },
          { kind: "text", text: "Skip" },
          { kind: "annotation", annotationType: "fn", label: "a", playability: "visual-only" },
          { kind: "text", text: "Note target" },
        ],
      },
    ],
  };
  const tlFnTarget = compileUnitTimeline(docFnOnly, { presentationStates: hiddenPres });
  const noteTargetIdx = tlFnTarget.tokens.findIndex((t) => t.text === "Note");
  const docSrcMixed: LongMorseDocument = {
    ...docA,
    blocks: [
      {
        blockId: "b1",
        kind: "prose",
        runs: [
          { kind: "annotation", annotationType: "verse", label: "77", playability: "visual-only" },
          { kind: "annotation", annotationType: "fn", label: "a", playability: "visual-only" },
          { kind: "text", text: "Word" },
        ],
      },
    ],
  };
  assert.equal(findAlignedTokenIndex(compileUnitTimeline(docSrcMixed), 0, tlFnTarget), noteTargetIdx);

  // Two consecutive blocks with empty first block hit rawTokens.length === 0 guard in applyParagraphSeparator.
  const tlLeadingEmpty = compileUnitTimeline({
    ...docA,
    blocks: [
      { blockId: "e0", kind: "prose", runs: [{ kind: "text", text: "   " }] },
      { blockId: "p1", kind: "prose", runs: [{ kind: "text", text: "Start" }] },
    ],
  });
  assert.equal(tlLeadingEmpty.tokens[0]?.text, "Start");
});

test("playback: shouldAutoAdvanceAfterUnit stops at parent group boundaries and allows intra-group advance", () => {
  assert.equal(
    shouldAutoAdvanceAfterUnit(
      true,
      5,
      0,
      { role: "bodymatter", parentId: "ed-a::g1" },
      { parentId: "ed-a::g1" },
    ),
    true,
  );
  assert.equal(
    shouldAutoAdvanceAfterUnit(
      true,
      5,
      0,
      { role: "bodymatter", parentId: "ed-a::g2" },
      { parentId: "ed-a::g1" },
    ),
    false,
  );
});

test("timeline: omitPunctuation strips word keying only, preserves visual text, headers, and separators", () => {
  assert.equal(OMITTABLE_PUNCTUATION.length, 18);
  assert.equal(
    stripOmittedPunctuation("don't, stop!", new Set([",", "'"])),
    "dont stop!",
  );

  const doc: LongMorseDocument = {
    schemaVersion: CORE_DOC_SCHEMA_VERSION,
    pluginId: "bible",
    unitId: "u-punct",
    parserVersion: 1,
    language: "en",
    title: "Genesis 1:1-5",
    role: "bodymatter",
    header: { display: "Genesis 1:1-5", announceInMorse: "Genesis 1:1-5" },
    blocks: [
      {
        blockId: "p1",
        kind: "prose",
        runs: [{ kind: "text", text: "don’t, “stop” — yes." }],
      },
      {
        blockId: "p2",
        kind: "prose",
        runs: [{ kind: "text", text: "Next" }],
      },
    ],
    warnings: [],
  };

  const tl = compileUnitTimeline(doc, {
    paragraphSeparator: "==",
    omitPunctuation: [",", ":", "-", "'", '"'],
  });

  // Header keeps ":" and "-" keyed (identical to encoding "Genesis 1:1-5" directly).
  const hdr = tl.tokens[0];
  assert.equal(hdr?.kind, "header");
  assert.deepEqual(
    hdr?.characters,
    encodeTextToCharacters("Genesis 1:1-5", 0).characters,
  );

  // Separator keeps "=" keyed.
  const sep = tl.tokens.find((t) => t.kind === "separator");
  assert.ok(sep && sep.characters.length > 0);

  // Word tokens keep visual punctuation while omitting selected chars from keying.
  const dont = tl.tokens.find((t) => t.text.startsWith("don"));
  assert.equal(dont?.text, "don't,");
  assert.equal(dont?.characters.length, 4);

  const stop = tl.tokens.find((t) => t.text.includes("stop"));
  assert.equal(stop?.text, '"stop"');
  assert.equal(stop?.characters.length, 4);

  // Standalone omitted punctuation token (em-dash aliased to "-") becomes silent yet remains visible.
  const dash = tl.tokens.find((t) => t.text === "—");
  assert.ok(dash);
  assert.equal(dash.characters.length, 0);

  // Un-omitted "." remains keyed.
  const yes = tl.tokens.find((t) => t.text === "yes.");
  assert.equal(yes?.characters.length, 4);
});
