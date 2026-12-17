import assert from "node:assert/strict";
import test from "node:test";
import {
  applySourceWordCase,
  defaultAbbreviationSettingsForLanguage,
  getAbbreviationSettingsForLanguage,
  getCwAbbreviationCatalog,
  hasCwAbbreviationCatalog,
  normalizeAbbreviationLanguage,
  normalizeDisabledAbbreviationIds,
  resolveSessionAbbreviations,
  transformWordTokenForAbbreviation,
  withAbbreviationSettingsForLanguage,
} from "../../src/core/abbreviations.js";
import {
  detectDefaultLanguage,
  formatCompositeTitle,
  formatSeparatorValidationError,
  getLocale,
  normalizePrimaryLanguage,
  resolveLocalizedLabel,
  resolveUiLocale,
} from "../../src/core/i18n.js";
import { EN_LOCALE } from "../../src/core/locales/en.js";
import { ES_LOCALE } from "../../src/core/locales/es.js";
import {
  validateParagraphSeparator,
  validatePoetryLineSeparator,
} from "../../src/core/morse.js";
import {
  buildPluginBrowseParams,
  createDefaultDeviceSettings,
  createDefaultListeningThread,
  createDefaultSyncedSettings,
  detectDefaultAudioBackend,
  encodeContentVariantQuery,
  isFieldVisible,
  parseClampedSteppedNumber,
  reconcileThreadPluginSettings,
  resolveEnumOptions,
  resolveFieldDefault,
  resolvePresentationStates,
} from "../../src/core/storage.js";
import { createAppError, isAppError, type SettingsSchema } from "../../src/core/types.js";

