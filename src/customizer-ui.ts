/**
 * Customizer panel UI: builds the parameter form from a parsed
 * CustomizerModel, groups parameters into tabs, and exposes the edited
 * values. Nothing here triggers a render — the explicit Apply button does.
 */

import type { CustomizerModel, DropdownOption, Param, ParamValue } from "./customizer";
import type { EmbeddedCustomizer, NormalizedPreset } from "./embedded-customizer";
import { arrowBackUpIcon, chevronDownIcon, chevronUpIcon } from "./icons";

export interface CustomizerPanel {
  /** Current edited values, keyed by parameter name. */
  getValues(): Record<string, ParamValue>;
  /** Set busy state (disables buttons while a render is in flight). */
  setBusy(busy: boolean): void;
  /** Remove the panel from the DOM. */
  destroy(): void;
}

interface WidgetElement {
  el: HTMLElement;
  /** Push the current value back into the widget (used by Reset). */
  sync: () => void;
}

/**
 * Render the model metadata from the embedded customizer block into its own
 * section above the customizer panel. Returns whether anything was rendered.
 */
export function mountMetadata(
  embedded: EmbeddedCustomizer | undefined,
  container: HTMLElement,
): boolean {
  container.textContent = "";
  container.classList.remove("collapsed");
  const meta = embedded?.metadata;
  if (!meta) {
    container.hidden = true;
    return false;
  }
  container.hidden = false;

  // Byline and description can be hidden by clicking the title, collapsing
  // the section to a single title line. Only possible when there is anything
  // besides the title to hide.
  let title: HTMLHeadingElement | null = null;
  let chevron: HTMLElement | null = null;
  if (meta.title) {
    title = document.createElement("h2");
    title.className = "metadata-title";
    const titleText = document.createElement("span");
    titleText.textContent = meta.title;
    title.append(titleText);
    // Tabler chevron pointing up while expanded, down while collapsed. The
    // SVG uses stroke="currentColor" so it follows the title's text color.
    chevron = document.createElement("span");
    chevron.className = "metadata-chevron";
    chevron.innerHTML = chevronUpIcon;
    title.append(chevron);
  }
  const collapsible: HTMLElement[] = [];
  if (meta.author || meta.license) {
    const byline = document.createElement("p");
    byline.className = "metadata-byline";
    byline.textContent = [meta.author, meta.license].filter(Boolean).join(" · ");
    collapsible.push(byline);
  }
  if (meta.description) {
    const desc = document.createElement("p");
    desc.className = "metadata-description";
    appendWithLineBreaks(desc, meta.description);
    collapsible.push(desc);
  }
  container.append(title!, ...collapsible);
  if (title && chevron && collapsible.length > 0) {
    title.classList.add("collapsible");
    title.setAttribute("role", "button");
    title.setAttribute("tabindex", "0");
    title.setAttribute("aria-expanded", "true");
    const setCollapsed = (collapsed: boolean) => {
      container.classList.toggle("collapsed", collapsed);
      chevron!.innerHTML = collapsed ? chevronDownIcon : chevronUpIcon;
      title!.setAttribute("aria-expanded", String(!collapsed));
    };
    const toggle = () => setCollapsed(!container.classList.contains("collapsed"));
    title.addEventListener("click", toggle);
    title.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle();
      }
    });
  }
  return true;
}

/**
 * Append `text` to `el`, converting embedded newlines to <br> elements so
 * multi-line descriptions render their line breaks instead of collapsing.
 */
function appendWithLineBreaks(el: HTMLElement, text: string): void {
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (i > 0) el.append(document.createElement("br"));
    if (line) el.append(document.createTextNode(line));
  });
}

