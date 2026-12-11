import type { PluginMetadataRecord } from "../core/types.js";

export function extractLowerExtension(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot < 0 || dot === filename.length - 1) {
    return "";
  }
  return filename.slice(dot).toLowerCase();
}

/**
 * Returns the sorted union of `localExtensions` across ready/cached Sources.
 */
export function getSupportedLocalExtensions(
  plugins: readonly PluginMetadataRecord[],
): string[] {
  const exts = new Set<string>();
  for (const p of plugins) {
    if (!p.capabilities || !p.clientPlugin) {
      continue;
    }
    for (const ext of p.capabilities.localExtensions) {
      exts.add(ext.toLowerCase());
    }
  }
  return Array.from(exts).sort();
}

/**
 * Finds all cached Sources with a worker bundle claiming `filename`'s extension.
 */
export function resolvePluginsForFile(
  filename: string,
  plugins: readonly PluginMetadataRecord[],
): PluginMetadataRecord[] {
  const ext = extractLowerExtension(filename);
  if (!ext) {
    return [];
  }
  return plugins.filter(
    (p) =>
      Boolean(p.clientPlugin) &&
      Boolean(p.capabilities?.localExtensions.some((e) => e.toLowerCase() === ext)),
  );
}
