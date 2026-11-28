import "./style.css";
import { scanImports, resolveImportPath, virtualPathForUrl } from "./deps";
import { applyValues, parseCustomizer, type CustomizerModel } from "./customizer";
import { mountCustomizer, type CustomizerPanel } from "./customizer-ui";
import { clearModel as clearModel3d, showStl } from "./viewer";

const form = document.querySelector<HTMLFormElement>("#load-form")!;
const urlInput = document.querySelector<HTMLInputElement>("#url-input")!;
const renderButton = document.querySelector<HTMLButtonElement>("#render-button")!;
const statusEl = document.querySelector<HTMLDivElement>("#status")!;
const customizeSection = document.querySelector<HTMLElement>("#customize-section")!;
const filesSection = document.querySelector<HTMLElement>("#files-section")!;
const filesList = document.querySelector<HTMLUListElement>("#files-list")!;
const logSection = document.querySelector<HTMLElement>("#log-section")!;
const logOutput = document.querySelector<HTMLPreElement>("#log-output")!;
const viewerEmpty = document.querySelector<HTMLElement>("#viewer-empty")!;

/** Fetched dependency tree of the current model (URL -> source text). */
let loadedFiles: Map<string, string> | null = null;
let mainUrl: string | null = null;
let mainPath: string | null = null;
let customizerModel: CustomizerModel | null = null;
let panel: CustomizerPanel | null = null;
let busy = false;

/** Fetch a text resource, failing with a helpful message on CORS or 404. */
async function fetchText(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} while fetching ${url}`);
  }
  return response.text();
}

/**
 * Download the entry .scad file, then recursively download every file it
 * `use`s / `include`s (transitively), resolving paths relative to the
 * importing file's URL just like OpenSCAD does.
 */
async function collectFiles(entryUrl: string) {
  const files = new Map<string, string>();
  const queue = [entryUrl];
  let fetched = 0;

  while (queue.length > 0) {
    const url = queue.shift()!;
    if (files.has(url)) continue;

    setStatus(`Fetching (${fetched + 1})... ${url}`);
    files.set(url, await fetchText(url));
    fetched++;

    const baseDir = new URL(".", url).toString();
    for (const ref of scanImports(files.get(url)!)) {
      const depUrl = resolveImportPath(ref, baseDir);
      if (!files.has(depUrl)) {
        queue.push(depUrl);
      }
    }
  }
  return files;
}

function setStatus(text: string, isError = false) {
  statusEl.hidden = false;
  statusEl.textContent = text;
  statusEl.classList.toggle("error", isError);
}

function appendLog(text: string, isError = false) {
  logSection.hidden = false;
  const line = document.createElement("span");
  line.textContent = text + "\n";
  if (isError) line.style.color = "var(--error)";
  logOutput.appendChild(line);
  logOutput.scrollTop = logOutput.scrollHeight;
}

function clearModel() {
  viewerEmpty.hidden = false;
  clearModel3d();
}

function setBusy(value: boolean) {
  busy = value;
  renderButton.disabled = value;
  urlInput.disabled = value;
  panel?.setBusy(value);
}

// --- Render worker ---------------------------------------------------------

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
function renderModel(files: Record<string, string>, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    clearModel();
    logOutput.textContent = "";
    setStatus("Rendering...");

    const w = spawnWorker();
    w.onmessage = (event) => {
      const { type, text, error, stl, message } = event.data;
      if (type === "log") {
        appendLog(text, error);
      } else if (type === "done") {
        w.terminate();
        viewerEmpty.hidden = true;
        showStl(stl);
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
    w.postMessage({ type: "render", files, mainPath: path });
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

// --- Customizer ------------------------------------------------------------

/** Re-render the current model with the customizer's edited values. */
function renderCustomized() {
  if (!loadedFiles || !mainUrl || !mainPath || !customizerModel || !panel || busy) return;
  const source = applyValues(loadedFiles.get(mainUrl)!, customizerModel.params, panel.getValues());
  const files = new Map(loadedFiles);
  files.set(mainUrl, source);
  void runRender(files, mainPath);
}

/** Fetch the whole dependency tree, set up the customizer, and render. */
async function loadAndRender(entryUrl: string) {
  if (busy) return;
  setBusy(true);
  logOutput.textContent = "";
  filesList.textContent = "";
  clearModel();

  try {
    const files = await collectFiles(entryUrl);

    loadedFiles = files;
    mainUrl = entryUrl;
    mainPath = virtualPathForUrl(entryUrl);

    // Build the virtual filesystem layout: URL structure is preserved so
    // relative imports resolve the same way they did on the remote server.
    filesSection.hidden = false;
    filesList.textContent = "";
    for (const [url, content] of files) {
      const li = document.createElement("li");
      li.append(
        virtualPathForUrl(url),
        Object.assign(document.createElement("span"), {
          className: "bytes",
          textContent: `${content.length} bytes`,
        }),
      );
      filesList.append(li);
    }

    // Only the directly downloaded (entry) file exposes parameters.
    customizerModel = parseCustomizer(files.get(entryUrl)!);
    panel?.destroy();
    panel = mountCustomizer(customizerModel, customizeSection, renderCustomized);

    await runRender(files, mainPath);
  } catch (e) {
    setStatus(
      `${e instanceof Error ? e.message : String(e)} — the server must allow cross-origin requests (CORS).`,
      true,
    );
    setBusy(false);
  }
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  void loadAndRender(urlInput.value.trim());
});
