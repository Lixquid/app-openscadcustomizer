/**
 * Customizer panel UI: builds the parameter form from a parsed
 * CustomizerModel, groups parameters into tabs, and exposes the edited
 * values. Nothing here triggers a render — the explicit Render button does.
 */

import type { CustomizerModel, DropdownOption, Param, ParamValue } from "./customizer";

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

export function mountCustomizer(
  model: CustomizerModel,
  container: HTMLElement,
  onRender: () => void,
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

  const widgetEls = new Map<Param, WidgetElement>();

  // --- Header -------------------------------------------------------------
  const header = document.createElement("div");
  header.className = "customizer-header";

  const title = document.createElement("h2");
  title.textContent = "Customize";
  header.append(title);

  const hint = document.createElement("span");
  hint.className = "customizer-hint";
  hint.textContent = "Changes are applied to the model only when you click Render.";
  header.append(hint);

  const resetButton = document.createElement("button");
  resetButton.type = "button";
  resetButton.textContent = "Reset";
  header.append(resetButton);

  const renderButton = document.createElement("button");
  renderButton.type = "button";
  renderButton.classList.add("primary");
  renderButton.textContent = "Render";
  renderButton.addEventListener("click", onRender);
  header.append(renderButton);

  container.append(header);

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
      button.textContent = tab;
      button.addEventListener("click", () => {
        activeTab = tab;
        for (const [name, b] of tabButtons) b.classList.toggle("active", name === tab);
        showTab();
      });
      tabButtons.set(tab, button);
      tabBar.append(button);
    }
    container.append(tabBar);
  }

  const body = document.createElement("div");
  body.id = "customizer-params";
  container.append(body);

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
    });
    slider?.addEventListener("input", () => {
      values[param.name] = parseFloat(slider!.value);
      input.value = slider!.value;
    });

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
      if (opt) values[param.name] = opt.value;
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
        case "number":
          we = buildNumber(param);
          break;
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
    label.textContent = param.name;

    const isCheckbox = el instanceof HTMLInputElement && el.type === "checkbox";
    if (isCheckbox) {
      label.prepend(el);
      row.append(label);
    } else {
      const target = el as HTMLInputElement | HTMLSelectElement;
      label.htmlFor = target.id ?? el.querySelector("input")?.id ?? "";
      row.append(label);
      el.classList.add("param-input");
      row.append(el);
    }

    if (param.description) {
      const desc = document.createElement("div");
      desc.className = "param-description";
      desc.textContent = param.description;
      row.append(desc);
    }
    return row;
  }

  function showTab() {
    body.textContent = "";
    for (const p of globalParams) body.append(makeRow(p));
    for (const p of tabParams) {
      if (p.tab === activeTab) body.append(makeRow(p));
    }
  }

  resetButton.addEventListener("click", () => {
    for (const p of params) values[p.name] = p.defaultValue;
    for (const we of widgetEls.values()) we.sync();
  });

  tabButtons.get(activeTab)?.classList.add("active");
  showTab();

  return {
    getValues: () => ({ ...values }),
    setBusy(busy: boolean) {
      renderButton.disabled = busy;
      resetButton.disabled = busy;
    },
    destroy() {
      container.textContent = "";
      container.hidden = true;
    },
  };
}
