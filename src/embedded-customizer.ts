/**
 * Embedded Customizer Protocol (docs/embedded-customizer.md).
 *
 * Parses the `@customizer` block comment (see docs/embedded-customizer.md): an
 * extension of the
 * OpenSCAD customizer syntax carrying presets, model metadata, and extra
 * per-parameter fields. The block must remain valid, unmodified OpenSCAD
 * source — it lives inside a block comment and base OpenSCAD ignores it.
 *
 * All failures are non-fatal: a broken block is discarded with a warning and
 * the base comment-syntax parse stands.
 */

import {
  guessStep,
  parseLiteral,
  type CustomizerModel,
  type DropdownOption,
  type Param,
  type ParamValue,
  type Widget,
} from "./customizer";

// --- Public types -----------------------------------------------------------

export interface EmbeddedMetadata {
  title?: string;
  author?: string;
  license?: string;
  description?: string;
}

/** Metadata attached to a single preset via its reserved `!metadata` key. */
export type PresetMetadata = EmbeddedMetadata;

export interface NormalizedPreset {
  name: string;
  /** Normalized values keyed by parameter name (hidden parameters included). */
  values: Record<string, ParamValue>;
  /** Metadata from the preset's `!metadata` key, when present. */
  metadata: PresetMetadata | null;
}

export interface EmbeddedCustomizer {
  /** Warnings collected while parsing/validating/merging (block failures included). */
  warnings: string[];
  metadata: EmbeddedMetadata | null;
  /** Presets with values already normalized against the parsed model. */
  presets: NormalizedPreset[];
}

type ParamType = Param["type"];

/** Configuration for one parameter inside the block's `params` object. */
interface ParamEntry {
  /** Asserts the parameter's type; must match the source literal's type. */
  type?: ParamType;
  /** Overrides the comment-derived widget (§6.2.1). */
  widget?: string;
  /** Overrides the comment-derived description. */
  description?: string;
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  /** Per-element steps for vectors, overriding `step`. */
  steps?: number[];
  /** Overrides the parameter's default value; shape-checked at merge time. */
  default?: ParamValue;
  /** Textbox maximum length / input width. */
  maxLength?: number;
  /** Raw dropdown option entries; typed against the parameter at merge time. */
  options?: unknown[];
  /** Moves the parameter into a tab named after the group. */
  group?: string;
  /** Hides (or un-hides) the parameter. */
  hidden?: boolean;
}

const METADATA_KEYS = new Set(["title", "author", "license", "description"]);
const NUMBER_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

// --- Block extraction (§1, §2) ----------------------------------------------

export type BlockExtraction = {
  /** Parsed JSON payload, or null when no block was found or it is invalid. */
  data: Record<string, unknown> | null;
  /** Failure reason; null when a block was parsed or none exists at all. */
  error: string | null;
};

/**
 * Find and parse the first qualifying `@customizer` block comment.
 *
 * Block comments are scanned directly (skipping string literals and `//`
 * comments) so that marker sequences in strings or line comments are ignored,
 * and so the terminating star-slash matches what base OpenSCAD's lexer would
 * see.
 * Returns `{ data: null, error: null }` when no marker occurs at all.
 */
export function extractEmbeddedBlock(source: string): BlockExtraction {
  const n = source.length;
  let i = 0;
  while (i < n) {
    const c = source[i];
    if (c === '"') {
      i = skipString(source, i);
    } else if (c === "/" && source[i + 1] === "/") {
      i = skipLineComment(source, i);
    } else if (c === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2);
      const content = source.slice(i + 2, close === -1 ? n : close);
      const marker = /^\s*@customizer\s*\{/.exec(content);
      if (!marker) {
        if (close === -1) break; // Rest of the file is one unterminated comment.
        i = close + 2;
        continue;
      }
      // First qualifying block wins: this candidate is final, whether or not
      // it turns out to be valid.
      return parseBlockContent(content, marker[0].length - 1, close === -1);
    } else {
      i++;
    }
  }
  return { data: null, error: null };
}

