/**
 * Support for arbitrary fonts in `text()`.
 *
 * Font references in .scad sources (e.g. `text("Hi", font="Belgrano:style=Bold")`)
 * are resolved against the Fontsource API:
 *
 *   1. GET /v1/fonts?family=<family>  -> array of matches, each with an "id".
 *   2. GET /v1/fonts/<id>             -> "variants", keyed by numeric weight,
 *      then "normal"/"italic", then subset ("latin", ...), each offering a
 *      "url.ttf" download path.
 *
 * The downloaded TTFs are written into the engine's /fonts directory next to
 * the bundled fonts, where the WASM build's built-in fontconfig default
 * config picks them up.
 */

const FONTSEARCH_BASE = "https://api.fontsource.org/v1/fonts";

/**
 * Family names that ship with the app (see FONT_FILES in openscad-worker.ts).
 * References to these are never looked up on Fontsource; fontconfig resolves
 * them from the bundled files in /fonts. Only regular and bold Liberation
 * Sans are bundled, hence the style restriction.
 */
const BUNDLED_FAMILIES = new Set(["liberation sans"]);
const BUNDLED_WEIGHTS = new Set([400, 700]);

/**
 * Fonts bundled under public/fonts/ and served from /fonts. The main thread
 * fetches these once and hands the bytes to the render worker with every
 * render request, so the worker never has to download them itself.
 */
export const FONT_FILES = [
  "LiberationSans-Regular.ttf",
  "LiberationSans-Bold.ttf",
];

// --- Cache Storage -------------------------------------------------------------

/** Cache Storage bucket for Fontsource API responses, TTFs and failures. */
const CACHE_NAME = "fonts-v1";
/** How long negative (failed lookup) results are remembered. */
const NEGATIVE_TTL_MS = 24 * 60 * 60 * 1000;
/** How long cached API metadata is served before being revalidated. */
const REVALIDATE_TTL_MS = 24 * 60 * 60 * 1000;
/** Header recording when an entry was put into the cache. */
const STORED_AT_HEADER = "x-stored-at";

let cachePromise: Promise<Cache | null> | null = null;

/**
 * Open the shared font cache, or null when the Cache Storage API is not
 * available (it is optional in workers and can be disabled in some browsers).
 * All cache failures are treated as "no caching": fetching still works.
 */
function openCache(): Promise<Cache | null> {
  if (!cachePromise) {
    cachePromise = (async () => {
      try {
        if (typeof caches === "undefined") return null;
        return await caches.open(CACHE_NAME);
      } catch {
        return null;
      }
    })();
  }
  return cachePromise;
}

/**
 * Delete every entry in the font cache: Fontsource API responses, downloaded
 * TTFs and negative (failed lookup) results. Also drops the cached handle so
 * the next open recreates the cache from scratch. Best-effort: when Cache
 * Storage is unavailable or deletion fails, fetching still works as before.
 */
export async function purgeFontCache(): Promise<void> {
  cachePromise = null;
  try {
    if (typeof caches === "undefined") return;
    await caches.delete(CACHE_NAME);
  } catch {
    // Ignored: stale entries only cost traffic, correctness is unaffected.
  }
}

/** Read an entry written by cachePut: the body plus its storage timestamp. */
async function cacheGet(
  url: string,
): Promise<{ response: Response; storedAt: number } | null> {
  const cache = await openCache();
  if (!cache) return null;
  try {
    const response = await cache.match(url);
    if (!response) return null;
    const storedAt = Number(response.headers.get(STORED_AT_HEADER)) || 0;
    return { response, storedAt };
  } catch {
    return null;
  }
}

/** Store an entry with a storage timestamp so consumers can implement TTLs. */
async function cachePut(
  url: string,
  body: BodyInit,
  contentType: string,
): Promise<void> {
  const cache = await openCache();
  if (!cache) return;
  try {
    await cache.put(
      url,
      new Response(body, {
        status: 200,
        headers: {
          "content-type": contentType,
          [STORED_AT_HEADER]: String(Date.now()),
        },
      }),
    );
  } catch {
    // Quota exceeded or storage failure; caching is best-effort.
  }
}

