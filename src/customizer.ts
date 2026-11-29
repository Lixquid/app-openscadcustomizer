/**
 * Parser for OpenSCAD Customizer parameters (see _reference/customizer-docs.wiki).
 *
 * Rules implemented:
 * - Only variables assigned in the main file (the directly downloaded model)
 *   are considered — never variables from `use`/`include`d files.
 * - Only simple literals: number, string, boolean, or a list of up to four
 *   numeric literals.
 * - Assignments must appear before the first `{` syntax element.
 * - A line containing only `/* [Hidden] *​/` hides following parameters;
 *   `/* [Global] *​/` parameters are shown on every tab; any other
 *   `/* [Name] *​/` starts a new tab.
 * - Trailing `// [ ... ]` comments select dropdown / slider / range widgets;
 *   trailing `// .5` sets a spinbox step; `// 8` sets a textbox length.
 */

export type ParamValue = number | boolean | string | number[];

export interface DropdownOption {
  value: number | string;
  label: string;
}

export type Widget =
  | { kind: "number"; widget: "slider"; min: number; max: number; step: number }
  | {
      kind: "number";
      widget: "spinbox";
      step: number;
      min?: number;
      max?: number;
    }
  | { kind: "number"; widget: "dropdown"; options: DropdownOption[] }
  | { kind: "string"; widget: "dropdown"; options: DropdownOption[] }
  | { kind: "string"; widget: "textbox"; maxLength?: number }
  | { kind: "bool"; widget: "checkbox" }
  | { kind: "vector"; widget: "vector"; steps: number[]; min?: number; max?: number };

export interface Param {
  name: string;
  type: "number" | "string" | "bool" | "vector";
  widget: Widget;
  description?: string;
  /** Display name of the tab the parameter belongs to. */
  tab: string;
  /** Global parameters are shown on every tab. */
  isGlobal: boolean;
  /** Hidden parameters are never displayed (see the [Hidden] tab comment). */
  hidden: boolean;
  /** Optional display unit from the embedded customizer block; cosmetic only. */
  unit?: string;
  defaultValue: ParamValue;
  /** Byte offsets of the default value literal in the source text. */
  valueStart: number;
  valueEnd: number;
}

export interface CustomizerModel {
  params: Param[];
  /** Ordered tab names (excluding Hidden; Global has no tab). */
  tabs: string[];
}

const NUMBER_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** A left-aligned comment directly above an assignment becomes its description. */
interface PendingDesc {
  content: string;
  line: number;
}

function isBlockCommentRange(source: string, start: number): boolean {
  return source.startsWith("/*", start);
}

/**
 * Parse the customizer parameters exposed by a .scad source file.
 */