export function mountCustomizer(
  model: CustomizerModel,
  container: HTMLElement,
  onRender: () => void,
  embedded?: EmbeddedCustomizer,
): CustomizerPanel | null {
  container.textContent = "";
  const params = model.params.filter((p) => !p.hidden);
  if (params.length === 0) {
    container.hidden = true;
    return null;
  }
  container.hidden = false;

  const values: Record<string, ParamValue> = {};
  for (const p of params) values[p.name] = p.defaultValue;
  /** The "preset or default" baseline: updated only by preset selection and
   *  Reset, never by Apply. Drives the modified indicator, the per-field
   *  revert buttons, and the Reset button. */
  const defaults: Record<string, ParamValue> = { ...values };
  /** Values reflected by the currently rendered model, updated by Apply and
   *  preset selection. The Apply button compares against this. */
  const applied: Record<string, ParamValue> = { ...values };

  const widgetEls = new Map<Param, WidgetElement>();
  // Value equality for scalars and vectors (vectors are compared by value so
  // reverting or re-entering the same components clears the modified state).
  const valueEquals = (a: ParamValue, b: ParamValue) => {
    if (Array.isArray(a) && Array.isArray(b))
      return a.length === b.length && a.every((x, i) => x === b[i]);
    return a === b;
  };

  // The Apply button is only enabled while any value differs from the
  // rendered model (i.e. there is something to apply).
  let dirty = false;
  let busy = false;
  // Present when the model embeds a customizer block with presets.
  let presetSelect: HTMLSelectElement | null = null;
  /** Whether the field differs from the preset or default it came from. */
  const isParamModified = (p: Param) => !valueEquals(values[p.name], defaults[p.name]);
  const isDirty = () => params.some((p) => !valueEquals(values[p.name], applied[p.name]));
  // Refresh callbacks for the rows currently in the DOM, keyed by parameter.
  // Cleared and rebuilt by showTab since rows are rebuilt on every tab switch.
  const rowUpdaters = new Map<Param, () => void>();
  const updateApplyButton = () => {
    dirty = isDirty();
    renderButton.disabled = busy || !dirty;
    renderButton.title = dirty ? "Apply changes" : "No changes to apply";
    for (const update of rowUpdaters.values()) update();
    updateTabHighlights();
  };

  /**
   * Load a preset's values into the form and apply them — the same code path
   * as the Apply button: the loaded values become the new baseline.
   * A preset is the "Initial" preset plus its own changes: every parameter is
   * first restored to its initial value, then the preset's values are applied
   * on top. Selecting presets is therefore never cumulative or order
   * dependent. Values for hidden parameters are recorded in the preset but
   * ignored here, mirroring OpenSCAD's "stored but not retrieved" semantics.
   */
  function applyPreset(preset: NormalizedPreset) {
    for (const p of params) {
      values[p.name] = Object.hasOwn(preset.values, p.name)
        ? preset.values[p.name]
        : p.defaultValue;
    }
    for (const we of widgetEls.values()) we.sync();
    // The preset becomes the new preset/default baseline; the model re-renders
    // with the preset values, so they are the applied values too.
    for (const p of params) {
      defaults[p.name] = values[p.name];
      applied[p.name] = values[p.name];
    }
    updateApplyButton();
    onRender();
  }

  // --- Header -------------------------------------------------------------
  // With presets the Reset/Apply buttons live in the "Customize Everything"
  // toggle row instead (see below); only the title stays in the header.
  const presets = embedded?.presets ?? [];
  const header = document.createElement("div");
  header.className = "customizer-header";

  const title = document.createElement("h2");
  title.textContent = "Customize";
  header.append(title);

  const resetButton = document.createElement("button");
  resetButton.type = "button";
  resetButton.textContent = "Reset";

  const renderButton = document.createElement("button");
  renderButton.type = "button";
  renderButton.classList.add("primary");
  renderButton.textContent = "Apply";
  renderButton.disabled = true;
  renderButton.addEventListener("click", () => {
    // The rendered model now reflects the form's values. This does not touch
    // the preset/default baseline, so fields changed away from the preset or
    // default keep their modified highlight and revert buttons.
    for (const p of params) applied[p.name] = values[p.name];
    updateApplyButton();
    onRender();
  });
  if (presets.length === 0) header.append(resetButton, renderButton);
  container.append(header);

  // Built-in "Initial" preset: restores every parameter to its initial value
  // in the model's variables. Not created when the model defines its own
  // "Initial" preset (which then takes precedence), nor when any model preset
  // has no fields set (besides metadata): applying such an empty preset
  // already leaves every parameter at its initial value, so the injected
  // preset would be identical to the first one.
  const hasEmptyPreset = presets.some((p) => Object.keys(p.values).length === 0);
  const initialPreset: NormalizedPreset | null =
    hasEmptyPreset || presets.some((p) => p.name === "Initial")
      ? null
      : {
          name: "Initial",
          values: Object.fromEntries(params.map((p) => [p.name, p.defaultValue])),
          metadata: null,
        };
  const allPresets: NormalizedPreset[] =
    initialPreset === null ? presets : [initialPreset, ...presets];
  /** Resolve a dropdown value to a preset; the built-in Initial is included. */
  const findPreset = (name: string): NormalizedPreset | undefined =>
    name === "Initial" && initialPreset !== null
      ? initialPreset
      : presets.find((p) => p.name === name);
  if (presets.length > 0) {
    const row = document.createElement("div");
    row.className = "customizer-presets";
    const label = document.createElement("label");
    label.textContent = "Preset";
    label.htmlFor = "customizer-preset";
    row.append(label);
    const select = document.createElement("select");
    select.id = "customizer-preset";
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Select a preset…";
    // Pure placeholder: shown (in the accent color) on first load, but never
    // selectable from the dropdown once another option is chosen.
    placeholder.disabled = true;
    placeholder.selected = true;
    select.append(placeholder);
    for (const preset of allPresets) {
      const option = document.createElement("option");
      option.value = preset.name;
      option.textContent = preset.name;
      // Hover tooltip for presets carrying metadata.
      if (preset.metadata?.description) option.title = preset.metadata.description;
      select.append(option);
    }
    // Highlight the combobox in the accent color while no preset is chosen.
    const updatePlaceholder = () => {
      select.classList.toggle("placeholder", select.value === "");
    };
    select.addEventListener("change", () => {
      updatePlaceholder();
      updatePresetDescription();
      const preset = findPreset(select.value);
      if (preset) applyPreset(preset);
    });
    updatePlaceholder();
    row.append(select);
    container.append(row);
    presetSelect = select;

    // Description of the selected preset, from its `!metadata` entry. Hidden
    // while the placeholder is selected or the preset has no description.
    const presetDescription = document.createElement("p");
    presetDescription.className = "customizer-preset-description";
    const updatePresetDescription = () => {
      const preset = presets.find((p) => p.name === select.value);
      const text = preset?.metadata?.description;
      presetDescription.textContent = "";
      if (text) appendWithLineBreaks(presetDescription, text);
      presetDescription.hidden = !text;
    };
    updatePresetDescription();
    container.append(presetDescription);
  }

  // --- Tabs ---------------------------------------------------------------
  // Global parameters are shown on every tab, above the tab's own parameters.
  const globalParams = params.filter((p) => p.isGlobal);
  const tabParams = params.filter((p) => !p.isGlobal);
  const tabs = model.tabs.length > 0 ? model.tabs : ["parameters"];
  let activeTab = tabs[0];

  const tabBar = document.createElement("nav");
  tabBar.id = "customizer-tabs";
  const tabButtons = new Map<string, HTMLButtonElement>();
  if (tabs.length > 1 || tabs[0] !== "parameters") {
    for (const tab of tabs) {
      const button = document.createElement("button");
      button.type = "button";
      // The default tab's internal id is "parameters"; display it capitalized.
      button.textContent = tab === "parameters" ? "Parameters" : tab;
      button.addEventListener("click", () => {
        activeTab = tab;
        for (const [name, b] of tabButtons) b.classList.toggle("active", name === tab);
        showTab();
      });
      tabButtons.set(tab, button);
      tabBar.append(button);
    }
  }

  // A tab's label is highlighted while any of its fields is modified. Global
  // parameters are ignored: they are rendered on every tab, so counting them
  // would highlight all tabs at once as soon as a single global changes.
  const isTabModified = (tab: string) =>
    tabParams.some((p) => p.tab === tab && isParamModified(p));
  const updateTabHighlights = () => {
    for (const [tab, button] of tabButtons)
      button.classList.toggle("modified", isTabModified(tab));
  };

  const body = document.createElement("div");
  body.id = "customizer-params";

  // Collapsible section holding the customizer entries (tab bar + params).
  // With presets the entries start collapsed behind a toggle that has to be
  // clicked to open; without presets they are always shown and no toggle
  // is rendered.
  const entries = document.createElement("div");
  entries.className = "customizer-entries";
  entries.append(tabBar, body);
  let entriesToggle: HTMLButtonElement | null = null;
  if (presets.length > 0) {
    // Toggle and the Reset/Apply buttons share one row; the buttons are only
    // visible while the entries are open, since they act on those fields.
    const toggleRow = document.createElement("div");
    toggleRow.className = "customizer-entries-row";
    entriesToggle = document.createElement("button");
    entriesToggle.type = "button";
    entriesToggle.className = "customizer-entries-toggle";
    entriesToggle.setAttribute("aria-expanded", "false");
    entriesToggle.setAttribute("aria-controls", "customizer-entries");
    const toggleLabel = document.createElement("span");
    toggleLabel.textContent = "Customize Everything";
    entriesToggle.append(toggleLabel);
    // Tabler chevron pointing down while collapsed, up while expanded. The
    // SVG uses stroke="currentColor" so it follows the button's text color.
    const toggleIcon = document.createElement("span");
    toggleIcon.className = "customizer-entries-toggle-icon";
    toggleIcon.innerHTML = chevronDownIcon;
    entriesToggle.append(toggleIcon);
    entriesToggle.addEventListener("click", () => {
      const open = entries.hidden;
      entries.hidden = !open;
      toggleIcon.innerHTML = open ? chevronUpIcon : chevronDownIcon;
      entriesToggle!.setAttribute("aria-expanded", String(open));
      entriesToggle!.classList.toggle("open", open);
      // Reset/Apply target the (now-visible) entry fields.
      resetButton.hidden = !open;
      renderButton.hidden = !open;
    });
    entries.id = "customizer-entries";
    entries.hidden = true;
    resetButton.hidden = true;
    renderButton.hidden = true;
    toggleRow.append(entriesToggle, resetButton, renderButton);
    container.append(toggleRow);
  }
  container.append(entries);

  // --- Widget builders ----------------------------------------------------
  const syncNumber = (param: Param, input: HTMLInputElement, slider: HTMLInputElement | null) => () => {
    const v = values[param.name] as number;
    input.value = String(v);
    if (slider) {
      const w = param.widget as Extract<Param["widget"], { kind: "number"; widget: "slider" }>;
      slider.value = String(Math.min(w.max, Math.max(w.min, v)));
    }
  };

  function buildNumber(param: Param): WidgetElement {
    const w = param.widget as Extract<Param["widget"], { kind: "number" }>;
    const wrapper = document.createElement("div");
    wrapper.className = "param-slider";

    const input = document.createElement("input");
    input.id = `param-${param.name}`;
    input.type = "number";
    if (w.widget === "spinbox") {
      input.step = String(w.step);
      if (w.min !== undefined) input.min = String(w.min);
      if (w.max !== undefined) input.max = String(w.max);
    }
    wrapper.append(input);

    let slider: HTMLInputElement | null = null;
    if (w.widget === "slider") {
      slider = document.createElement("input");
      slider.type = "range";
      slider.min = String(w.min);
      slider.max = String(w.max);
      slider.step = String(w.step);
      wrapper.append(slider);
    }

    const clampSlider = (v: number) =>
      w.widget === "slider" ? Math.min(w.max, Math.max(w.min, v)) : v;

    input.addEventListener("change", () => {
      const parsed = parseFloat(input.value);
      if (Number.isNaN(parsed)) {
        sync();
        return;
      }
      const v = clampSlider(parsed);
      values[param.name] = v;
      sync();
      updateApplyButton();
    });
    slider?.addEventListener("input", () => {
      values[param.name] = parseFloat(slider!.value);
      input.value = slider!.value;
      updateApplyButton();
    });

    // Optional display unit from the embedded customizer block (cosmetic
    // only — it never affects the value).
    if (param.unit) {
      const unit = document.createElement("span");
      unit.className = "param-unit";
      unit.textContent = param.unit;
      unit.title = param.unit;
      wrapper.append(unit);
    }

    const sync = syncNumber(param, input, slider);
    sync();
    return { el: wrapper, sync };
  }

  function buildDropdown(param: Param, options: DropdownOption[]): WidgetElement {
    const select = document.createElement("select");
    select.id = `param-${param.name}`;
    for (const opt of options) {
      const option = document.createElement("option");
      option.value = String(opt.value);
      option.textContent =
        opt.label === String(opt.value) ? String(opt.value) : `${opt.label} (${opt.value})`;
      select.append(option);
    }
    select.addEventListener("change", () => {
      const opt = options.find((o) => String(o.value) === select.value);
      if (opt) {
        values[param.name] = opt.value;
        updateApplyButton();
      }
    });
    return {
      el: select,
      sync: () => {
        select.value = String(values[param.name]);
      },
    };
  }

  function buildString(param: Param): WidgetElement {
    const w = param.widget as Extract<Param["widget"], { kind: "string" }>;
    if (w.widget === "dropdown") return buildDropdown(param, w.options);
    const input = document.createElement("input");
    input.id = `param-${param.name}`;
    input.type = "text";
    if (w.maxLength) input.maxLength = w.maxLength;
    input.addEventListener("change", () => {
      values[param.name] = input.value;
      updateApplyButton();
    });
    return {
      el: input,
      sync: () => {
        input.value = values[param.name] as string;
      },
    };
  }

  function buildBool(param: Param): WidgetElement {
    const input = document.createElement("input");
    input.id = `param-${param.name}`;
    input.type = "checkbox";
    input.addEventListener("change", () => {
      values[param.name] = input.checked;
      updateApplyButton();
    });
    return {
      el: input,
      sync: () => {
        input.checked = values[param.name] === true;
      },
    };
  }

  function buildVector(param: Param): WidgetElement {
    const w = param.widget as Extract<Param["widget"], { kind: "vector" }>;
    const wrapper = document.createElement("div");
    wrapper.className = "param-vector";
    const inputs: HTMLInputElement[] = [];
    for (let i = 0; i < (values[param.name] as number[]).length; i++) {
      const input = document.createElement("input");
      input.type = "number";
      // Used by the row label's `for` attribute so clicking the label
      // focuses the first component of the vector.
      input.id = `param-${param.name}-${i}`;
      input.value = String((values[param.name] as number[])[i]);
      input.step = String(w.steps[i] ?? 1);
      if (w.min !== undefined) input.min = String(w.min);
      if (w.max !== undefined) input.max = String(w.max);
      input.addEventListener("change", () => {
        const parsed = parseFloat(input.value);
        const next = [...(values[param.name] as number[])];
        if (Number.isNaN(parsed)) {
          input.value = String(next[i]);
          return;
        }
        next[i] = parsed;
        values[param.name] = next;
        updateApplyButton();
      });
      inputs.push(input);
      wrapper.append(input);
    }
    return {
      el: wrapper,
      sync: () => {
        (values[param.name] as number[]).forEach((n, i) => {
          if (inputs[i]) inputs[i].value = String(n);
        });
      },
    };
  }

  function widgetFor(param: Param): WidgetElement {
    let we = widgetEls.get(param);
    if (!we) {
      switch (param.type) {
        case "number": {
          we = buildNumber(param);
          break;
        }
        case "string":
          we = buildString(param);
          break;
        case "bool":
          we = buildBool(param);
          break;
        case "vector":
          we = buildVector(param);
          break;
      }
      widgetEls.set(param, we!);
    }
    return we!;
  }

  // --- Rows ---------------------------------------------------------------
  function makeRow(param: Param): HTMLElement {
    const { el } = widgetFor(param);
    const row = document.createElement("div");
    row.className = "param-row";

    const label = document.createElement("label");
    label.className = "param-label";
    // Format names like OpenSCAD does: collapse underscore runs into spaces
    // (see ParameterVirtualWidget.cc setDescription).
    label.textContent = param.name.replace(/_+/g, " ");

    // A single field changed away from the baseline (the selected preset, or
    // the default/initial values) marks the row: the label turns orange and a
    // revert button appears next to it, restoring just this field.
    const revertButton = document.createElement("button");
    revertButton.type = "button";
    revertButton.className = "param-revert";
    revertButton.innerHTML = arrowBackUpIcon;
    revertButton.title = `Revert “${param.name}” to the preset or default value`;
    revertButton.addEventListener("click", () => {
      // Restore the baseline value (the same one Reset restores to). This
      // only changes the form: rendering stays on the explicit Apply button,
      // which will be re-enabled because the values differ from the last
      // applied ones.
      values[param.name] = defaults[param.name];
      widgetEls.get(param)?.sync();
      updateApplyButton();
    });
    const updateRow = () => {
      const modified = isParamModified(param);
      row.classList.toggle("modified", modified);
      revertButton.hidden = !modified;
      revertButton.tabIndex = modified ? 0 : -1;
    };
    revertButton.hidden = true;

    const isCheckbox = el instanceof HTMLInputElement && el.type === "checkbox";
    // Label and revert button share a flex row; the label keeps its own flex
    // layout for the checkbox widget.
    const labelRow = document.createElement("div");
    labelRow.className = "param-label-row";
    labelRow.append(label, revertButton);
    if (isCheckbox) {
      label.prepend(el);
      row.append(labelRow);
    } else {
      // Point the label at the actual input so clicking it focuses/activates
      // the field. Widgets that return a wrapper div (sliders, vectors) need
      // a lookup; their inputs carry ids set by the widget builders.
      const field = el.matches("input, select")
        ? el
        : el.querySelector<HTMLInputElement | HTMLSelectElement>("input, select");
      if (field?.id) label.htmlFor = field.id;
      row.append(labelRow);
      el.classList.add("param-input");
      row.append(el);
    }

    if (param.description) {
      const desc = document.createElement("div");
      desc.className = "param-description";
      desc.textContent = param.description;
      row.append(desc);
    }
    rowUpdaters.set(param, updateRow);
    updateRow();
    return row;
  }

  function showTab() {
    body.textContent = "";
    rowUpdaters.clear();
    // Parameters of the active tab (globals first) render as plain rows in
    // declaration order.
    const visible = [...globalParams, ...tabParams.filter((p) => p.tab === activeTab)];
    for (const p of visible) body.append(makeRow(p));
  }

  resetButton.addEventListener("click", () => {
    // Restore the selected preset, or the model's initial values when no
    // preset is selected (placeholder) or the model has no presets. Reset
    // applies immediately: the restored values become the new baseline and
    // the model re-renders, exactly like the Apply button.
    const selected = presetSelect ? findPreset(presetSelect.value) : undefined;
    applyPreset(
      selected ?? {
        name: "Initial",
        values: Object.fromEntries(params.map((p) => [p.name, p.defaultValue])),
        metadata: null,
      },
    );
  });

  tabButtons.get(activeTab)?.classList.add("active");
  showTab();

  return {
    getValues: () => ({ ...values }),
    setBusy(newBusy: boolean) {
      busy = newBusy;
      renderButton.disabled = busy || !dirty;
      resetButton.disabled = busy;
      if (presetSelect) presetSelect.disabled = busy;
      if (entriesToggle) entriesToggle.disabled = busy;
    },
    destroy() {
      container.textContent = "";
      container.hidden = true;
    },
  };
}
