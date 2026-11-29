# Embedded Customizer Protocol

Status: implemented (see `src/embedded-customizer.ts`).

This document specifies an embedded, comment-based protocol that extends the
OpenSCAD customizer syntax with features base OpenSCAD does not support:
presets, model metadata, and extra per-parameter fields.

The overriding constraint: **files must remain valid, unmodified OpenSCAD
sources.** Base OpenSCAD must parse and render such a file exactly as it would
without the block, and must be able to run it with the embedded presets via
its own `-p`/`-P` mechanism (see §5.2).

---

## 1. Block placement and extraction

The block lives inside a **block comment**:

```
/* @customizer {
  …JSON…
}
*/
```

Extraction rules:

1. The marker must occur inside a real block comment (a comment opened by
   `/*` and closed by the next `*/`, per C-style non-nesting rules). A marker
   sequence inside a string literal or a `//` line comment is ignored.
2. The comment's content must begin with `@customizer` (optional whitespace
   after `/*` is allowed), followed by optional whitespace, then `{`.
3. Placement is lenient: the block may appear anywhere in the file.
4. **The first qualifying block wins.** Later blocks are ignored without
   warning.
5. The JSON object is located by scanning from the `{` with a string- and
   escape-aware JSON scanner (so braces inside string literals do not
   terminate the object). After the closing `}` of the top-level object, only
   whitespace may appear before the closing `*/` of the comment. Anything
   else — including a missing terminator — invalidates the block (§7).

The block is a comment as far as the OpenSCAD language is concerned; the
existing customizer comment syntax (`/* [Tab] */`, trailing `// [...]`
widgets, etc.) is unaffected by it.

## 2. The `*/` constraint and slash escaping

The raw block text must never contain the character sequence `*/`, because
base OpenSCAD would terminate the comment there and expose the remainder of
the JSON as code. `/*` inside the block is avoided for the same defensive
reason (lexers disagree on nesting).

JSON itself provides the fix: **`\/` is a valid JSON escape for `/`.**

- **Producer rule:** every `/` inside a JSON string in the block must be
  written as `\/`. Since JSON has no division operator, `/` can only occur
  inside strings, so this guarantees the raw block contains neither `*/` nor
  `/*`, for any string content whatsoever.

  ```
  "license": "CC-BY-*\/-SA"     // correct
  "license": "CC-BY-*/-SA"      // forbidden: would break the comment
  ```