/** Parse the content of one candidate comment; `brace` is the `{` offset. */
function parseBlockContent(content: string, brace: number, unterminated: boolean): BlockExtraction {
  if (unterminated) {
    return { data: null, error: "unterminated block comment (missing */)" };
  }
  const jsonEnd = findJsonObjectEnd(content, brace);
  if (jsonEnd === -1) {
    return { data: null, error: "malformed JSON (no closing } inside the comment)" };
  }
  const tail = content.slice(jsonEnd + 1);
  if (tail.trim() !== "") {
    return { data: null, error: "unexpected content between the JSON object and the closing */" };
  }
  const raw = content.slice(brace, jsonEnd + 1);
  // §2 reader rule: reject blocks whose raw JSON text contains a comment
  // terminator. Within a
  // properly lexed comment this cannot occur (the comment would have ended
  // there), so reaching it means the check is being applied defensively.
  if (raw.includes("*/")) {
    return { data: null, error: "raw block contains */" };
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return { data: null, error: `malformed JSON (${e instanceof Error ? e.message : String(e)})` };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { data: null, error: "the JSON payload must be an object" };
  }

  // fileFormatVersion: string or number, missing → "1"; non-numeric or > 1 fails.
  if (Object.hasOwn(data, "fileFormatVersion")) {
    const v = (data as Record<string, unknown>).fileFormatVersion;
    if (typeof v !== "string" && typeof v !== "number") {
      return { data: null, error: "fileFormatVersion must be a string or number" };
    }
    if (typeof v === "string" && v.trim() === "") {
      return { data: null, error: "fileFormatVersion must not be empty" };
    }
    const version = Number(v);
    if (!Number.isFinite(version)) {
      return { data: null, error: `fileFormatVersion ${JSON.stringify(v)} is not numeric` };
    }
    if (version > 1) {
      return { data: null, error: `fileFormatVersion ${version} is newer than the supported version 1` };
    }
  }
  return { data: data as Record<string, unknown>, error: null };
}

/** End index (inclusive) of the JSON object starting at `start`, or -1. */
function findJsonObjectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
    } else if (c === "{") {
      depth++;
    } else if (c === "}") {
      if (--depth === 0) return i;
    }
  }
  return -1;
}

/** Index just past a double-quoted string literal starting at `start`. */
function skipString(source: string, start: number): number {
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === "\\") i += 2;
    else if (source[i] === '"') return i + 1;
    else i++;
  }
  return source.length;
}

/** Index of the newline ending the `//` comment starting at `start`. */
function skipLineComment(source: string, start: number): number {
  const nl = source.indexOf("\n", start);
  return nl === -1 ? source.length : nl + 1;
}

// --- Structural validation (§3–§6) -------------------------------------------

interface ParsedBlock {
  metadata: EmbeddedMetadata | null;
  /** Raw preset value maps, keyed by parameter name. */
  parameterSets: Map<string, ParsedPreset>;
  params: Map<string, ParamEntry>;
}

