import { resolveLocalizedLabel, resolveUiLocale } from "../core/i18n.js";
import { isFieldVisible, resolveFieldDefault } from "../core/storage.js";
import type {
  EnumOptionSpec,
  FieldSpec,
  SettingScalar,
  SettingsSchema,
} from "../core/types.js";

export interface SourceSettingsRenderOptions {
  container: HTMLElement;
  pluginId: string;
  pluginDisplayName: string;
  schema: SettingsSchema | undefined;
  coreLanguage: string;
  uiLanguage: string;
  threadValues: Readonly<Record<string, SettingScalar>>;
  globalValues: Readonly<Record<string, SettingScalar>>;
  onThreadSettingChange: (key: string, value: SettingScalar) => void;
  onGlobalSettingChange: (key: string, value: SettingScalar) => void;
}

function getAllSettingValues(
  threadValues: Readonly<Record<string, SettingScalar>>,
  globalValues: Readonly<Record<string, SettingScalar>>,
): Record<string, SettingScalar> {
  return { ...globalValues, ...threadValues };
}

function resolveEnumOptions(
  spec: Extract<FieldSpec, { type: "enum" }>,
  coreLanguage: string,
  allValues: Readonly<Record<string, SettingScalar>>,
): EnumOptionSpec[] {
  if ("options" in spec) {
    return spec.options;
  }
  const depVal =
    spec.dependsOn === "core.language"
      ? coreLanguage
      : String(allValues[spec.dependsOn] ?? "*");
  return spec.optionsByValue[depVal] ?? spec.optionsByValue["*"] ?? [];
}

function renderFieldControl(
  doc: Document,
  pluginId: string,
  key: string,
  spec: FieldSpec,
  opts: SourceSettingsRenderOptions,
  rerender: () => void,
): HTMLElement {
  const uiLocale = resolveUiLocale(opts.uiLanguage);
  const labelText = resolveLocalizedLabel(spec.label, uiLocale);
  const allValues = getAllSettingValues(opts.threadValues, opts.globalValues);
  const scopeValues =
    spec.scope === "thread" ? opts.threadValues : opts.globalValues;
  const fallbackDefault = resolveFieldDefault(spec, opts.coreLanguage, allValues);
  const currentValue = scopeValues[key] ?? fallbackDefault;
  const inputId = `src-${pluginId}-${spec.scope}-${key}`;
  const commit =
    spec.scope === "thread"
      ? (val: SettingScalar) => opts.onThreadSettingChange(key, val)
      : (val: SettingScalar) => opts.onGlobalSettingChange(key, val);

  const row = doc.createElement("div");
  row.dataset["settingKey"] = key;
  row.dataset["settingScope"] = spec.scope;

  if (spec.type === "boolean") {
    row.className = "field-row-inline";
    const label = doc.createElement("label");
    label.htmlFor = inputId;
    label.textContent = labelText;

    const input = doc.createElement("input");
    input.id = inputId;
    input.type = "checkbox";
    input.checked = Boolean(currentValue);
    input.addEventListener("change", () => {
      commit(input.checked);
      rerender();
    });

    row.append(label, input);
    return row;
  }

  row.className = "field-row";
  const label = doc.createElement("label");
  label.htmlFor = inputId;
  label.textContent = labelText;
  row.appendChild(label);

  if (spec.type === "enum") {
    const select = doc.createElement("select");
    select.id = inputId;
    const enumOptions = resolveEnumOptions(spec, opts.coreLanguage, allValues);
    for (const optSpec of enumOptions) {
      const optEl = doc.createElement("option");
      optEl.value = optSpec.value;
      optEl.textContent = resolveLocalizedLabel(optSpec.label, uiLocale);
      select.appendChild(optEl);
    }
    const desiredStr = String(currentValue);
    const hasMatch = enumOptions.some((o) => o.value === desiredStr);
    const selectedValue = hasMatch ? desiredStr : (enumOptions[0]?.value ?? "");
    for (let i = 0; i < select.options.length; i++) {
      const optEl = select.options[i];
      if (optEl) {
        optEl.selected = optEl.value === selectedValue;
      }
    }
    select.addEventListener("change", () => {
      commit(select.value);
      rerender();
    });
    row.appendChild(select);
    return row;
  }

  const errEl = doc.createElement("p");
  errEl.className = "field-error";
  errEl.hidden = true;

  if (spec.type === "integer") {
    const input = doc.createElement("input");
    input.id = inputId;
    input.type = "number";
    input.min = String(spec.min);
    input.max = String(spec.max);
    input.step = String(spec.step);
    input.value = String(Number(currentValue));
    input.addEventListener("change", () => {
      const parsed = Number(input.value);
      if (
        !Number.isInteger(parsed) ||
        parsed < spec.min ||
        parsed > spec.max
      ) {
        errEl.textContent = `Enter an integer between ${spec.min} and ${spec.max}.`;
        errEl.hidden = false;
        return;
      }
      errEl.hidden = true;
      commit(parsed);
      rerender();
    });
    row.append(input, errEl);
    return row;
  }

  // String field
  const input = doc.createElement("input");
  input.id = inputId;
  input.type = "text";
  input.maxLength = spec.maxLength;
  if (spec.pattern) {
    input.pattern = spec.pattern;
  }
  input.value = String(currentValue);
  input.addEventListener("change", () => {
    const val = input.value.slice(0, spec.maxLength);
    if (spec.pattern) {
      const re = new RegExp(spec.pattern);
      if (!re.test(val)) {
        errEl.textContent = "Value does not match the required format.";
        errEl.hidden = false;
        return;
      }
    }
    errEl.hidden = true;
    commit(val);
    rerender();
  });
  row.append(input, errEl);
  return row;
}

/**
 * Renders declarative source settings grouped under `This thread` and `Synced`,
 * re-evaluating `visibleWhen` and `dependsOn` rules cleanly on change.
 */
export function renderSourceSettings(opts: SourceSettingsRenderOptions): void {
  const { container, schema } = opts;
  const doc = container.ownerDocument;
  container.textContent = "";

  const header = doc.createElement("p");
  header.className = "field-help";
  header.textContent = `Source: ${opts.pluginDisplayName}`;
  container.appendChild(header);

  if (!schema || Object.keys(schema.properties).length === 0) {
    const empty = doc.createElement("p");
    empty.className = "field-help";
    empty.textContent = "This Source has no configurable settings.";
    container.appendChild(empty);
    return;
  }

  const rerender = (): void => {
    renderSourceSettings(opts);
  };

  const combined = getAllSettingValues(opts.threadValues, opts.globalValues);
  const entries = Object.entries(schema.properties).filter(([, spec]) =>
    isFieldVisible(spec, opts.coreLanguage, schema, combined),
  );

  const threadEntries = entries.filter(([, spec]) => spec.scope === "thread");
  const globalEntries = entries.filter(([, spec]) => spec.scope === "global");

  if (threadEntries.length > 0) {
    const h = doc.createElement("h3");
    h.className = "scope-heading";
    h.textContent = "This thread";
    container.appendChild(h);
    for (const [key, spec] of threadEntries) {
      container.appendChild(
        renderFieldControl(doc, opts.pluginId, key, spec, opts, rerender),
      );
    }
  }

  if (globalEntries.length > 0) {
    const h = doc.createElement("h3");
    h.className = "scope-heading";
    h.textContent = "Synced";
    container.appendChild(h);
    for (const [key, spec] of globalEntries) {
      container.appendChild(
        renderFieldControl(doc, opts.pluginId, key, spec, opts, rerender),
      );
    }
  }
}
