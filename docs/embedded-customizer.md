# Embedded Customizer Protocol

Status: implemented (see `src/embedded-customizer.ts`)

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

### 6.2 Fields (version 1)

| Field    | Type     | Applies to        | Meaning                                             |
| -------- | -------- | ----------------- | --------------------------------------------------- |
| `type`   | string   | all               | Asserts the parameter type. Only `"number"` is defined in v1. |
| `unit`   | string   | number            | Display unit (`"mm"`, `"°"`, …). Cosmetic only; never affects the value. |
| `min`    | number   | number            | Minimum allowed value.                              |
| `max`    | number   | number            | Maximum allowed value.                              |
| `step`   | number   | number            | Increment for spinbox/slider widgets.               |
| `default`| number   | number            | Overrides the parameter's default value.            |
| `group`  | string   | all               | Moves the parameter into a tab named after the group (§6.3). |

Rules:

- `type` values other than `"number"` → warn, ignore the entry (reserved for
  future widget types).
- `min`/`max`/`step`/`default` on a parameter that is not a number → warn,
  ignore that field.
- `default` overrides the UI baseline (initial value, Reset target). Note the
  compatibility caveat: base OpenSCAD ignores the block, so a file whose
  `default` differs from its source literal renders differently in OpenSCAD
  than in the app. Keeping them in sync is recommended authoring practice.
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
- Unknown `type` values or type-inapplicable `params` fields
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
    "flanges":  { "group": "Advanced" }
  }
}
*/

// Diameter of the nut
diameter = 3;   // [1:0.5:24]

// Height
height = 2.4;   // [1:20]

// Add flanges
flanges = false;

/* [Hidden] */
_reserved = 0;

difference() {
    cylinder(h = height, d = diameter * 2, $fn = 6);
    cylinder(h = height, d = diameter, $fn = 32);
}
```