interface ParsedPreset {
  /** Raw preset values, keyed by parameter name. */
  values: Map<string, unknown>;
  metadata: PresetMetadata | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate the block's structure, downgrading every problem to a warning. */
function parseBlock(data: Record<string, unknown>, warnings: string[]): ParsedBlock {
  const block: ParsedBlock = { metadata: null, parameterSets: new Map(), params: new Map() };

  const metadata = data.metadata;
  if (metadata !== undefined) {
    if (!isPlainObject(metadata)) {
      warnings.push('embedded customizer: "metadata" must be an object; ignored');
    } else {
      const meta: EmbeddedMetadata = {};
      for (const [key, value] of Object.entries(metadata)) {
        if (!METADATA_KEYS.has(key)) {
          warnings.push(`embedded customizer: unknown metadata key "${key}"`);
        } else if (typeof value !== "string") {
          warnings.push(`embedded customizer: metadata key "${key}" must be a string; ignored`);
        } else {
          meta[key as keyof EmbeddedMetadata] = value;
        }
      }
      block.metadata = meta;
    }
  }

  const parameterSets = data.parameterSets;
  if (parameterSets !== undefined) {
    if (!isPlainObject(parameterSets)) {
      warnings.push('embedded customizer: "parameterSets" must be an object; ignored');
    } else {
      for (const [name, set] of Object.entries(parameterSets)) {
        if (!isPlainObject(set)) {
          warnings.push(`embedded customizer: preset "${name}" must be an object; ignored`);
          continue;
        }
        // The reserved `!metadata` key carries display metadata for the preset
        // itself; it can never collide with a parameter name because OpenSCAD
        // identifiers cannot contain "!".
        let metadata: PresetMetadata | null = null;
        const rest: Array<[string, unknown]> = [];
        for (const [key, value] of Object.entries(set)) {
          if (key === "!metadata") {
            if (!isPlainObject(value)) {
              warnings.push(
                `embedded customizer: "!metadata" in preset "${name}" must be an object; ignored`,
              );
            } else {
              const meta: PresetMetadata = {};
              for (const [metaKey, metaValue] of Object.entries(value)) {
                if (!METADATA_KEYS.has(metaKey)) {
                  warnings.push(
                    `embedded customizer: unknown key "${metaKey}" in "!metadata" of preset "${name}"`,
                  );
                } else if (typeof metaValue !== "string") {
                  warnings.push(
                    `embedded customizer: "!metadata" key "${metaKey}" of preset "${name}" must be a string; ignored`,
                  );
                } else {
                  meta[metaKey as keyof PresetMetadata] = metaValue;
                }
              }
              metadata = meta;
            }
          } else {
            rest.push([key, value]);
          }
        }
        const values = new Map<string, unknown>();
        for (const [key, value] of rest) {
          if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
            values.set(key, value);
          } else {
            // Object-shaped values are reserved for a future version.
            warnings.push(
              `embedded customizer: unsupported value shape for "${key}" in preset "${name}"; skipped`,
            );
          }
        }
        block.parameterSets.set(name, { values, metadata });
      }
    }
  }

  const params = data.params;
  if (params !== undefined) {
    if (!isPlainObject(params)) {
      warnings.push('embedded customizer: "params" must be an object; ignored');
    } else {
      for (const [name, entry] of Object.entries(params)) {
        if (!isPlainObject(entry)) {
          warnings.push(`embedded customizer: params entry for "${name}" must be an object; ignored`);
          continue;
        }
        const parsed: ParamEntry = {};
        let valid = true;
        for (const [field, value] of Object.entries(entry)) {
          switch (field) {
            case "type":
              if (value !== "number" && value !== "string" && value !== "bool" && value !== "vector") {
                warnings.push(
                  `embedded customizer: unknown type ${JSON.stringify(value)} for parameter "${name}"; entry ignored`,
                );
                valid = false;
              } else {
                parsed.type = value;
              }
              break;
            case "widget":
            case "description":
              if (typeof value !== "string") {
                warnings.push(
                  `embedded customizer: "${field}" for parameter "${name}" must be a string; ignored`,
                );
              } else {
                parsed[field] = value;
              }
              break;
            case "unit":
              if (typeof value !== "string") {
                warnings.push(`embedded customizer: "unit" for parameter "${name}" must be a string; ignored`);
              } else {
                parsed.unit = value;
              }
              break;
            case "min":
            case "max":
            case "step":
              if (typeof value !== "number" || !Number.isFinite(value)) {
                warnings.push(`embedded customizer: "${field}" for parameter "${name}" must be a number; ignored`);
              } else {
                parsed[field] = value;
              }
              break;
            case "steps":
              if (
                !Array.isArray(value) ||
                !value.every((v) => typeof v === "number" && Number.isFinite(v))
              ) {
                warnings.push(
                  `embedded customizer: "steps" for parameter "${name}" must be an array of numbers; ignored`,
                );
              } else {
                parsed.steps = value;
              }
              break;
            case "default":
              if (!isDefaultShaped(value)) {
                warnings.push(
                  `embedded customizer: "default" for parameter "${name}" must be a number, string, boolean, or an array of at most 4 numbers; ignored`,
                );
              } else {
                parsed.default = value as ParamValue;
              }
              break;
            case "maxLength":
              if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
                warnings.push(
                  `embedded customizer: "maxLength" for parameter "${name}" must be a positive integer; ignored`,
                );
              } else {
                parsed.maxLength = value;
              }
              break;
            case "options":
              if (!Array.isArray(value)) {
                warnings.push(`embedded customizer: "options" for parameter "${name}" must be an array; ignored`);
              } else {
                parsed.options = value;
              }
              break;
            case "group":
              if (typeof value !== "string") {
                warnings.push(`embedded customizer: "group" for parameter "${name}" must be a string; ignored`);
              } else if (value.trim() === "") {
                warnings.push(`embedded customizer: "group" for parameter "${name}" must not be empty; ignored`);
              } else {
                parsed.group = value;
              }
              break;
            case "hidden":
              if (typeof value !== "boolean") {
                warnings.push(`embedded customizer: "hidden" for parameter "${name}" must be a boolean; ignored`);
              } else {
                parsed.hidden = value;
              }
              break;
            default:
              warnings.push(`embedded customizer: unknown field "${field}" in params entry for "${name}"`);
          }
          if (!valid) break;
        }
        if (valid) block.params.set(name, parsed);
      }
    }
  }

  return block;
}