- **Reader rule:** parse with a standard JSON parser (which decodes `\/`
  transparently and also accepts unescaped `/`), then **validate that the raw
  JSON text between the opening `{` and the closing `}` contains no `*/`**
  (the comment's terminating `*/` is of course required, §1). If the payload
  contains `*/`, the entire block is invalid (§7). This catches hand-pasted content that would silently break the file
  in base OpenSCAD.

## 3. Top-level schema

```jsonc
{
  "fileFormatVersion": "1",
  "metadata": { … },          // optional; see §4
  "parameterSets": { … },     // optional; see §5
  "params": { … }             // optional; see §6
}
```

- `fileFormatVersion`: string or number. Missing → treated as `"1"`.
  Non-numeric, or a version greater than `1` → the block fails (§7).
- Unknown top-level keys are **silently ignored** (forward compatibility, and
  so that related-but-foreign JSON files can be pasted without noise).

### 3.1 Superset of the OpenSCAD sidecar format

A plain OpenSCAD parameter file (as produced by the OpenSCAD customizer's
"save preset" and consumed by `openscad -p file.json -P SetName`) is a valid
block:

```json
{
    "fileFormatVersion": "1",
    "parameterSets": {
        "FirstSet": {
            "Labeled_values": "13",
            "Numbers": "18"
        }
    }
}
```

Such a block can be pasted in as-is, and embedded `parameterSets` can be
copied out into a `.json` sidecar for use with the OpenSCAD command line.

## 4. `metadata`

Display-only model metadata. All fields optional strings; unknown keys are
ignored with a warning.

| Field         | Meaning                          |
| ------------- | -------------------------------- |
| `title`       | Human-readable model name        |
| `author`      | Model author                     |
| `license`     | License / usage terms            |
| `description` | Short model description          |

## 5. `parameterSets`

Named value-sets ("presets"). Keys are set names; values are objects mapping
**parameter names to values**.

### 5.1 Value encoding and forward compatibility

- Today, values are written exactly as in the OpenSCAD sidecar format:
  **strings** for every type (numbers, booleans, and vectors included).
- Readers must also accept native JSON `number` and `boolean` values.
- **Reserved for later:** object-shaped values (e.g. carrying per-value
  widget metadata). Readers must warn-and-skip unknown value shapes rather
  than invalidating the block.

### 5.2 Selection semantics

- Selecting a preset loads its values into the parameter form and then
  applies them (the same code path as the Apply button).
- Values are normalized **by the target parameter's type**: `"10"` → number,
  `"[2, 34]"` → vector, `"true"` → boolean; for a string-type parameter the
  string is taken verbatim. A value that cannot be parsed for its target type
  → warn, skip that key.
- **Unknown keys** (no matching parameter in the base parse) → warn.
- **Hidden parameters:** preset keys matching hidden parameters are allowed
  and produce no warning. Following OpenSCAD semantics ("stored but not
  retrieved"), their values are recorded but **ignored when applying**. This
  keeps presets portable between the GUI and the OpenSCAD command line.
- Presets are validated against the parsed model at load time, so warnings
  surface before any user interaction.

### 5.3 Preset metadata (`!metadata`)

A preset object may contain the reserved key `!metadata`, carrying display
metadata for the preset itself:

```jsonc
"parameterSets": {
    "smol": {
        "!metadata": {
            "description": "A really small cube, just a single millimetre."
        },
        "Size": "1"
    }
}
```

- The `!` prefix guarantees the key can never collide with a parameter name:
  OpenSCAD identifiers cannot contain `!`.
- The value must be an object; its fields are the same optional strings as the
  top-level `metadata` (§4). Today only `description` is surfaced in the UI
  (below the preset selector once the preset is chosen, and as the option's
  hover tooltip), but all four keys are accepted.
- Unknown keys inside `!metadata`, non-string values, and a non-object
  `!metadata` are downgraded to warnings.

## 6. `params`

Extra per-parameter configuration, keyed by parameter name. Entries refine
the widget definitions derived from the base customizer comment syntax.

### 6.1 Merge rule (precedence)

**Per parameter, per field:** a field defined in `params` **wins** over the
comment-derived definition; a field **not** defined in `params` **merges**
with (falls back to) the comment-derived definition.

Example: a comment `// [0:10]` defines a slider; `{"step": 0.5}` in `params`
keeps the slider's `min`/`max` from the comment but overrides the step to
`0.5`.

### 6.2 Fields

| Field    | Type     | Applies to        | Meaning                                             |
| -------- | -------- | ----------------- | --------------------------------------------------- |
| `type`   | string   | all               | Asserts the parameter type: `"number"`, `"string"`, `"bool"`, or `"vector"`. Must match the type derived from the source literal (§6.5). |
| `widget` | string   | all               | Overrides the widget (§6.2.1).                      |
| `description` | string | all           | Overrides the comment-derived description.          |
| `unit`   | string   | number, vector    | Display unit (`"mm"`, `"°"`, …). Cosmetic only; never affects the value. |
| `min`    | number   | number, vector    | Minimum allowed value. Vector: applies to every element. |
| `max`    | number   | number, vector    | Maximum allowed value. Vector: applies to every element. |
| `step`   | number   | number, vector    | Increment for spinbox/slider widgets. Vector: uniform step for all elements. |
| `steps`  | number[] | vector            | Per-element steps, overriding `step`. Length must equal the default vector's length. |
| `default`| typed    | all               | Overrides the parameter's default value. Must be shaped for the parameter's type: number, string, boolean, or an array of ≤ 4 numbers for vectors. |
| `maxLength` | integer | string         | Textbox maximum length / input width. Must be a positive integer. |
| `options`| option[] | number, string    | Dropdown options (§6.4). If present, forces the widget to `"dropdown"` unless `widget` says otherwise. |
| `group`  | string   | all               | Moves the parameter into a tab named after the group (§6.3). |
| `hidden` | boolean  | all               | Hides (or, with `false`, un-hides) the parameter (§6.5). |

#### Widget support matrix

Which `widget` values each `type` accepts, mirroring the comment-syntax
derivation in `src/customizer.ts`:

| Type   | Valid widgets              |
| ------ | -------------------------- |
| number | slider, spinbox, dropdown  |
| string | textbox, dropdown          |
| bool   | checkbox                   |
| vector | vector                     |

A `widget` value outside this matrix → warn, ignore the field.

Rules:

- `type` must match the type the source literal parses to; a mismatch →
  warn, ignore the whole entry. Retyping a parameter is deliberately not
  supported (§6.5).
- Fields only apply to the types listed in the table. Widget-dependent
  fields (`step`, `maxLength`, `options`) are validated against the
  *effective* widget after any `widget` override; otherwise → warn, ignore
  that field.
- `default` overrides the UI baseline (initial value, Reset target). Note the
  compatibility caveat: base OpenSCAD ignores the block, so a file whose
  `default` differs from its source literal renders differently in OpenSCAD
  than in the app. Keeping them in sync is recommended authoring practice.
- A `default` whose shape does not match the parameter's type → warn, ignore
  the field.
- `min` greater than `max` → warn, ignore both fields. On a slider, `min`/
  `max` may tighten the comment-derived range.
- `steps` whose length differs from the default vector's length, or
  `maxLength` that is not a positive integer → warn, ignore that field.
- `options` entries with wrongly typed values → warn, ignore that option;
  if every option is invalid → warn, ignore the field.
- An entry whose parameter name does not exist in the base parse (typo, or a
  variable in an `include`d file) → warn.
- Unknown fields inside an entry → warn.
- `group` must be a non-empty string. On a hidden parameter (which is never
  displayed, so it cannot join a visible group) → warn, ignore.

### 6.3 Groups

The `group` field moves parameters into a tab named after the group, exactly
as if the tab had been declared with a `/* [Name] */` comment:

```jsonc
"params": {
    "Center": { "group": "Advanced" }
}
```

- All parameters with the same group name become members of that tab; a
  grouped parameter leaves the global section (if it was a global parameter)
  and its previous tab.
- One tab is added per group name, appended to the tab list in
  first-appearance order (parameters keep their declaration order within
  their tab).
- The group is purely a display refinement; it never changes values or types.
- Parameters without a `group` keep their tab membership.

### 6.4 Dropdown options

```jsonc
"params": {
    "style": {
        "type": "string",
        "options": [ "hex", { "value": "sq", "label": "Square" } ]
    },
    "count": {
        "type": "number",
        "options": [ 0, 1, { "value": 10, "label": "S" } ]
    }
}
```

- An option is either a bare value (number for a number parameter, string
  for a string parameter — it serves as both value and label) or an object
  `{ "value": …, "label": string }`.
- Values must be valid for the parameter's type: a string option on a number
  parameter (or vice versa) → warn, ignore that option; if **all** options
  are invalid → warn, ignore the field.
- `options` on a bool or vector parameter → warn, ignore the field.

### 6.5 Constraints and type assertions

- **Type assertion.** `type` asserts the type derived from the source
  literal; it must match. A mismatch (e.g. `"string"` on a numeric literal)
  → warn, ignore the whole entry. Retyping is deliberately not supported:
  the source literal would disagree with the UI in base OpenSCAD — the same
  compatibility caveat as for `default`, but worse, because every value
  round-trip would change the file's meaning. (Reserved for a future
  version, along with object-shaped preset values.)
- **Constraint enforcement.** `min`/`max` constrain the widget (spinbox
  limits, slider range). Slider widgets may additionally *tighten* an
  existing comment-derived range.
- **Vector constraints.** `min`/`max`/`step` apply uniformly to all elements
  unless overridden per element by `steps`.
- **`hidden`.** `hidden: true` hides the parameter (same semantics as the
  `[Hidden]` comment) and, per upstream "stored but not retrieved"
  semantics, excludes it from applying presets, but keeps it in
  `parameterSets` round-trips. `hidden: false` on a comment-`[Hidden]`
  parameter un-hides it. Interacts with `group` as in §6.2: a hidden
  parameter cannot join a group.
- **Description override.** `description` replaces the comment-derived
  description, including the case where the source has none.

## 7. Failure modes

All failures are non-fatal to the rest of the application: the block is
ignored, a warning is shown, and the base comment-syntax parse stands.

Block-invalidating (the whole block is discarded):

- No valid JSON object / malformed JSON
- Missing `{` after the marker
- Missing `*/` terminator, or non-whitespace content between `}` and `*/`
- Raw block contains `*/` (§2)
- `fileFormatVersion` non-numeric or greater than `1`

Downgraded to warnings (the block remains in effect):

- Unknown keys in `parameterSets` presets
- Unparseable preset values
- Unknown keys / non-string values / non-object `!metadata` in presets (§5.3)
- `params` entries for nonexistent parameters
- `type` not matching the literal's type (whole entry ignored)
- Unknown or unsupported `widget` values (including widget–type mismatches)
- Type-inapplicable `params` fields (widget-dependent fields are checked
  against the effective widget)
- `min` greater than `max`
- `default` whose shape does not match the parameter's type
- Invalid `steps` lengths or non-positive-integer `maxLength`
- Wrongly typed `options` entries; fully invalid `options`
- Invalid `group` values (non-string, empty, or on a hidden parameter)
- Unknown keys in `metadata` / unknown fields in `params`
- Object-shaped preset values (until defined by a future version)

## 8. Complete example

```openscad
/* @customizer {
  "fileFormatVersion": "1",
  "metadata": {
    "title": "Hex nut",
    "author": "A. Maker",
    "license": "CC-BY-4.0",
    "description": "Parametric hex nut"
  },
  "parameterSets": {
    "M3":  { "!metadata": { "description": "Tight fit, may need reaming" },
             "diameter": "3",  "height": "2.4", "flanges": "false" },
    "M10": { "diameter": "10", "height": "8",   "flanges": "true"  }
  },
  "params": {
    "diameter": { "type": "number", "unit": "mm", "min": 1, "max": 24, "step": 0.5 },
    "height":   { "type": "number", "unit": "mm", "min": 1, "max": 20,
                  "description": "Nut thickness" },
    "style":    { "type": "string",
                  "options": [ "hex", { "value": "sq", "label": "Square" } ] },
    "offset":   { "type": "vector", "min": -10, "max": 10, "steps": [1, 0.5] },
    "flanges":  { "group": "Advanced" }
  }
}
*/

// Diameter of the nut
diameter = 3;   // [1:0.5:24]

// Height
height = 2.4;   // [1:20]

// Head style
style = "hex";   // [hex:Hex, square:Square]

// Body offset
offset = [0, 0];

// Add flanges
flanges = false;

/* [Hidden] */
_reserved = 0;

difference() {
    cylinder(h = height, d = diameter * 2, $fn = 6);
    cylinder(h = height, d = diameter, $fn = 32);
}
```
