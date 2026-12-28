import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import type { SettingScalar, SettingsSchema } from "../../src/core/types.js";
import { renderSourceSettings } from "../../src/ui/source_settings_renderer.js";

test("source_settings_ui: renders boolean, dependsOn enum, integer, string, visibleWhen, and LocalizedLabel", () => {
  const { document } = parseHTML('<div id="container"></div>');
  const container = document.getElementById("container") as HTMLElement;

  const schema: SettingsSchema = {
    type: "object",
    properties: {
      translation: {
        type: "enum",
        scope: "thread",
        label: { en: "Translation", es: "Traducción" },
        dependsOn: "core.language",
        optionsByValue: {
          en: [
            { value: "asv", label: { en: "American Standard (1901)", es: "American Standard (1901)" } },
            { value: "web", label: { en: "World English", es: "World English" } },
          ],
          es: [{ value: "rv1909", label: { en: "Reina-Valera 1909", es: "Reina-Valera 1909" } }],
        },
        defaultByValue: { en: "web", es: "rv1909" },
      },
      showHeadingNums: {
        type: "boolean",
        scope: "thread",
        label: { en: "Announce numbers", es: "Anunciar números" },
        default: true,
      },
      customPrefix: {
        type: "string",
        scope: "thread",
        label: "Custom Prefix",
        maxLength: 8,
        pattern: "^[A-Z]+$",
        default: "CH",
        visibleWhen: { setting: "showHeadingNums", equals: true },
      },
      maxCacheUnits: {
        type: "integer",
        scope: "global",
        label: { en: "Max pre-fetched sections", es: "Máximo de secciones" },
        min: 1,
        max: 10,
        step: 1,
        default: 3,
      },
    },
  };

  const threadVals: Record<string, SettingScalar> = { showHeadingNums: true };
  const globalVals: Record<string, SettingScalar> = {};

  renderSourceSettings({
    container,
    pluginId: "demo-src",
    pluginDisplayName: "Demo Library",
    schema,
    coreLanguage: "es",
    uiLanguage: "es-419",
    threadValues: threadVals,
    globalValues: globalVals,
    onThreadSettingChange: (k, v) => {
      threadVals[k] = v;
    },
    onGlobalSettingChange: (k, v) => {
      globalVals[k] = v;
    },
  });

  // Scope headings present ("This thread" + "Synced")
  const headings = [...container.querySelectorAll(".scope-heading")].map(
    (h) => h.textContent,
  );
  assert.deepEqual(headings, ["This thread", "Synced"]);

  // Localized label BCP-47 fallback ("es-419" -> "es")
  assert.ok(container.textContent?.includes("Traducción"));
  assert.ok(container.textContent?.includes("Anunciar números"));
  assert.ok(container.textContent?.includes("Máximo de secciones"));

  // dependsOn="core.language" populated Spanish enum option
  const enumSelect = document.getElementById(
    "src-demo-src-thread-translation",
  ) as HTMLSelectElement;
  assert.equal(enumSelect.value, "rv1909");

  // visibleWhen=true shows customPrefix input; toggling checkbox hides it on rerender
  assert.ok(document.getElementById("src-demo-src-thread-customPrefix"));

  // Invalid integer validation error shown without committing bad value
  const intInput = document.getElementById(
    "src-demo-src-global-maxCacheUnits",
  ) as HTMLInputElement;
  intInput.value = "99";
  intInput.dispatchEvent(new container.ownerDocument.defaultView!.Event("change"));
  assert.equal(globalVals.maxCacheUnits, undefined);
  assert.ok(container.querySelector(".field-error:not([hidden])"));

  // Pattern string validation failure vs success
  const strInput = document.getElementById(
    "src-demo-src-thread-customPrefix",
  ) as HTMLInputElement;
  strInput.value = "123";
  strInput.dispatchEvent(new container.ownerDocument.defaultView!.Event("change"));
  assert.equal(threadVals.customPrefix, undefined);

  // Toggling boolean hides visibleWhen field cleanly
  const boolInput = document.getElementById(
    "src-demo-src-thread-showHeadingNums",
  ) as HTMLInputElement;
  boolInput.checked = false;
  boolInput.dispatchEvent(new container.ownerDocument.defaultView!.Event("change"));
  assert.equal(threadVals.showHeadingNums, false);
  assert.equal(document.getElementById("src-demo-src-thread-customPrefix"), null);

  // BCP-47 fallback + stale value recovery ("es-MX" -> "es", stale "asv" -> "rv1909")
  const bcpContainer = document.getElementById("container") as HTMLElement;
  renderSourceSettings({
    container: bcpContainer,
    pluginId: "demo-src",
    pluginDisplayName: "Demo Library",
    schema,
    coreLanguage: "es-MX",
    uiLanguage: "es-MX",
    threadValues: { translation: "asv" },
    globalValues: {},
    onThreadSettingChange: () => {},
    onGlobalSettingChange: () => {},
  });
  const bcpSelect = document.getElementById(
    "src-demo-src-thread-translation",
  ) as HTMLSelectElement;
  assert.equal(bcpSelect.value, "rv1909");
});