// --- Merge into the base model (§6) -------------------------------------------

// --- Merge into the base model (§6) -------------------------------------------

/** Which `widget` values each parameter type accepts (§6.2.1). */
const TYPE_WIDGETS: Record<ParamType, ReadonlySet<string>> = {
  number: new Set(["slider", "spinbox", "dropdown"]),
  string: new Set(["textbox", "dropdown"]),
  bool: new Set(["checkbox"]),
  vector: new Set(["vector"]),
};

/** Coarse parse-stage shape check; the typed check happens at merge time. */
function isDefaultShaped(value: unknown): boolean {
  if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") return true;
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 4 &&
    value.every((v) => typeof v === "number" && Number.isFinite(v))
  );
}

/** Shape-check a `default` against the parameter's type (§6.2). */
function defaultMatchesType(type: ParamType, value: ParamValue): boolean {
  switch (type) {
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "string":
      return typeof value === "string";
    case "bool":
      return typeof value === "boolean";
    case "vector":
      return (
        Array.isArray(value) &&
        value.length >= 1 &&
        value.length <= 4 &&
        value.every((v) => typeof v === "number" && Number.isFinite(v))
      );
  }
}

/**
 * Apply a `widget` override, carrying over compatible fields from the current
 * widget so an override to the same widget kind is a no-op and related kinds
 * keep their constraints (e.g. spinbox → slider keeps min/max/step).
 */
function applyWidgetOverride(param: Param, widget: string, warnings: string[]): void {
  if (!TYPE_WIDGETS[param.type].has(widget)) {
    warnings.push(
      `embedded customizer: "widget" value ${JSON.stringify(widget)} is not valid for the ${param.type} parameter "${param.name}"; ignored`,
    );
    return;
  }
  const old = param.widget;
  if (widget === old.widget) return;
  switch (widget) {
    case "slider": {
      const oldRange = old.widget === "slider" || old.widget === "spinbox" ? old : null;
      const min = oldRange?.min ?? 0;
      param.widget = {
        kind: "number",
        widget: "slider",
        min,
        max: oldRange?.max ?? Math.max(min, param.defaultValue as number),
        step: oldRange?.step ?? guessStep(param.defaultValue as number),
      };
      break;
    }
    case "spinbox": {
      const oldRange = old.widget === "slider" || old.widget === "spinbox" ? old : null;
      param.widget = {
        kind: "number",
        widget: "spinbox",
        step: oldRange?.step ?? guessStep(param.defaultValue as number),
        ...(oldRange?.min !== undefined ? { min: oldRange.min } : {}),
        ...(oldRange?.max !== undefined ? { max: oldRange.max } : {}),
      };
      break;
    }
    case "dropdown": {
      const options =
        old.widget === "dropdown"
          ? old.options
          : [{ value: param.defaultValue as number | string, label: String(param.defaultValue) }];
      param.widget = { kind: param.type as "number" | "string", widget: "dropdown", options };
      break;
    }
    case "textbox": {
      const oldMaxLength = old.widget === "textbox" ? old.maxLength : undefined;
      param.widget = {
        kind: "string",
        widget: "textbox",
        ...(oldMaxLength !== undefined ? { maxLength: oldMaxLength } : {}),
      };
      break;
    }
    // "checkbox" and "vector" can never differ from the current widget kind
    // (the support matrix only admits one widget per bool/vector parameter).
  }
}