export function parseCustomizer(source: string): CustomizerModel {
  const params: Param[] = [];
  const seenNames = new Set<string>();
  const declaredTabs: string[] = [];

  // Find block comment ranges so bracket groups inside them can be told
  // apart from `// [10:100]` option comments.
  const blockRanges: Array<[number, number]> = [];
  for (let i = 0; i < source.length - 1; i++) {
    if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      blockRanges.push([i, stop]);
      i = stop - 1;
    }
  }
  const inBlock = (offset: number) =>
    blockRanges.some(([s, e]) => offset >= s && offset < e);

  // Blank out comments and string literal contents (length-preserving) so
  // that structural detection (assignments, `;`, `{`) is reliable.
  const masked = maskSource(source);
  const firstBrace = masked.indexOf("{");
  const limit = firstBrace === -1 ? source.length : firstBrace;

  // Line table.
  const lineStarts: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n") lineStarts.push(i + 1);
  }
  const lineCount = lineStarts.length;
  const lineEnd = (line: number) =>
    line + 1 < lineCount ? lineStarts[line + 1] - 1 : source.length;

  let currentTab = "parameters";
  let hidden = false;
  let global = false;
  let pendingDesc: PendingDesc | null = null;
  let stopped = false;

  for (let line = 0; line < lineCount; line++) {
    const start = lineStarts[line];
    const end = lineEnd(line);
    if (start >= limit) break;
    const scanEnd = Math.min(end, limit);
    const text = source.slice(start, scanEnd);
    const lineMasked = masked.slice(start, scanEnd);

    // No code on this line: comment or blank line.
    if (lineMasked.trim() === "") {
      const trimmed = text.trim();
      if (trimmed === "") continue;

      // Block comment possibly declaring a tab: /* [Name] */
      const commentStart = start + text.indexOf("/*");
      if (isBlockCommentRange(source, commentStart)) {
        const groups = [...text.matchAll(/\[([^\]\n]*)\]/g)];
        if (groups.length > 0) {
          const name = groups.map((g) => g[1].trim()).join(" ").trim();
          if (name === "Hidden") {
            hidden = true;
          } else {
            hidden = false;
            if (name === "Global") {
              global = true;
            } else {
              global = false;
              currentTab = name || "parameters";
              if (!declaredTabs.includes(currentTab)) declaredTabs.push(currentTab);
            }
          }
          pendingDesc = null;
          continue;
        }
        // Plain block comment directly above an assignment acts as description.
        const content = text.replace(/\/\*+|\*+\//g, "").trim();
        if (content) pendingDesc = { content, line };
        continue;
      }

      // Line comment at column 0: candidate description.
      if (trimmed.startsWith("//") && !text.startsWith(" ")) {
        const content = trimmed.replace(/^\/\/+/, "").trim();
        if (content) pendingDesc = { content, line };
      }
      continue;
    }

    // Code line. Stop for good once the first `{` is reached; only an
    // assignment textually before the brace on the same line still counts.
    const braceInLine = lineMasked.indexOf("{");
    const effectiveMasked = braceInLine === -1 ? lineMasked : lineMasked.slice(0, braceInLine);
    const effectiveText = braceInLine === -1 ? text : text.slice(0, braceInLine);
    if (braceInLine !== -1) stopped = true;

    const assignment = parseAssignment(effectiveMasked, effectiveText, start);
    if (assignment) {
      const desc =
        pendingDesc && pendingDesc.line === line - 1 ? pendingDesc.content : undefined;
      const param = buildParam(assignment, desc, currentTab, global, hidden);
      if (param && !seenNames.has(param.name)) {
        seenNames.add(param.name);
        params.push(param);
      }
    }
    pendingDesc = null;

    if (stopped) break;
  }

  // Assemble the ordered tab list. Global parameters belong to no tab.
  const tabs = declaredTabs.filter((t) => t !== "Global");
  const usesDefaultTab = params.some((p) => !p.hidden && !p.isGlobal && p.tab === "parameters");
  if (usesDefaultTab && !tabs.includes("parameters")) tabs.unshift("parameters");
  if (tabs.length === 0 && params.some((p) => !p.hidden && !p.isGlobal)) tabs.push("parameters");

  return { params, tabs };
}

/** Blank out comments and string contents while preserving every offset. */
function maskSource(source: string): string {
  const out = source.split("");
  const n = source.length;
  let i = 0;
  while (i < n) {
    const c = source[i];
    if (c === "/" && source[i + 1] === "*") {
      let j = i + 2;
      while (j < n && !(source[j] === "*" && source[j + 1] === "/")) j++;
      const stop = Math.min(j + 2, n);
      for (let k = i; k < stop; k++) if (out[k] !== "\n") out[k] = " ";
      i = stop;
    } else if (c === "/" && source[i + 1] === "/") {
      while (i < n && source[i] !== "\n") {
        out[i] = " ";
        i++;
      }
    } else if (c === '"') {
      i++;
      while (i < n && source[i] !== '"') {
        if (source[i] === "\\") {
          out[i] = "x";
          if (i + 1 < n) out[i + 1] = "x";
          i += 2;
        } else {
          out[i] = "x";
          i++;
        }
      }
      i++; // closing quote
    } else {
      i++;
    }
  }
  return out.join("");
}

interface RawAssignment {
  name: string;
  valueText: string;
  valueStart: number;
  valueEnd: number;
  /** Trailing comment content after the semicolon, or null. */
  trailing: string | null;
}

