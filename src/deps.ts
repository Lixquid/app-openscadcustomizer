/**
 * Scanning and resolution of OpenSCAD import statements (`use`, `include`,
 * and the non-standard `require`) into fetchable URLs.
 */

const IMPORT_RE = /\b(use|include|require)\s*<\s*([^>]+?)\s*>\s*;/g;

/** Extract the raw path reference of every import statement in a .scad source. */
export function scanImports(source: string): string[] {
  const refs: string[] = [];
  // Strip comments so commented-out imports are not followed.
  const cleaned = source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
  for (const match of cleaned.matchAll(IMPORT_RE)) {
    refs.push(match[2]);
  }
  return refs;
}

/**
 * Resolve an import reference (e.g. `../_util.scad`, `BOSL2/std.scad`, or an
 * absolute URL) against the URL of the file's containing directory.
 *
 * OpenSCAD resolves paths relative to the importing file (then falls back to
 * its library paths, which we don't provide here), so resolving against the
 * remote directory mirrors its behaviour for relative imports.
 */
export function resolveImportPath(ref: string, baseDirUrl: string): string {
  const trimmed = ref.trim().replace(/\\/g, "/");
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    // Absolute URL (http:, https:, data:, ...).
    return trimmed;
  }
  let url = new URL(trimmed, baseDirUrl).toString();
  // OpenSCAD requires the full filename; be forgiving if the extension is
  // omitted (e.g. `use <utils/common>`).
  const lastSegment = trimmed.split("/").pop() ?? "";
  if (!lastSegment.includes(".")) {
    url = url.replace(/$/, ".scad");
  }
  return url;
}

/**
 * Map a URL onto a virtual filesystem path inside the render sandbox. Files
 * keep their URL structure (host + path) so that relative imports between
 * them resolve identically to how they would on the remote server.
 */
export function virtualPathForUrl(url: string): string {
  const parsed = new URL(url);
  let pathname = parsed.pathname;
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // Keep raw path if it contains invalid escapes.
  }
  return `/project/${parsed.hostname}${pathname}`;
}
