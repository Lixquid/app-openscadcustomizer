import "./style.css";
import { viewerFooterIcons, alertTriangleIcon, banIcon, fontIcon, chevronDownIcon } from "./icons";
import { FONT_FILES, purgeFontCache, type LoadedFont } from "./fonts";
import { scanImports, resolveImportPath, virtualPathForUrl } from "./deps";
import { applyValues, parseCustomizer, type CustomizerModel } from "./customizer";
import { applyEmbeddedCustomizer } from "./embedded-customizer";
import { mountCustomizer, mountMetadata, type CustomizerPanel } from "./customizer-ui";
import {
  clearModel as clearModel3d,
  showStl,
  setView,
  setProjectionMode,
  getProjectionMode,
  toggleDimensionsPanel,
  toggleGridLabels,
  previewAvailable,
  setViewerFrozen,
  type ProjectionMode,
  type ViewName,
} from "./viewer";

// --- Title bar / Load Model dialog -----------------------------------------

const loadDialog = document.querySelector<HTMLDialogElement>("#load-dialog")!;
const openLoadButton = document.querySelector<HTMLButtonElement>("#open-load")!;
const downloadStlButton = document.querySelector<HTMLButtonElement>("#download-stl")!;
const loadForm = document.querySelector<HTMLFormElement>("#load-form")!;
const cancelLoadButton = document.querySelector<HTMLButtonElement>("#cancel-load")!;
const urlInput = document.querySelector<HTMLInputElement>("#url-input")!;
const confirmLoadButton = document.querySelector<HTMLButtonElement>("#confirm-load")!;
const loadProgress = document.querySelector<HTMLParagraphElement>("#load-progress")!;
const loadMenuToggle = document.querySelector<HTMLButtonElement>("#load-menu-toggle")!;
const loadMenu = document.querySelector<HTMLDivElement>("#load-menu")!;
const loadFromUrlItem = document.querySelector<HTMLButtonElement>("#load-from-url")!;
const loadFromTextItem = document.querySelector<HTMLButtonElement>("#load-from-text")!;
const loadTextDialog = document.querySelector<HTMLDialogElement>("#load-text-dialog")!;
const loadTextForm = document.querySelector<HTMLFormElement>("#load-text-form")!;
const cancelLoadTextButton = document.querySelector<HTMLButtonElement>("#cancel-load-text")!;
const confirmLoadTextButton = document.querySelector<HTMLButtonElement>("#confirm-load-text")!;
const textInput = document.querySelector<HTMLTextAreaElement>("#text-input")!;

// --- Page layout -------------------------------------------------------------

const statusEl = document.querySelector<HTMLDivElement>("#status")!;
const leftPanel = document.querySelector<HTMLElement>("#left-panel")!;
const metadataSection = document.querySelector<HTMLElement>("#metadata-section")!;
const customizeSection = document.querySelector<HTMLElement>("#customize-section")!;
const viewerEmpty = document.querySelector<HTMLElement>("#viewer-empty")!;
const viewerFooter = document.querySelector<HTMLElement>("#viewer-footer")!;
const bottomPanel = document.querySelector<HTMLElement>("#bottom-panel")!;
const filesToggle = document.querySelector<HTMLButtonElement>("#files-toggle")!;
const outputToggle = document.querySelector<HTMLButtonElement>("#output-toggle")!;
const outputWarningsBadge = document.querySelector<HTMLElement>("#output-warnings")!;
const outputWarningsCount = document.querySelector<HTMLElement>("#output-warning-count")!;
const outputErrorsBadge = document.querySelector<HTMLElement>("#output-errors")!;
const outputErrorsCount = document.querySelector<HTMLElement>("#output-error-count")!;
const filesSection = document.querySelector<HTMLElement>("#files-section")!;
const purgeCacheButton = document.querySelector<HTMLButtonElement>("#purge-cache")!;
const filesList = document.querySelector<HTMLUListElement>("#files-list")!;
const logSection = document.querySelector<HTMLElement>("#log-section")!;
const logOutput = document.querySelector<HTMLPreElement>("#log-output")!;
const workspace = document.querySelector<HTMLElement>("#workspace")!;
const infoToggle = document.querySelector<HTMLButtonElement>("#info-toggle")!;
const divider = document.querySelector<HTMLElement>("#divider")!;
const fileDialog = document.querySelector<HTMLDialogElement>("#file-dialog")!;
const fileDialogName = document.querySelector<HTMLElement>("#file-dialog-name")!;
const fileDialogContent = document.querySelector<HTMLPreElement>("#file-dialog-content")!;
const fileDialogClose = document.querySelector<HTMLButtonElement>("#file-dialog-close")!;
const appTitleButton = document.querySelector<HTMLButtonElement>("#app-title")!;
const aboutDialog = document.querySelector<HTMLDialogElement>("#about-dialog")!;
const aboutDialogClose = document.querySelector<HTMLButtonElement>("#about-dialog-close")!;
const confirmDialog = document.querySelector<HTMLDialogElement>("#confirm-dialog")!;
const confirmDialogTitle = document.querySelector<HTMLElement>("#confirm-dialog-title")!;
const confirmDialogMessage = document.querySelector<HTMLElement>("#confirm-dialog-message")!;
const confirmDialogCancel = document.querySelector<HTMLButtonElement>("#confirm-dialog-cancel")!;
const confirmDialogOk = document.querySelector<HTMLButtonElement>("#confirm-dialog-ok")!;