test("storage: detectDefaultAudioBackend (Firefox + Mobile only) and settings defaults/variant queries", () => {
  assert.equal(
    detectDefaultAudioBackend(
      "Mozilla/5.0 (Android 14; Mobile; rv:128.0) Gecko/128.0 Firefox/128.0",
    ),
    "wav-audio",
  );
  assert.equal(
    detectDefaultAudioBackend(
      "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0",
    ),
    "web-audio",
  );
  assert.equal(
    detectDefaultAudioBackend(
      "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36",
    ),
    "web-audio",
  );

  const dev = createDefaultDeviceSettings("Firefox/128.0 Android", "es-MX");
  assert.equal(dev.audioBackend, "wav-audio");
  assert.equal(dev.defaultThreadPrefs.language, "es");
  assert.equal(dev.defaultThreadPrefs.wpm, 20);

  assert.equal(parseClampedSteppedNumber("25", 5, 60, 1, 20), 25);
  assert.equal(parseClampedSteppedNumber("200", 5, 60, 1, 20), 60);
  assert.equal(parseClampedSteppedNumber("1", 5, 60, 1, 20), 5);
  assert.equal(parseClampedSteppedNumber("12.74", 1, 25, 0.5, 5, 1), 12.5);
  assert.equal(parseClampedSteppedNumber("", 5, 60, 1, 20), 20);
  assert.equal(parseClampedSteppedNumber("12abc", 5, 60, 1, 20), 20);
  assert.equal(parseClampedSteppedNumber("bad", 5, 60, 1, Number.NaN), 5);
  assert.equal(parseClampedSteppedNumber("9".repeat(400), 5, 60, 1, 20), 20);

  const synced = createDefaultSyncedSettings();
  assert.equal(synced.poetryLineSeparator, "<AA>");
  const thread = createDefaultListeningThread({
    id: "t1",
    name: "T1",
    pluginId: "lib",
    workId: "w1",
    workTitle: "W1",
    pluginRef: "w1",
    unitId: "u1",
    language: "es",
    pluginSettings: { translation: "rv1909", showFootnotes: false },
  });

  const schema: SettingsSchema = {
    type: "object",
    properties: {
      translation: {
        type: "enum",
        scope: "thread",
        label: { en: "Translation", es: "Traducción" },
        dependsOn: "core.language",
        optionsByValue: {
          en: [{ value: "web", label: "WEB" }],
          es: [{ value: "rv1909", label: "RV1909" }],
        },
        defaultByValue: { en: "web", es: "rv1909" },
      },
      showFootnotes: {
        type: "boolean",
        scope: "thread",
        label: "Footnotes",
        default: true,
        presentation: { annotationType: "footnote", whenFalse: "mute" },
      },
      extraTag: {
        type: "string",
        scope: "global",
        label: "Extra",
        maxLength: 10,
        default: "std",
        visibleWhen: { setting: "translation", equals: "rv1909" },
      },
    },
  };

  assert.equal(
    resolveFieldDefault(schema.properties.translation!, "es", {}),
    "rv1909",
  );
  const pres = resolvePresentationStates("lib", schema, synced, thread);
  assert.equal(pres.footnote?.enabled, false);

  const qs = encodeContentVariantQuery("lib", schema, synced, thread);
  assert.equal(qs.toString(), "lib.extraTag=std&lib.translation=rv1909");

  assert.equal(
    isFieldVisible(schema.properties.extraTag!, "es", schema, thread.pluginSettings),
    true,
  );
  assert.equal(
    isFieldVisible(schema.properties.extraTag!, "es", schema, {
      translation: "web",
    }),
    false,
  );

  // BCP-47 primary-language fallback ("es-MX" -> "es", "fr-CA" -> "*")
  const fallbackSchema: SettingsSchema = {
    type: "object",
    properties: {
      translation: {
        type: "enum",
        scope: "thread",
        label: { en: "Translation", es: "Traducción" },
        dependsOn: "core.language",
        optionsByValue: {
          en: [{ value: "ESV", label: "ESV" }],
          es: [{ value: "RVR1960", label: "RVR1960" }],
          "*": [
            { value: "ESV", label: "ESV" },
            { value: "RVR1960", label: "RVR1960" },
          ],
        },
        defaultByValue: { en: "ESV", es: "RVR1960", "*": "ESV" },
      },
    },
  };
  const trSpec = fallbackSchema.properties.translation!;
  assert.equal(resolveFieldDefault(trSpec, "es-MX", {}), "RVR1960");
  assert.equal(resolveFieldDefault(trSpec, "fr-CA", {}), "ESV");
  if (trSpec.type === "enum") {
    assert.deepEqual(
      resolveEnumOptions(trSpec, "es-MX", {}).map((o) => o.value),
      ["RVR1960"],
    );
    assert.deepEqual(
      resolveEnumOptions(trSpec, "fr-CA", {}).map((o) => o.value),
      ["ESV", "RVR1960"],
    );
  }

  // Reconcile drops stale thread enum value on language change, while keeping unrelated keys.
  const reconciled = reconcileThreadPluginSettings(fallbackSchema, "es-MX", {
    translation: "ESV",
    otherFlag: true,
  });
  assert.deepEqual(reconciled, { otherFlag: true });

  // Stale stored value in encodeContentVariantQuery falls back to new language default.
  const staleThread = createDefaultListeningThread({
    id: "t-stale",
    name: "Stale",
    pluginId: "bg",
    workId: "w",
    workTitle: "W",
    pluginRef: "w",
    unitId: "u",
    language: "es-MX",
    pluginSettings: { translation: "ESV" },
  });
  assert.equal(
    encodeContentVariantQuery("bg", fallbackSchema, synced, staleThread).toString(),
    "bg.translation=RVR1960",
  );
  assert.equal(
    buildPluginBrowseParams(
      "bg",
      fallbackSchema,
      synced,
      staleThread,
      "john",
      "John 3",
    ).toString(),
    "bg.translation=RVR1960&node=john&q=John+3",
  );
  assert.equal(
    buildPluginBrowseParams("lib", schema, synced, thread, "john").toString(),
    "lib.extraTag=std&lib.translation=rv1909&node=john",
  );
  assert.equal(
    buildPluginBrowseParams(
      "lib",
      schema,
      synced,
      thread,
      "john",
      undefined,
      "p26",
    ).toString(),
    "lib.extraTag=std&lib.translation=rv1909&node=john&cursor=p26",
  );
  assert.equal(
    buildPluginBrowseParams(
      "lib",
      schema,
      synced,
      thread,
      "john",
      undefined,
      "",
    ).toString(),
    "lib.extraTag=std&lib.translation=rv1909&node=john",
  );
});