/** Type-check the raw `options` entries against the parameter type (§6.4). */
function validateOptions(
  raw: unknown[],
  type: "number" | "string",
  name: string,
  warnings: string[],
): DropdownOption[] | null {
  const wantNumber = type === "number";
  const options: DropdownOption[] = [];
  for (const [i, item] of raw.entries()) {
    // An option is a bare value or an { "value", "label" } object.
    let option: DropdownOption | null = null;
    if (typeof item === "number" || typeof item === "string") {
      option = { value: item, label: String(item) };
    } else if (
      isPlainObject(item) &&
      typeof item.label === "string" &&
      (typeof item.value === "number" || typeof item.value === "string")
    ) {
      option = { value: item.value, label: item.label };
    }
    if (option !== null && wantNumber && (typeof option.value !== "number" || !Number.isFinite(option.value))) {
      option = null;
    }
    if (option !== null && !wantNumber && typeof option.value !== "string") option = null;
    if (option === null) {
      warnings.push(
        `embedded customizer: option ${i} for parameter "${name}" must be a ${type} value or a { "value", "label" } object; ignored`,
      );
      continue;
    }
    options.push(option);
  }
  if (options.length === 0) {
    warnings.push(`embedded customizer: "options" for parameter "${name}" contains no valid entries; ignored`);
    return null;
  }
  return options;
}