/** Fetched dependency tree of the current model (URL -> source text). */
let loadedFiles: Map<string, string> | null = null;
/**
 * Font TTFs downloaded for the current model (filename -> font). Reported by
 * the render worker and exposed in the Files panel next to the source files.
 */
let loadedFonts = new Map<string, LoadedFont>();
let mainUrl: string | null = null;
let mainPath: string | null = null;
let customizerModel: CustomizerModel | null = null;
let panel: CustomizerPanel | null = null;
/** STL of the most recently rendered model, or null when nothing is displayed. */
let currentStl: ArrayBuffer | null = null;

/**
 * Bytes of the bundled fonts, fetched once per page load and handed to every
 * render worker, so the worker never downloads them itself.
 */
const bundledFonts = new Map<string, Promise<Uint8Array | null>>();
function fetchBundledFont(name: string): Promise<Uint8Array | null> {
  let promise = bundledFonts.get(name);
  if (!promise) {
    promise = fetch(`/fonts/${name}`)
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.arrayBuffer();
      })
      .then((buffer) => new Uint8Array(buffer))
      // Return null on failure: the worker's own fallback fetch then loads
      // the font (and reports the failure) itself.
      .catch(() => null);
    bundledFonts.set(name, promise);
  }
  return promise;
}

let busy = false;
/** In-flight model download; non-null only while the dialog is loading. */
let loadAbort: AbortController | null = null;

if (!previewAvailable) {
  // The customizer and STL download keep working; only the preview is lost.
  viewerEmpty.textContent = "Cannot preview model, download STL to view";
}