/** Fetch a JSON API response, serving a cached copy when one is available. */
async function fetchJsonCached(url: string): Promise<unknown> {
  const cached = await cacheGet(url);
  if (cached) {
    // Metadata rarely changes: serve the cached copy immediately, and
    // revalidate it in the background once a day.
    if (Date.now() - cached.storedAt > REVALIDATE_TTL_MS) void revalidate(url);
    return cached.response.json();
  }
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} while fetching ${url}`);
  }
  const text = await response.text();
  await cachePut(url, text, "application/json");
  return JSON.parse(text);
}

/** Refresh a cached API response; failures keep the stale copy in place. */
async function revalidate(url: string): Promise<void> {
  try {
    const response = await fetch(url);
    if (response.ok) {
      await cachePut(url, await response.text(), "application/json");
    }
  } catch {
    // Offline or transient failure: keep serving the stale copy.
  }
}

/** Download TTF bytes, reusing a cached copy keyed by the download URL. */
async function fetchBytesCached(url: string): Promise<Uint8Array> {
  const cached = await cacheGet(url);
  if (cached) return new Uint8Array(await cached.response.arrayBuffer());
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} while downloading ${url}`);
  }
  const buffer = await response.arrayBuffer();
  // A copy goes into the cache: the original buffer is handed to the caller,
  // which may transfer (detach) it.
  await cachePut(url, buffer.slice(0), "font/ttf");
  return new Uint8Array(buffer);
}

/**
 * Synthetic cache key for a lookup failure. The Fontsource API is never
 * contacted at this address: the Cache Storage API just needs a stable URL.
 */
function negativeKey(request: ParsedFontSpec): string {
  return (
    "https://fontsource-negative.invalid/v1" +
    `?family=${encodeURIComponent(request.family)}` +
    `&weight=${request.weight}` +
    `&style=${request.italic ? "italic" : "normal"}`
  );
}

/** Reason a spec previously failed to resolve, or null if it has not (or the failure is stale). */
async function getNegative(request: ParsedFontSpec): Promise<string | null> {
  const cached = await cacheGet(negativeKey(request));
  if (!cached || Date.now() - cached.storedAt > NEGATIVE_TTL_MS) return null;
  try {
    const entry = (await cached.response.json()) as { reason?: string };
    return entry.reason ?? "unavailable";
  } catch {
    return null;
  }
}

/** Remember that a spec failed to resolve so later renders skip it. */
async function putNegative(
  request: ParsedFontSpec,
  reason: string,
): Promise<void> {
  await cachePut(negativeKey(request), JSON.stringify({ reason }), "application/json");
}

// --- Parsing OpenSCAD font names ---------------------------------------------

/**
 * Map fontconfig style names onto numeric font weights (the inverse of
 * e.g. `w <= 700 ? "Bold" : ...`). Multi-word and CamelCase forms such as
 * "Semi Bold" and "SemiBold" both normalise to the same key.
 */
const STYLE_WEIGHTS: Record<string, number> = {
  thin: 100,
  hairline: 100,
  extralight: 200,
  ultralight: 200,
  light: 300,
  regular: 400,
  normal: 400,
  book: 400,
  medium: 500,
  semibold: 600,
  demibold: 600,
  bold: 700,
  extrabold: 800,
  ultrabold: 800,
  black: 900,
  heavy: 900,
};

export interface ParsedFontSpec {
  /** Font family name, e.g. "Belgrano". */
  family: string;
  /** Numeric weight derived from the style; 400 when unspecified. */
  weight: number;
  /** Whether an italic (or oblique) style was requested. */
  italic: boolean;
}

/**
 * Split an OpenSCAD `font=` value ("Family:style=Bold Italic") into a family
 * name, a numeric weight, and an italic flag. Unrecognised style tokens are
 * ignored; the weight then defaults to Regular (400).
 */