/** Detect `name = <literal>;` on a single (masked) line. */
function parseAssignment(
  lineMasked: string,
  lineText: string,
  lineStart: number,
): RawAssignment | null {
  const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(lineMasked);
  if (!match) return null;
  const semi = lineMasked.indexOf(";", match.index);
  if (semi === -1) return null;
  const eqEnd = match.index + match[0].length;
  const valueStart = lineStart + advancePastSpace(lineMasked, eqEnd);
  const valueEnd = lineStart + semi;
  const valueText = lineText.slice(valueStart - lineStart, semi).trim();
  if (!valueText) return null;

  const after = lineMasked.slice(semi + 1);
  if (after.trim() !== "") return null; // trailing code, not a plain assignment

  // Use the original text after the semicolon for the options comment.
  const commentMatch = /\/\/\s*([^\n]*)/.exec(lineText.slice(semi));
  return {
    name: match[1],
    valueText,
    valueStart,
    valueEnd: lineStart + semi,
    trailing: commentMatch ? commentMatch[1].trim() : null,
  };
}

function advancePastSpace(text: string, from: number): number {
  let i = from;
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
}

interface ParsedLiteral {
  type: "number" | "string" | "bool" | "vector";
  value: ParamValue;
}

/** Parse a simple literal: number, string, boolean, or list of <=4 numbers. */
export function parseLiteral(text: string): ParsedLiteral | null {
  const t = text.trim();
  if (t === "true") return { type: "bool", value: true };
  if (t === "false") return { type: "bool", value: false };
  if (NUMBER_RE.test(t)) return { type: "number", value: parseFloat(t) };
  if (/^"(?:[^"\\]|\\.)*"$/.test(t)) {
    let value: string;
    try {
      value = JSON.parse(t.replace(/\\'/g, "'"));
    } catch {
      value = t.slice(1, -1);
    }
    return { type: "string", value };
  }
  if (/^\[[^[\]]*\]$/.test(t)) {
    const inner = t.slice(1, -1).trim();
    if (inner === "") return null;
    const parts = inner.split(",").map((p) => p.trim());
    if (parts.length > 4) return null;
    if (!parts.every((p) => NUMBER_RE.test(p))) return null;
    return { type: "vector", value: parts.map((p) => parseFloat(p)) };
  }
  return null;
}

function buildParam(
  raw: RawAssignment,
  description: string | undefined,
  tab: string,
  isGlobal: boolean,
  hidden: boolean,
): Param | null {
  const literal = parseLiteral(raw.valueText);
  if (!literal) return null;

  let widget: Widget;
  switch (literal.type) {
    case "bool":
      widget = { kind: "bool", widget: "checkbox" };
      break;
    case "number":
      widget = numberWidget(literal.value as number, raw.trailing);
      break;
    case "string":
      widget = stringWidget(literal.value as string, raw.trailing);
      break;
    case "vector":
      widget = vectorWidget(literal.value as number[], raw.trailing);
      break;
  }

  return {
    name: raw.name,
    type: literal.type,
    widget,
    description,
    tab: isGlobal ? "Global" : tab,
    isGlobal,
    hidden,
    defaultValue: literal.value,
    valueStart: raw.valueStart,
    valueEnd: raw.valueEnd,
  };
}

/** Parse `a:b(:c)` numeric triplets used by slider / ranged widgets. */
function parseNumericRange(text: string): number[] | null {
  const parts = text.split(":").map((p) => p.trim());
  if (parts.length < 1 || parts.length > 3) return null;
  if (!parts.every((p) => NUMBER_RE.test(p))) return null;
  return parts.map((p) => parseFloat(p));
}

function numberWidget(value: number, trailing: string | null): Widget {
  if (trailing) {
    const bracket = /^\[(.*)\]\s*$/.exec(trailing);
    if (bracket) {
      const inner = bracket[1].trim();
      const single = parseNumericRange(inner);
      if (single && inner.split(":").length >= 2) {
        // Slider: [max] is not possible here; [min:max] or [min:step:max].
        if (single.length === 2) {
          return { kind: "number", widget: "slider", min: single[0], max: single[1], step: guessStep(value) };
        }
        return { kind: "number", widget: "slider", min: single[0], step: single[1], max: single[2] };
      }
      if (single && single.length === 1) {
        // [50] — slider with a maximum only (Thingiverse compatibility).
        return { kind: "number", widget: "slider", min: 0, max: single[0], step: guessStep(value) };
      }
      const options = parseDropdownOptions(inner, true);
      if (options) return { kind: "number", widget: "dropdown", options };
    } else if (/^[+-]?(\.\d+|\d+\.?\d*)([eE][+-]?\d+)?$/.test(trailing)) {
      // Spinbox with an explicit step: // .5
      const step = parseFloat(trailing);
      if (step > 0) return { kind: "number", widget: "spinbox", step };
    }
  }
  return { kind: "number", widget: "spinbox", step: guessStep(value) };
}