/** Fetch a text resource, failing with a helpful message on CORS or 404. */
async function fetchText(url: string, signal?: AbortSignal): Promise<string> {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} while fetching ${url}`);
  }
  return response.text();
}

/**
 * Download the entry .scad file, then recursively download every file it
 * `use`s / `include`s (transitively), resolving paths relative to the
 * importing file's URL just like OpenSCAD does.
 *
 * `onProgress` receives (files downloaded, files still to download).
 */
async function collectFiles(
  entryUrl: string,
  signal: AbortSignal,
  onProgress: (fetched: number, remaining: number) => void,
) {
  const files = new Map<string, string>();
  const queue = [entryUrl];
  let fetched = 0;

  while (queue.length > 0) {
    const url = queue.shift()!;
    if (files.has(url)) continue;
    // The file being fetched right now counts as "still to download".
    onProgress(fetched, queue.length + 1);
    files.set(url, await fetchText(url, signal));
    fetched++;

    const baseDir = new URL(".", url).toString();
    for (const ref of scanImports(files.get(url)!)) {
      const depUrl = resolveImportPath(ref, baseDir);
      if (!files.has(depUrl)) {
        queue.push(depUrl);
      }
    }
  }
  onProgress(fetched, 0);
  return files;
}

function setStatus(text: string, isError = false) {
  statusEl.hidden = false;
  statusEl.textContent = text;
  statusEl.classList.toggle("error", isError);
}

function appendLog(text: string, isError = false, isWarning = false) {
  const line = document.createElement("span");
  if (isWarning) {
    // Inline Tabler warning triangle; the message itself stays a text node
    // so model output is never interpreted as HTML.
    const icon = document.createElement("span");
    icon.className = "warning-icon";
    icon.innerHTML = alertTriangleIcon;
    line.append(icon, ` ${text}\n`);
  } else {
    line.textContent = text + "\n";
  }
  if (isError) line.style.color = "var(--error)";
  if (isWarning) line.classList.add("warning");
  logOutput.appendChild(line);
  if (isError) {
    loggedErrors++;
    updateOutputErrorsBadge();
  }
  if (isWarning) {
    loggedWarnings++;
    updateOutputWarningsBadge();
  }
  logOutput.scrollTop = logOutput.scrollHeight;
}

/** Warnings from the current model's embedded customizer block. */
let customizerWarnings: string[] = [];

/** Warnings logged for the current model. */
let loggedWarnings = 0;

/** Show the warning count on the Output pane toggle button. */
function updateOutputWarningsBadge() {
  outputWarningsBadge.hidden = loggedWarnings === 0;
  outputWarningsCount.textContent = String(loggedWarnings);
}

/** Errors logged for the current model. */
let loggedErrors = 0;

/** Show the error count on the Output pane toggle button. */
function updateOutputErrorsBadge() {
  outputErrorsBadge.hidden = loggedErrors === 0;
  outputErrorsCount.textContent = String(loggedErrors);
}

/** (Re-)append the embedded customizer warnings to the output log. */
function logCustomizerWarnings() {
  for (const warning of customizerWarnings) {
    // The warnings already start with "embedded customizer: ...".
    appendLog(warning, false, true);
  }
}

function clearModel() {
  currentStl = null;
  viewerEmpty.hidden = false;
  viewerFooter.hidden = true;
  clearModel3d();
  updateDownloadStlButton();
}

function setBusy(value: boolean) {
  busy = value;
  confirmLoadButton.disabled = value;
  confirmLoadTextButton.disabled = value;
  textInput.disabled = value;
  panel?.setBusy(value);
  updateDownloadStlButton();
}

/** The STL can only be downloaded while a rendered model is on screen. */
function updateDownloadStlButton() {
  const hasModel = currentStl !== null;
  downloadStlButton.disabled = !hasModel || busy;
  // The header's primary action follows the loaded model: Load before one is
  // loaded, Download STL once it is on screen.
  downloadStlButton.classList.toggle("primary", hasModel);
  // The split dropdown halves always share the same emphasis.
  openLoadButton.classList.toggle("primary", !hasModel);
  loadMenuToggle.classList.toggle("primary", !hasModel);
}

function downloadStl() {
  if (!currentStl || !mainPath) return;
  // Name the file after the entry .scad file, e.g. cable_clip.stl.
  const filename = mainPath.split("/").pop()!.replace(/\.scad$/i, ".stl");
  const blob = new Blob([currentStl], { type: "model/stl" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

downloadStlButton.addEventListener("click", downloadStl);

// --- Load Model dialog -------------------------------------------------------

/** Open the URL dialog, clearing any stale progress/error from a past load. */
function openLoadDialog() {
  loadProgress.hidden = true;
  loadProgress.classList.remove("error");
  loadDialog.showModal();
}

openLoadButton.addEventListener("click", openLoadDialog);

cancelLoadButton.addEventListener("click", () => {
  loadDialog.close();
});

// Closing the dialog (Cancel button or Esc) while a download is running
// aborts it — no model changes are applied.
loadDialog.addEventListener("close", () => {
  loadAbort?.abort();
  loadAbort = null;
});

loadForm.addEventListener("submit", (e) => {
  e.preventDefault();
  void startLoad(urlInput.value.trim());
});

// --- Load split dropdown -------------------------------------------------

// The chevron half of the Load button gets an inline Tabler chevron.
loadMenuToggle.innerHTML = chevronDownIcon;

function setLoadMenu(open: boolean) {
  loadMenu.hidden = !open;
  loadMenuToggle.setAttribute("aria-expanded", String(open));
}

loadMenuToggle.addEventListener("click", (e) => {
  // Stop the outside-click handler below from immediately closing the menu.
  e.stopPropagation();
  setLoadMenu(loadMenu.hidden);
});

// "Load from URL" duplicates the main Load button; "Load from text" opens
// the pasted-source dialog.
loadFromUrlItem.addEventListener("click", () => {
  setLoadMenu(false);
  openLoadDialog();
});

loadFromTextItem.addEventListener("click", () => {
  setLoadMenu(false);
  loadTextDialog.showModal();
});

// Clicking anywhere outside the menu (including the main Load button)
// dismisses it.
document.addEventListener("click", () => {
  if (!loadMenu.hidden) setLoadMenu(false);
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !loadMenu.hidden) setLoadMenu(false);
});

// --- Load from Text dialog ----------------------------------------------

// Synthetic entry URL for pasted models; virtualPathForUrl turns it into
// /project/model.scad for the render worker's virtual filesystem.
const INLINE_ENTRY_URL = "inline:///model.scad";

cancelLoadTextButton.addEventListener("click", () => {
  loadTextDialog.close();
});

loadTextForm.addEventListener("submit", (e) => {
  e.preventDefault();
  if (busy) return;
  const source = textInput.value;
  if (source.trim() === "") return;
  loadTextDialog.close();
  void applyModel(INLINE_ENTRY_URL, new Map([[INLINE_ENTRY_URL, source]]));
});

/** Download the dependency tree and, on success, apply and render it. */
async function startLoad(entryUrl: string) {
  if (busy || loadAbort) return;
  const controller = new AbortController();
  loadAbort = controller;
  confirmLoadButton.disabled = true;
  urlInput.disabled = true;
  loadProgress.hidden = false;
  loadProgress.classList.remove("error");

  try {
    const files = await collectFiles(entryUrl, controller.signal, (fetched, remaining) => {
      loadProgress.textContent = `${fetched} file(s) downloaded, ${remaining} to download.`;
    });
    loadAbort = null;
    loadProgress.hidden = true;
    loadDialog.close();
    await applyModel(entryUrl, files);
  } catch (e) {
    // Aborted downloads just close the dialog — keep the current model.
    if (controller.signal.aborted) return;
    loadProgress.textContent =
      `${e instanceof Error ? e.message : String(e)}` +
      " — the server must allow cross-origin requests (CORS).";
    loadProgress.classList.add("error");
  } finally {
    loadAbort = null;
    confirmLoadButton.disabled = false;
    urlInput.disabled = false;
  }
}

/** Apply a freshly downloaded dependency tree: customizer + render. */
async function applyModel(entryUrl: string, files: Map<string, string>) {
  loadedFiles = files;
  mainUrl = entryUrl;
  mainPath = virtualPathForUrl(entryUrl);

  // Reset the output panes for the new model.
  logOutput.textContent = "";
  loggedErrors = 0;
  updateOutputErrorsBadge();
  loggedWarnings = 0;
  updateOutputWarningsBadge();
  filesList.textContent = "";
  for (const [url, content] of files) {
    const li = document.createElement("li");
    li.dataset.url = url;
    li.append(
      virtualPathForUrl(url),
      Object.assign(document.createElement("span"), {
        className: "bytes",
        textContent: `${content.length} bytes`,
      }),
    );
    filesList.append(li);
  }
  // Any previously listed fonts belonged to the previous model.
  loadedFonts = new Map();

  // Only the directly downloaded (entry) file exposes parameters.
  customizerModel = parseCustomizer(files.get(entryUrl)!);
  // The embedded customizer block refines the base parse (units, ranges,
  // defaults) and provides presets + metadata; failures are warnings only.
  // Surface the warnings in the output log too, so they remain visible even
  // when the customizer panel itself stays hidden.
  const embedded = applyEmbeddedCustomizer(files.get(entryUrl)!, customizerModel);
  customizerWarnings = embedded.warnings;
  logCustomizerWarnings();
  panel?.destroy();
  panel = mountCustomizer(customizerModel, customizeSection, renderCustomized, embedded);
  // The metadata section lives above the customizer in the left panel; it is
  // shown even when the model has no customizer parameters.
  const metadataMounted = mountMetadata(embedded, metadataSection);
  // The Info toggle only makes sense while the side panel has something to
  // show: hide it when there is neither metadata nor customizer fields.
  infoToggle.hidden = !metadataMounted && panel === null;

  await runRender(files, mainPath);
}

// --- Info panel toggle ---------------------------------------------------------

// Whether the side panel (model metadata + customizer) is shown. Defaults to
// open; the state persists across model loads so it respects the user's
// choice.
let infoPanelOpen = true;

/** Reflect the side panel state onto the workspace and the toggle button. */
function updateInfoPanel() {
  workspace.classList.toggle("info-hidden", !infoPanelOpen);
  infoToggle.classList.toggle("active", infoPanelOpen);
  infoToggle.setAttribute("aria-pressed", String(infoPanelOpen));
}

infoToggle.addEventListener("click", () => {
  infoPanelOpen = !infoPanelOpen;
  updateInfoPanel();
});
updateInfoPanel();

// --- Workspace divider (customizer | viewer split) ---------------------------

/** Fraction of the workspace width taken by the customizer panel. */
let splitFraction = 0.5;

/** Fraction bounds so neither panel can be dragged fully out of view. */
const MIN_SPLIT = 0.15;
const MAX_SPLIT = 0.85;

function applySplit() {
  // Set custom properties rather than grid-template-columns directly: the
  // narrow-screen media query must stay able to override the columns when
  // the workspace stacks vertically.
  workspace.style.setProperty("--split-left", `${splitFraction}fr`);
  workspace.style.setProperty("--split-right", `${1 - splitFraction}fr`);
}

/** Whether the pointer has actually moved since the drag started. */
let dragMoved = false;

divider.addEventListener("pointerdown", (event) => {
  // The preview canvas sits right next to the divider; capturing the pointer
  // here keeps the drag smooth even when the cursor races over the canvas.
  divider.setPointerCapture(event.pointerId);
  divider.classList.add("dragging");
  document.body.classList.add("divider-dragging");
  dragMoved = false;
  event.preventDefault();
});

divider.addEventListener("pointermove", (event) => {
  if (!divider.hasPointerCapture(event.pointerId)) return;
  if (!dragMoved) {
    // The divider has actually started moving: freeze the preview so its
    // WebGL drawing buffer is not resized (and cleared) every frame while
    // dragging — that clear is what makes the model flicker. The canvas just
    // stretches its last rendered frame until the drag ends.
    dragMoved = true;
    setViewerFrozen(true);
  }
  const rect = workspace.getBoundingClientRect();
  if (rect.width <= 0) return;
  splitFraction = Math.min(MAX_SPLIT, Math.max(MIN_SPLIT, (event.clientX - rect.left) / rect.width));
  applySplit();
});

function endDrag(event: PointerEvent) {
  if (!divider.hasPointerCapture(event.pointerId)) return;
  divider.releasePointerCapture(event.pointerId);
}

divider.addEventListener("pointerup", endDrag);
divider.addEventListener("pointercancel", endDrag);
divider.addEventListener("lostpointercapture", () => {
  divider.classList.remove("dragging");
  document.body.classList.remove("divider-dragging");
  if (dragMoved) {
    // Unfreeze (and re-render once at the final size) when the drag is over.
    dragMoved = false;
    setViewerFrozen(false);
  }
});

// --- Bottom panel toolbar ----------------------------------------------------

// Tabler SVGs for the warning/error count badges on the Output pane toggle
// (src/icons.ts); they inherit the badge colour via stroke="currentColor".
outputWarningsBadge.insertAdjacentHTML("afterbegin", alertTriangleIcon);
outputErrorsBadge.insertAdjacentHTML("afterbegin", banIcon);

type BottomPanelKind = "files" | "output";
let openBottomPanel: BottomPanelKind | null = null;

function updateBottomPanel() {
  filesSection.hidden = openBottomPanel !== "files";
  logSection.hidden = openBottomPanel !== "output";
  bottomPanel.hidden = openBottomPanel === null;
  filesToggle.classList.toggle("active", openBottomPanel === "files");
  outputToggle.classList.toggle("active", openBottomPanel === "output");
}

function toggleBottomPanel(kind: BottomPanelKind) {
  openBottomPanel = openBottomPanel === kind ? null : kind;
  updateBottomPanel();
}

filesToggle.addEventListener("click", () => toggleBottomPanel("files"));
outputToggle.addEventListener("click", () => toggleBottomPanel("output"));

// --- File contents dialog ----------------------------------------------------

/** Show the fetched source of a file from the Files panel in a dialog. */
function openFileDialog(url: string) {
  const content = loadedFiles?.get(url);
  if (content === undefined) return;
  fileDialogName.textContent = virtualPathForUrl(url);
  fileDialogContent.textContent = content;
  fileDialog.scrollTop = 0;
  fileDialogContent.scrollTop = 0;
  fileDialog.showModal();
}

/**
 * Rebuild the font entries at the end of the Files panel. Fonts are fetched
 * by the render worker (they are looked up while resolving `text()` calls),
 * so the list fills in while a render is running.
 */
function updateFontEntries() {
  filesList.querySelectorAll("li[data-font]").forEach((li) => li.remove());
  for (const font of loadedFonts.values()) {
    const li = document.createElement("li");
    li.dataset.font = font.filename;
    li.title = `Downloaded for font="${font.spec}" — click to save the TTF`;
    li.append(
      Object.assign(document.createElement("span"), {
        className: "font-icon",
        innerHTML: fontIcon,
      }),
      font.url,
      Object.assign(document.createElement("span"), {
        className: "bytes",
        textContent: `${font.data.byteLength} bytes`,
      }),
    );
    filesList.append(li);
  }
}

/** Save a fetched font TTF to the user's local file system. */
function downloadFont(filename: string) {
  const font = loadedFonts.get(filename);
  if (!font) return;
  // data wraps its own ArrayBuffer (transferred from the worker).
  const blob = new Blob([font.data.buffer as ArrayBuffer], { type: "font/ttf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

filesList.addEventListener("click", (event) => {
  if (!(event.target instanceof Element)) return;
  // Font entries download their TTF; regular entries open the source dialog.
  const fontLi = event.target.closest("li[data-font]");
  if (fontLi instanceof HTMLLIElement) {
    downloadFont(fontLi.dataset.font!);
    return;
  }
  const li = event.target.closest("li[data-url]");
  if (li instanceof HTMLLIElement && li.dataset.url) {
    openFileDialog(li.dataset.url);
  }
});

fileDialogClose.addEventListener("click", () => fileDialog.close());

// --- About dialog ------------------------------------------------------------

appTitleButton.addEventListener("click", () => {
  aboutDialog.showModal();
});

aboutDialogClose.addEventListener("click", () => {
  aboutDialog.close();
});

/**
 * Ask the user for confirmation via the confirm dialog. Resolves to true
 * when the confirm button is pressed, false on cancel or dismissal (Esc).
 */
function askConfirm(title: string, message: string, okLabel = "Confirm"): Promise<boolean> {
  confirmDialogTitle.textContent = title;
  confirmDialogMessage.textContent = message;
  confirmDialogOk.textContent = okLabel;
  return new Promise((resolve) => {
    confirmDialog.addEventListener("close", () => resolve(false), { once: true });
    confirmDialog.addEventListener(
      "confirmed",
      () => resolve(true),
      { once: true },
    );
    confirmDialog.showModal();
  });
}

/** Close the confirm dialog, signalling that the action was confirmed. */
function acceptConfirm() {
  confirmDialog.dispatchEvent(new Event("confirmed"));
  confirmDialog.close();
}

confirmDialogOk.addEventListener("click", acceptConfirm);
confirmDialogCancel.addEventListener("click", () => confirmDialog.close());

/**
 * Purge the font / asset cache (Fontsource lookups, TTFs and failures) and
 * forget every font this page has fetched, so the next render downloads
 * everything again.
 */
purgeCacheButton.addEventListener("click", async () => {
  const confirmed = await askConfirm(
    "Purge cache",
    "Delete all cached font lookups and downloaded fonts? The next render will fetch them again.",
    "Purge",
  );
  if (!confirmed) return;
  void purgeFontCache();
  bundledFonts.clear();
  loadedFonts = new Map();
  updateFontEntries();
});

fileDialog.addEventListener("click", (event) => {
  // Clicking the backdrop (outside the dialog box) closes the dialog.
  if (event.target === fileDialog) fileDialog.close();
});

// --- Viewer footer toolbar ---------------------------------------------------

// Icon-only buttons: swap in the inline Tabler SVGs (src/icons.ts). The
// aria-labels are already set in index.html; the tooltips provide the
// hover hint for the now-unlabelled glyphs.
for (const button of document.querySelectorAll<HTMLButtonElement>("#viewer-footer button")) {
  const key = button.dataset.view ?? button.dataset.projection ?? button.dataset.panel ?? "";
  const icon = viewerFooterIcons[key];
  if (icon) button.innerHTML = icon;
}

for (const button of document.querySelectorAll<HTMLButtonElement>("#viewer-footer button[data-view]")) {
  button.addEventListener("click", () => setView(button.dataset.view as ViewName));
}

// Global projection toggle: switches every view between perspective and
// isometric (orthographic). The active button is highlighted; the inactive
// one uses the hover styling.
const projectionButtons =
  document.querySelectorAll<HTMLButtonElement>("#viewer-footer button[data-projection]");
for (const button of projectionButtons) {
  button.addEventListener("click", () => {
    const mode = button.dataset.projection as ProjectionMode;
    if (mode === getProjectionMode()) return;
    setProjectionMode(mode);
    for (const other of projectionButtons) {
      other.classList.toggle("active", other === button);
    }
  });
}

// Dimensions panel toggle: shows or hides the rendered-object size readout.
// The button mirrors the panel state via the shared `active` styling.
const dimensionsToggle =
  document.querySelector<HTMLButtonElement>("#viewer-footer button[data-panel='dimensions']");
dimensionsToggle?.addEventListener("click", () => {
  dimensionsToggle.classList.toggle("active", toggleDimensionsPanel());
});

// Major grid labels toggle: shows or hides the mm text labels along the grid
// edges. The button mirrors the label state via the shared `active` styling.
const gridLabelsToggle =
  document.querySelector<HTMLButtonElement>("#viewer-footer button[data-panel='grid-labels']");
gridLabelsToggle?.addEventListener("click", () => {
  gridLabelsToggle.classList.toggle("active", toggleGridLabels());
});

// --- Render worker -----------------------------------------------------------

// Note: a fresh worker (and thus a fresh Emscripten module) is created for
// every render — an Emscripten module cannot be run twice (the reference
// OpenSCAD playground does the same). The browser caches the glue and wasm
// binary, so each re-render only pays instantiation cost.

function spawnWorker(): Worker {
  return new Worker(new URL("./openscad-worker.ts", import.meta.url), {
    type: "module",
  });
}

/** Run a render in the worker, resolving when the STL is displayed. */
async function renderModel(files: Record<string, string>, path: string): Promise<void> {
  // Hand the worker every font byte already available on the main thread:
  // the bundled fonts (fetched once per page load) and the TTFs of earlier
  // renders of this model. Copies are transferred so the entries kept here
  // for the Files panel stay usable.
  const providedFonts: { filename: string; spec?: string; data: Uint8Array }[] = [];
  const transfers: ArrayBuffer[] = [];
  for (const name of FONT_FILES) {
    const data = await fetchBundledFont(name);
    if (data) {
      const copy = data.slice();
      providedFonts.push({ filename: name, data: copy });
      transfers.push(copy.buffer as ArrayBuffer);
    }
  }
  for (const font of loadedFonts.values()) {
    const copy = font.data.slice();
    providedFonts.push({ filename: font.filename, spec: font.spec, data: copy });
    transfers.push(copy.buffer as ArrayBuffer);
  }

  await new Promise<void>((resolve, reject) => {
    clearModel();
    logOutput.textContent = "";
    loggedErrors = 0;
    updateOutputErrorsBadge();
    loggedWarnings = 0;
    updateOutputWarningsBadge();
    // Customizer warnings are kept across renders; put them back on top.
    logCustomizerWarnings();
    setStatus("Rendering...");
    viewerEmpty.hidden = true;
    viewerFooter.hidden = true;

    const w = spawnWorker();
    w.onmessage = (event) => {
      const { type, text, error, warning, stl, message, fonts } = event.data;
      if (type === "log") {
        appendLog(text, error, warning);
      } else if (type === "fonts") {
        // The worker fetched TTFs for `text()`; keep them for the next render
        // (so their bytes can be reused) and list them in the Files panel.
        // Fonts already provided with the request stay in the map.
        for (const font of fonts as LoadedFont[]) {
          loadedFonts.set(font.filename, font);
        }
        updateFontEntries();
      } else if (type === "done") {
        w.terminate();
        currentStl = stl;
        updateDownloadStlButton();
        showStl(stl);
        viewerFooter.hidden = !previewAvailable;
        // With no renderer there is no preview to show; keep the notice up.
        if (!previewAvailable) viewerEmpty.hidden = false;
        resolve();
      } else if (type === "error") {
        w.terminate();
        reject(new Error(message ?? "Render failed."));
      }
    };
    w.onerror = (e) => {
      w.terminate();
      reject(new Error(e.message || "Worker error"));
    };
    w.postMessage(
      { type: "render", files, mainPath: path, fonts: providedFonts },
      transfers,
    );
  });
}

async function runRender(files: Map<string, string>, path: string) {
  setBusy(true);
  try {
    // The worker expects virtual filesystem paths (e.g. /project/host/...),
    // not URLs — map them over so `use`/`include` resolution works.
    const mapped = new Map<string, string>(
      [...files].map(([url, content]) => [virtualPathForUrl(url), content]),
    );
    await renderModel(Object.fromEntries(mapped), path);
    setStatus(`Done — rendered ${path.split("/").pop()} from ${files.size} file(s).`);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    setStatus(message, true);
    appendLog(message, true);
  } finally {
    setBusy(false);
  }
}

// --- Customizer ---------------------------------------------------------------

/** Re-render the current model with the customizer's edited values. */
function renderCustomized() {
  if (!loadedFiles || !mainUrl || !mainPath || !customizerModel || !panel || busy) return;
  const source = applyValues(loadedFiles.get(mainUrl)!, customizerModel.params, panel.getValues());
  const files = new Map(loadedFiles);
  files.set(mainUrl, source);
  void runRender(files, mainPath);
}

// --- Autoload from anchor -----------------------------------------------------

// Support linking directly to a model, e.g.
//   openscadpreview.com#https://raw.githubusercontent.com/Lixquid/3d-models/...
// If the anchor holds a URL, the Load dialog opens immediately with the input
// pre-filled. URLs on raw.githubusercontent.com also start loading right
// away, so shared links render without any interaction.
const hashUrl = window.location.hash.slice(1).trim();
if (hashUrl !== "") {
  try {
    const url = new URL(hashUrl);
    if (url.protocol === "http:" || url.protocol === "https:") {
      urlInput.value = url.toString();
      loadDialog.showModal();
      if (url.hostname === "raw.githubusercontent.com") {
        void startLoad(url.toString());
      }
    }
  } catch {
    // The anchor is not a valid absolute URL; ignore it.
  }
}

// --- Boot complete ------------------------------------------------------------

// Tell the inline boot overlay in index.html that the app module finished
// executing so it can remove itself (it stays up as a spinner until now).
window.dispatchEvent(new Event("app-booted"));