/** Merge the block's `params` entries into the parsed model (in place). */
function mergeParams(
  model: CustomizerModel,
  entries: Map<string, ParamEntry>,
  warnings: string[],
): void {
  const byName = new Map<string, Param>(model.params.map((p) => [p.name, p]));
  const groups = new Map<Param, string>();
  for (const [name, entry] of entries) {
    const param = byName.get(name);
    if (!param) {
      warnings.push(`embedded customizer: params entry for unknown parameter "${name}"`);
      continue;
    }
    if (entry.type !== undefined && entry.type !== param.type) {
      warnings.push(
        `embedded customizer: params entry for "${name}" asserts type ${JSON.stringify(entry.type)} but the parameter is ${param.type}; entry ignored`,
      );
      continue;
    }

    // Hiddenness first: an un-hidden parameter can join a group below, and a
    // newly hidden one cannot.
    if (entry.hidden !== undefined) param.hidden = entry.hidden;

    if (entry.description !== undefined) param.description = entry.description;
    if (entry.widget !== undefined) applyWidgetOverride(param, entry.widget, warnings);

    if (entry.unit !== undefined) {
      if (param.type === "number" || param.type === "vector") param.unit = entry.unit;
      else {
        warnings.push(
          `embedded customizer: "unit" applies only to number and vector parameters; ignored for "${name}"`,
        );
      }
    }

    if (entry.default !== undefined) {
      if (defaultMatchesType(param.type, entry.default)) param.defaultValue = entry.default;
      else {
        warnings.push(
          `embedded customizer: "default" for parameter "${name}" does not match the parameter's type; ignored`,
        );
      }
    }

    // `options` participates in the effective widget: when present and valid
    // it forces the dropdown widget unless `widget` was given explicitly (§6.4).
    if (entry.options !== undefined) {
      if (param.type === "number" || param.type === "string") {
        const options = validateOptions(entry.options, param.type, name, warnings);
        if (options !== null) {
          const widget = param.widget.widget;
          if (widget === "dropdown") {
            param.widget = { kind: param.type, widget: "dropdown", options };
          } else if (entry.widget === undefined) {
            param.widget = { kind: param.type, widget: "dropdown", options };
          } else {
            warnings.push(
              `embedded customizer: "options" do not apply to the ${widget} widget of parameter "${name}"; ignored`,
            );
          }
        }
      } else {
        warnings.push(
          `embedded customizer: "options" apply only to number and string parameters; ignored for "${name}"`,
        );
      }
    }

    // Widget-dependent fields are validated against the *effective* widget
    // (after any `widget` override and `options`-forced dropdown).
    const widget = param.widget;
    if (param.type === "number") {
      const w = widget as Extract<Widget, { kind: "number" }>;
      if (w.widget === "slider" || w.widget === "spinbox") {
        let { min, max } = entry;
        if (min !== undefined && max !== undefined && min > max) {
          warnings.push(
            `embedded customizer: "min" is greater than "max" for parameter "${name}"; both ignored`,
          );
          min = max = undefined;
        }
        if (min !== undefined) w.min = min;
        if (max !== undefined) w.max = max;
        if (entry.step !== undefined) {
          if (entry.step > 0) w.step = entry.step;
          else warnings.push(`embedded customizer: "step" for parameter "${name}" must be positive; ignored`);
        }
      } else if (entry.min !== undefined || entry.max !== undefined || entry.step !== undefined) {
        warnings.push(
          `embedded customizer: min/max/step do not apply to the dropdown widget of parameter "${name}"; ignored`,
        );
      }
    } else if (param.type === "vector") {
      const w = widget as Extract<Widget, { kind: "vector" }>;
      if (entry.min !== undefined || entry.max !== undefined) {
        const { min, max } = entry;
        if (min !== undefined && max !== undefined && min > max) {
          warnings.push(
            `embedded customizer: "min" is greater than "max" for parameter "${name}"; both ignored`,
          );
        } else {
          if (min !== undefined) w.min = min;
          if (max !== undefined) w.max = max;
        }
      }
      if (entry.step !== undefined) {
        const step = entry.step;
        if (step > 0) w.steps = w.steps.map(() => step);
        else warnings.push(`embedded customizer: "step" for parameter "${name}" must be positive; ignored`);
      }
      if (entry.steps !== undefined) {
        // `steps` overrides `step` and must match the (possibly overridden)
        // default vector's length.
        const length = (param.defaultValue as number[]).length;
        if (entry.steps.length !== length) {
          warnings.push(
            `embedded customizer: "steps" for parameter "${name}" must have ${length} entr${length === 1 ? "y" : "ies"} to match the default vector; ignored`,
          );
        } else if (!entry.steps.every((s) => s > 0)) {
          warnings.push(
            `embedded customizer: "steps" for parameter "${name}" must all be positive; ignored`,
          );
        } else {
          w.steps = [...entry.steps];
        }
      }
    } else if (param.type === "string") {
      const w = widget as Extract<Widget, { kind: "string" }>;
      if (w.widget === "textbox") {
        if (entry.maxLength !== undefined) w.maxLength = entry.maxLength;
      } else if (entry.maxLength !== undefined) {
        warnings.push(
          `embedded customizer: "maxLength" does not apply to the dropdown widget of parameter "${name}"; ignored`,
        );
      }
    }

    // Type-inapplicable fields → warn, ignore. Widget-dependent fields are
    // reported above against the effective widget, so only the type-level
    // applicability is checked here.
    const FIELD_TYPES: Record<string, ParamType[]> = {
      unit: ["number", "vector"],
      min: ["number", "vector"],
      max: ["number", "vector"],
      step: ["number", "vector"],
      steps: ["vector"],
      maxLength: ["string"],
    };
    for (const [field, types] of Object.entries(FIELD_TYPES)) {
      const value = entry[field as keyof ParamEntry];
      if (value !== undefined && !types.includes(param.type)) {
        warnings.push(
          `embedded customizer: "${field}" applies only to ${types.join(" and ")} parameters; ignored for "${name}"`,
        );
      }
    }

    // The group applies to every parameter type — but not to hidden ones,
    // which are never displayed and so can never join a tab. Checked against
    // the effective hiddenness (after any `hidden` field above).
    if (entry.group !== undefined) {
      if (param.hidden) {
        warnings.push(
          `embedded customizer: "group" has no effect on the hidden parameter "${name}"; ignored`,
        );
      } else {
        groups.set(param, entry.group);
      }
    }
  }

  // A "group" acts exactly like a /* [Name] */ tab declaration: its members
  // move into a tab named after the group (leaving the global section, if
  // they were in it), and the tab list gains one entry per group name in
  // first-appearance order.
  for (const [param, group] of groups) {
    param.tab = group;
    param.isGlobal = false;
  }
  for (const group of groups.values()) {
    if (!model.tabs.includes(group)) model.tabs.push(group);
  }
}