test("source_settings_ui: visibleForWork hides non-matching fields, transitive children, and empty scope headings", () => {
  const { document } = parseHTML('<div id="container"></div>');
  const container = document.getElementById("container") as HTMLElement;

  const schema: SettingsSchema = {
    type: "object",
    properties: {
      sharedOpt: {
        type: "boolean",
        scope: "thread",
        label: "Shared Option",
        default: true,
      },
      planOnlyGlobal: {
        type: "boolean",
        scope: "global",
        label: "Plan Only Global",
        default: false,
        visibleForWork: { canonicalWorkIdPrefix: "reading-plan/" },
      },
      planChild: {
        type: "boolean",
        scope: "global",
        label: "Plan Child",
        default: true,
        visibleWhen: { setting: "planOnlyGlobal", equals: false },
      },
    },
  };

  // Non-matching Work hides both global fields and omits the empty "Synced" heading.
  renderSourceSettings({
    container,
    pluginId: "demo-src",
    pluginDisplayName: "Demo Library",
    schema,
    coreLanguage: "en",
    uiLanguage: "en",
    canonicalWorkId: "bible-usx",
    threadValues: {},
    globalValues: {},
    onThreadSettingChange: () => {},
    onGlobalSettingChange: () => {},
  });
  const headingsNonMatch = [...container.querySelectorAll(".scope-heading")].map(
    (h) => h.textContent,
  );
  assert.deepEqual(headingsNonMatch, ["This thread"]);
  assert.equal(document.getElementById("src-demo-src-global-planOnlyGlobal"), null);
  assert.equal(document.getElementById("src-demo-src-global-planChild"), null);

  // Matching Work renders both global fields and shows the "Synced" heading.
  renderSourceSettings({
    container,
    pluginId: "demo-src",
    pluginDisplayName: "Demo Library",
    schema,
    coreLanguage: "en",
    uiLanguage: "en",
    canonicalWorkId: "reading-plan/five-day-2027",
    threadValues: {},
    globalValues: {},
    onThreadSettingChange: () => {},
    onGlobalSettingChange: () => {},
  });
  const headingsMatch = [...container.querySelectorAll(".scope-heading")].map(
    (h) => h.textContent,
  );
  assert.deepEqual(headingsMatch, ["This thread", "Synced"]);
  assert.ok(document.getElementById("src-demo-src-global-planOnlyGlobal"));
  assert.ok(document.getElementById("src-demo-src-global-planChild"));

  // Re-render triggered by toggling a control preserves canonicalWorkId filtering.
  const sharedToggle = document.getElementById(
    "src-demo-src-thread-sharedOpt",
  ) as HTMLInputElement;
  sharedToggle.checked = false;
  sharedToggle.dispatchEvent(
    new container.ownerDocument.defaultView!.Event("change"),
  );
  assert.ok(document.getElementById("src-demo-src-global-planOnlyGlobal"));
});