test("abbreviations: en/es catalogs, fallback, and casing preservation", () => {
  assert.equal(normalizeAbbreviationLanguage("es-419"), "es");
  assert.equal(normalizeAbbreviationLanguage(""), "en");
  assert.equal(hasCwAbbreviationCatalog("es-MX"), true);
  assert.equal(hasCwAbbreviationCatalog("fr-FR"), false);
  assert.ok(getCwAbbreviationCatalog("en").length > 5);
  assert.ok(getCwAbbreviationCatalog("es").length > 5);
  assert.equal(getCwAbbreviationCatalog("fr").length, 0);

  const clean = normalizeDisabledAbbreviationIds(
    ["AND:ES", "bogus", 42],
    "en",
  );
  assert.deepEqual(clean, ["AND:ES"]);
  assert.equal(defaultAbbreviationSettingsForLanguage("es").enabled, false);

  assert.equal(applySourceWordCase("WORD", "ABT"), "ABT");
  assert.equal(applySourceWordCase("Word", "ABT"), "Abt");
  assert.equal(applySourceWordCase("word", "ABT"), "abt");
  assert.equal(applySourceWordCase("I", "HI"), "Hi");

  const map = resolveSessionAbbreviations(["GOOD:GUD"], () => 0, "en");
  const transformed = transformWordTokenForAbbreviation("Good!", map, false);
  assert.equal(transformed.encodeText, "Gd!");

  // Normalized key lookup & migration for regional BCP-47 tags
  const legacyByLang = {
    "es-MX": { enabled: true, disabledIds: ["Y:ES"] },
  };
  assert.deepEqual(getAbbreviationSettingsForLanguage(legacyByLang, "es-419"), {
    enabled: true,
    disabledIds: ["Y:ES"],
  });
  assert.deepEqual(getAbbreviationSettingsForLanguage(legacyByLang, "es"), {
    enabled: true,
    disabledIds: ["Y:ES"],
  });
  const migrated = withAbbreviationSettingsForLanguage(legacyByLang, "es-ES", {
    enabled: false,
    disabledIds: ["POR:P"],
  });
  assert.deepEqual(migrated, {
    es: { enabled: false, disabledIds: ["POR:P"] },
  });
});

test("i18n: BCP-47 fallback, LocalizedLabel, locales en & es formatting, and AppError", () => {
  assert.equal(normalizePrimaryLanguage("pt-BR"), "pt");
  assert.equal(resolveUiLocale("es-419"), "es");
  assert.equal(resolveUiLocale("fr-CA"), "en");
  assert.equal(detectDefaultLanguage("es-ES"), "es-ES");
  assert.equal(detectDefaultLanguage(""), "en");

  assert.equal(resolveLocalizedLabel("Static"), "Static");
  assert.equal(
    resolveLocalizedLabel({ en: "Book", es: "Libro" }, "es-419"),
    "Libro",
  );
  assert.equal(
    resolveLocalizedLabel({ en: "Book", es: "Libro" }, "ja-JP"),
    "Book",
  );
  assert.equal(resolveLocalizedLabel({ fr: "Livre" }, "ja"), "Livre");
  assert.equal(resolveLocalizedLabel({}), "");
  assert.equal(resolveLocalizedLabel({ en: "Hi" }, ""), "Hi");

  for (const loc of [getLocale("en"), getLocale("es")]) {
    assert.ok(loc.player.formatSentenceProgress(1, 4).includes("1"));
    assert.ok(loc.player.wakeLockDeniedWithDetail("denied").includes("denied"));
    assert.ok(loc.settings.configureAbbrevLabel(3, 5).includes("3"));
    assert.ok(loc.settings.toneRampCap("2.5", 20).includes("2.5"));
    assert.ok(loc.settings.effectiveWpmCapped(15).includes("15"));
    assert.ok(loc.settings.effectiveWpmMatches(20).includes("20"));
    assert.ok(loc.threads.currentWorkHeading("Work").includes("Work"));
    assert.ok(loc.threads.offlineConflictBanner(2).includes("2"));
    assert.ok(loc.threads.downloadWorkAction("Work").includes("Work"));
    assert.ok(loc.threads.renameInputAriaLabel("Thread").includes("Thread"));
    assert.ok(loc.threads.confirmDelete("Thread").includes("Thread"));
    assert.ok(loc.errors.upstreamWithStatus(502).includes("502"));
    assert.ok(loc.errors.unsupportedFileExt(".pdf").includes(".pdf"));
  }

  for (const bad of ["", "=".repeat(33), "a b", "☃", "<AA", "AA>", "<A>", "<A~>"]) {
    const res = validateParagraphSeparator(bad);
    assert.ok(
      formatSeparatorValidationError(res, EN_LOCALE, "paragraph").length > 0,
    );
    assert.ok(
      formatSeparatorValidationError(
        validatePoetryLineSeparator(bad),
        ES_LOCALE,
        "poetry",
      ).length > 0,
    );
  }

  const err = createAppError("NETWORK_ERROR", "offline", 0);
  assert.equal(isAppError(err), true);
  assert.equal(isAppError("nope"), false);

  assert.equal(formatCompositeTitle("Ozymandias", "Ozymandias"), "Ozymandias");
  assert.equal(formatCompositeTitle("Ozymandias", " ozymandias "), "Ozymandias");
  assert.equal(formatCompositeTitle("Ozymandias", ""), "Ozymandias");
  assert.equal(formatCompositeTitle("", "Subtitle"), "Subtitle");
  assert.equal(formatCompositeTitle("Classic Poetry", "Chapter One"), "Classic Poetry — Chapter One");
});