// --- Preset normalization (§5.2) ----------------------------------------------

/** Normalize one preset value against its target parameter, or undefined. */
function normalizePresetValue(
  param: Param,
  raw: unknown,
  presetName: string,
  warnings: string[],
): ParamValue | undefined {
  const fail = () => {
    warnings.push(
      `embedded customizer: value for "${param.name}" in preset "${presetName}" cannot be parsed as ${param.type}; skipped`,
    );
    return undefined;
  };
  switch (param.type) {
    case "number": {
      if (typeof raw === "number") return raw;
      if (typeof raw === "string" && NUMBER_RE.test(raw.trim())) return parseFloat(raw);
      return fail();
    }
    case "bool": {
      if (typeof raw === "boolean") return raw;
      if (raw === "true") return true;
      if (raw === "false") return false;
      return fail();
    }
    case "string": {
      if (typeof raw === "string") return raw;
      if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
      return fail();
    }
    case "vector": {
      if (typeof raw === "string") {
        const literal = parseLiteral(raw);
        if (literal && literal.type === "vector") return literal.value;
      }
      return fail();
    }
  }
}

function normalizePresets(
  model: CustomizerModel,
  parameterSets: Map<string, ParsedPreset>,
  warnings: string[],
): NormalizedPreset[] {
  const byName = new Map<string, Param>(model.params.map((p) => [p.name, p]));
  const presets: NormalizedPreset[] = [];
  for (const [name, set] of parameterSets) {
    const values: Record<string, ParamValue> = {};
    for (const [key, raw] of set.values) {
      const param = byName.get(key);
      if (!param) {
        warnings.push(`embedded customizer: preset "${name}" sets unknown parameter "${key}"`);
        continue;
      }
      // Hidden parameters are allowed without warning ("stored but not
      // retrieved"); their values are recorded but ignored when applying.
      const value = normalizePresetValue(param, raw, name, warnings);
      if (value !== undefined) values[key] = value;
    }
    presets.push({ name, values, metadata: set.metadata });
  }
  return presets;
}

// --- Entry point ----------------------------------------------------------------

/**
 * Process the embedded customizer block of `source` against the base parse
 * `model`, which is refined in place (units, ranges, defaults, groups). Returns
 * the model metadata, ready-to-apply presets, and every warning encountered.
 */
export function applyEmbeddedCustomizer(
  source: string,
  model: CustomizerModel,
): EmbeddedCustomizer {
  const warnings: string[] = [];
  const extracted = extractEmbeddedBlock(source);
  if (extracted.data === null) {
    if (extracted.error !== null) {
      warnings.push(`embedded customizer: block ignored — ${extracted.error}`);
    }
    return { warnings, metadata: null, presets: [] };
  }

  const block = parseBlock(extracted.data, warnings);
  mergeParams(model, block.params, warnings);
  const presets = normalizePresets(model, block.parameterSets, warnings);
  return { warnings, metadata: block.metadata, presets };
}