function stringWidget(value: string, trailing: string | null): Widget {
  if (trailing) {
    const bracket = /^\[(.*)\]\s*$/.exec(trailing);
    if (bracket) {
      const options = parseDropdownOptions(bracket[1].trim(), false);
      if (options) return { kind: "string", widget: "dropdown", options };
    } else if (/^\d+$/.test(trailing)) {
      // Textbox with a length: // 8
      return { kind: "string", widget: "textbox", maxLength: parseInt(trailing, 10) };
    }
  }
  return { kind: "string", widget: "textbox" };
}

function vectorWidget(value: number[], trailing: string | null): Widget {
  if (trailing) {
    const bracket = /^\[(.*)\]\s*$/.exec(trailing);
    if (bracket) {
      const range = parseNumericRange(bracket[1].trim());
      if (range && range.length >= 2) {
        const step = range.length === 3 ? range[1] : 1;
        return { kind: "vector", widget: "vector", steps: value.map(() => step), min: range[0], max: range[range.length - 1] };
      }
    }
  }
  return {
    kind: "vector",
    widget: "vector",
    steps: value.map((v) => guessStep(v)),
  };
}

/**
 * Split bracket contents into dropdown options. Numeric defaults accept
 * plain numbers ([0, 1, 2]) and labeled numbers ([10:S, 20:M]); string
 * defaults accept plain and labeled strings ([S:Small, M:Medium]).
 */
function parseDropdownOptions(inner: string, numeric: boolean): DropdownOption[] | null {
  const items = inner.split(",").map((s) => s.trim()).filter((s) => s !== "");
  if (items.length === 0) return null;
  const options: DropdownOption[] = [];
  // Convention is value:label for both numbers ([10:S, 20:M]) and strings
  // ([S:Small, M:Medium]).
  for (const item of items) {
    const colon = item.indexOf(":");
    if (colon !== -1) {
      const rawValue = item.slice(0, colon).trim();
      const label = item.slice(colon + 1).trim();
      if (numeric) {
        if (!NUMBER_RE.test(rawValue)) return null;
        options.push({ value: parseFloat(rawValue), label });
      } else {
        options.push({ value: rawValue, label: label || rawValue });
      }
    } else {
      if (numeric && !NUMBER_RE.test(item)) return null;
      options.push({ value: numeric ? parseFloat(item) : item, label: item });
    }
  }
  return options;
}

/** Guess a spinbox step from the default value's decimal places. */
export function guessStep(value: number): number {
  if (Number.isInteger(value)) return 1;
  const decimals = (String(value).split(".")[1] ?? "").length;
  return Math.pow(10, -Math.min(decimals, 4));
}

/** Serialize an edited value back into an OpenSCAD literal. */
export function serializeValue(type: Param["type"], value: ParamValue): string {
  switch (type) {
    case "bool":
      return value ? "true" : "false";
    case "number":
      return formatNumber(value as number);
    case "string":
      return JSON.stringify(value);
    case "vector":
      return `[${(value as number[]).map(formatNumber).join(", ")}]`;
  }
}

function formatNumber(value: number): string {
  const rounded = Math.round(value * 1e9) / 1e9;
  return String(rounded);
}

/**
 * Rewrite the source so every parameter assignment carries the given value.
 * Only the default literal is replaced; surrounding comments and code are
 * preserved so the file keeps its customizer annotations.
 */
export function applyValues(
  source: string,
  params: Param[],
  values: Record<string, ParamValue>,
): string {
  const edits = params
    .filter((p) => !p.hidden && Object.hasOwn(values, p.name))
    .map((p) => ({ start: p.valueStart, end: p.valueEnd, text: serializeValue(p.type, values[p.name]) }))
    .sort((a, b) => b.start - a.start);
  let out = source;
  for (const e of edits) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}