export function parseFontSpec(spec: string): ParsedFontSpec {
  let family = spec.trim().replace(/^["']|["']$/g, "");
  let style = "";
  const colon = family.indexOf(":");
  if (colon >= 0) {
    style = family.slice(colon + 1);
    family = family.slice(0, colon);
  }
  let weight = 400;
  let italic = false;
  const styleMatch = /(?:^|:)style\s*=\s*([^:]+)/.exec(style);
  if (styleMatch) {
    // "Bold Italic", "bold,italic", "SemiBold" -> one comparable token.
    const normalised = styleMatch[1].toLowerCase().replace(/[\s_-]+/g, "");
    italic = /italic|oblique/.test(normalised);
    for (const part of normalised.replace(/italic|oblique/g, "").split(",")) {
      const mapped = STYLE_WEIGHTS[part];
      if (mapped !== undefined) {
        weight = mapped;
        break;
      }
    }
  }
  return { family: family.trim(), weight, italic };
}

// --- Scanning .scad sources for text() font usage -----------------------------

/**
 * Collect the unique `font=` string literals of every `text(...)` call across
 * all .scad files. Font values that are not string literals (e.g. variables)
 * cannot be resolved here and are skipped; OpenSCAD resolves them itself.
 */
export function scanFontSpecs(files: Record<string, string>): string[] {
  const specs = new Set<string>();
  for (const [path, content] of Object.entries(files)) {
    if (!path.endsWith(".scad")) continue;
    // Strip comments so commented-out text() calls are not picked up.
    const cleaned = content
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
    for (const match of cleaned.matchAll(/\btext\s*\(/g)) {
      const args = extractCallArgs(cleaned, match.index! + match[0].length - 1);
      if (args == null) continue;
      for (const font of args.matchAll(/\bfont\s*=\s*"((?:[^"\\]|\\.)*)"/g)) {
        specs.add(unescapeScad(font[1]));
      }
    }
  }
  return [...specs];
}

/**
 * Extract the text between the parentheses of a call, skipping nested calls
 * and string literals. `openIndex` points at the opening "(".
 */
function extractCallArgs(source: string, openIndex: number): string | null {
  let depth = 0;
  let inString = false;
  for (let i = openIndex; i < source.length; i++) {
    const c = source[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return source.slice(openIndex + 1, i);
    }
  }
  return null;
}

/** Resolve the OpenSCAD string escapes relevant to font names. */
function unescapeScad(text: string): string {
  return text.replace(/\\(.)/g, (_, c) =>
    c === "n" || c === "t" || c === "r" ? " " : c,
  );
}

// --- Fontsource lookup and download -------------------------------------------

interface FontSearchResult {
  id: string;
  family: string;
  weights: number[];
  styles: string[];
  defSubset: string;
}

/** subset -> download URLs, one per format. */
type VariantSubset = Record<string, { url?: { ttf?: string }; ttf?: string }>;
/** style ("normal" / "italic") -> subsets. */
type VariantStyle = Partial<Record<"normal" | "italic", VariantSubset>>;

interface FontDetail extends FontSearchResult {
  /** Numeric weight -> style -> subset -> URLs. */
  variants: Record<string, VariantStyle>;
}

/**
 * Look a family up on Fontsource: a search first (which yields the font's
 * "id"), then the full record with the download variants.
 */
async function findFontFamily(family: string): Promise<FontDetail | null> {
  const searchUrl = `${FONTSEARCH_BASE}?family=${encodeURIComponent(family)}`;
  const results = (await fetchJsonCached(searchUrl)) as FontSearchResult[];
  const match =
    results.find(
      (result) => result.family.toLowerCase() === family.toLowerCase(),
    ) ?? results[0];
  if (!match) return null;
  return (await fetchJsonCached(`${FONTSEARCH_BASE}/${match.id}`)) as FontDetail;
}

/**
 * Pick the variant weight closest to the requested one (preferring the
 * heavier font when two weights are equidistant), the requested italic
 * style (falling back to normal when unavailable), and the latin subset.
 */
function chooseVariant(
  detail: FontDetail,
  request: ParsedFontSpec,
): { weight: number; styleKey: "normal" | "italic"; url: string } | null {
  const weights = Object.keys(detail.variants)
    .map(Number)
    .sort((a, b) => a - b);
  if (weights.length === 0) return null;
  let weight = weights[0];
  let bestDiff = Math.abs(weight - request.weight);
  for (const candidate of weights) {
    const diff = Math.abs(candidate - request.weight);
    if (diff < bestDiff || (diff === bestDiff && candidate > weight)) {
      weight = candidate;
      bestDiff = diff;
    }
  }
  let styleKey = request.italic ? ("italic" as const) : ("normal" as const);
  if (!detail.variants[weight]?.[styleKey]) styleKey = "normal";
  const subsets = detail.variants[weight]?.[styleKey];
  if (!subsets) return null;
  const subset =
    Object.keys(subsets).find((name) => name === "latin") ??
    Object.keys(subsets).find((name) => name === detail.defSubset) ??
    Object.keys(subsets)[0];
  const url = subsets[subset]?.url?.ttf ?? subsets[subset]?.ttf;
  return url ? { weight, styleKey, url } : null;
}

export interface LoadedFont {
  /** File name (within /fonts) the TTF should be written to. */
  filename: string;
  /** The original font= value from the source. */
  spec: string;
  /** Fontsource URL the TTF was downloaded from. */
  url: string;
  data: Uint8Array;
}

/**
 * Resolve every font referenced by `text()` in the given files and download
 * their TTFs. Failures are reported through `log` (as warnings) and do not
 * abort the render; OpenSCAD falls back to its default font in that case.
 *
 * `providedSpecs` lists specs whose TTF bytes are already present in /fonts
 * (supplied with the render request); they are skipped entirely. API lookups
 * are deduplicated per family within this run, and both lookups and downloads
 * go through Cache Storage, so repeat renders issue no network traffic.
 */
export async function collectFonts(
  files: Record<string, string>,
  log: (message: string, warning?: boolean) => void,
  providedSpecs: ReadonlySet<string> = new Set(),
): Promise<LoadedFont[]> {
  // Bundled fonts are resolved by fontconfig from /fonts; they never need a
  // Fontsource lookup and are not reported here.
  const isBundled = (spec: string) => {
    const request = parseFontSpec(spec);
    return (
      BUNDLED_FAMILIES.has(request.family.toLowerCase()) &&
      BUNDLED_WEIGHTS.has(request.weight)
    );
  };
  const specs = scanFontSpecs(files).filter(
    (spec) => !isBundled(spec) && !providedSpecs.has(spec),
  );
  if (specs.length === 0) return [];
  log(`Resolving ${specs.length} font reference(s): ${specs.join(", ")}`);

  // Lookups are per family, not per spec: dedupe families so two weights of
  // the same family share one search + detail request.
  const familyLookups = new Map<string, Promise<FontDetail | null>>();
  const lookupFamily = (family: string): Promise<FontDetail | null> => {
    let promise = familyLookups.get(family);
    if (!promise) {
      promise = findFontFamily(family);
      familyLookups.set(family, promise);
    }
    return promise;
  };

  const loaded = new Map<string, LoadedFont>();
  await Promise.all(
    specs.map(async (spec) => {
      try {
        const request = parseFontSpec(spec);
        // A previous failure is remembered for a day: do not spend API
        // requests on fonts known to be unavailable.
        const negative = await getNegative(request);
        if (negative) {
          log(
            `Font "${spec}" is still unavailable (${negative}); text() will use a bundled or default font.`,
            true,
          );
          return;
        }
        const detail = await lookupFamily(request.family);
        if (!detail) {
          await putNegative(request, "not found on Fontsource");
          log(
            `Font "${spec}" was not found on Fontsource; text() will use a bundled or default font.`,
            true,
          );
          return;
        }
        const variant = chooseVariant(detail, request);
        if (!variant) {
          await putNegative(request, "no downloadable TTF variant");
          log(`Font "${spec}" has no downloadable TTF variant on Fontsource.`, true);
          return;
        }
        const filename = `${detail.id}-${variant.weight}-${variant.styleKey}.ttf`;
        const data = await fetchBytesCached(variant.url);
        loaded.set(spec, { filename, spec, url: variant.url, data });
        log(
          `Loaded font "${spec}" as ${filename} (${data.length} bytes, ${variant.url})`,
        );
      } catch (e) {
        log(
          `Could not load font "${spec}": ${describeError(e)}. text() will use a bundled or default font.`,
          true,
        );
      }
    }),
  );
  return [...loaded.values()];
}

function describeError(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
