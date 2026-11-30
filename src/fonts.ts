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
  const searchResponse = await fetch(searchUrl);
  if (!searchResponse.ok) {
    throw new Error(`HTTP ${searchResponse.status} while searching for ${family}`);
  }
  const results = (await searchResponse.json()) as FontSearchResult[];
  const match =
    results.find(
      (result) => result.family.toLowerCase() === family.toLowerCase(),
    ) ?? results[0];
  if (!match) return null;
  const detailResponse = await fetch(`${FONTSEARCH_BASE}/${match.id}`);
  if (!detailResponse.ok) {
    throw new Error(`HTTP ${detailResponse.status} while fetching ${match.id}`);
  }
  return (await detailResponse.json()) as FontDetail;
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
 */
export async function collectFonts(
  files: Record<string, string>,
  log: (message: string, warning?: boolean) => void,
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
  const specs = scanFontSpecs(files).filter((spec) => !isBundled(spec));
  if (specs.length === 0) return [];
  log(`Resolving ${specs.length} font reference(s): ${specs.join(", ")}`);

  const loaded = new Map<string, LoadedFont>();
  await Promise.all(
    specs.map(async (spec) => {
      try {
        const request = parseFontSpec(spec);
        const detail = await findFontFamily(request.family);
        if (!detail) {
          log(
            `Font "${spec}" was not found on Fontsource; text() will use a bundled or default font.`,
            true,
          );
          return;
        }
        const variant = chooseVariant(detail, request);
        if (!variant) {
          log(`Font "${spec}" has no downloadable TTF variant on Fontsource.`, true);
          return;
        }
        const response = await fetch(variant.url);
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} while downloading ${variant.url}`);
        }
        const filename = `${detail.id}-${variant.weight}-${variant.styleKey}.ttf`;
        const data = new Uint8Array(await response.arrayBuffer());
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
