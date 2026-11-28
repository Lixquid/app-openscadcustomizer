import "./style.css";
import { scanImports, resolveImportPath, virtualPathForUrl } from "./deps";
import { clearModel, showStl } from "./viewer";

const form = document.querySelector<HTMLFormElement>("#load-form")!;
const urlInput = document.querySelector<HTMLInputElement>("#url-input")!;
const renderButton = document.querySelector<HTMLButtonElement>("#render-button")!;
const statusEl = document.querySelector<HTMLDivElement>("#status")!;
const filesSection = document.querySelector<HTMLElement>("#files-section")!;
const filesList = document.querySelector<HTMLUListElement>("#files-list")!;
const logSection = document.querySelector<HTMLElement>("#log-section")!;
const logOutput = document.querySelector<HTMLPreElement>("#log-output")!;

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

/** Fetch the whole dependency tree and hand it to the render worker. */
async function loadAndRender(entryUrl: string) {
  clearModel();
  logOutput.textContent = "";
  filesList.textContent = "";
  renderButton.disabled = true;
  urlInput.disabled = true;

  let worker: Worker | null = null;
  try {
    const files = await collectFiles(entryUrl);

    // Build the virtual filesystem layout: URL structure is preserved so
    // relative imports resolve the same way they did on the remote server.
    const virtualFiles: Record<string, string> = {};
    filesSection.hidden = false;
    for (const [url, content] of files) {
      const path = virtualPathForUrl(url);
      virtualFiles[path] = content;
      const li = document.createElement("li");
      li.append(
        path,
        Object.assign(document.createElement("span"), {
          className: "bytes",
          textContent: `${content.length} bytes`,
        }),
      );
      filesList.append(li);
    }

    const mainPath = virtualPathForUrl(entryUrl);
    setStatus("Rendering...");

    worker = new Worker(new URL("./openscad-worker.ts", import.meta.url), {
      type: "module",
    });
    worker.onerror = (e) => {
      setStatus(`Worker error: ${e.message || "unknown error"}`, true);
    };
    worker.onmessage = (event) => {
      const { type, text, error, stl, message } = event.data;
      if (type === "log") {
        appendLog(text, error);
      } else if (type === "done") {
        showStl(stl);
        setStatus(`Done — rendered ${mainPath.split("/").pop()} from ${files.size} file(s).`);
        renderButton.disabled = false;
        urlInput.disabled = false;
      } else if (type === "error") {
        setStatus(message ?? "Render failed.", true);
        appendLog(message ?? "Render failed.", true);
        renderButton.disabled = false;
        urlInput.disabled = false;
      }
    };
    worker.postMessage({ type: "render", files: virtualFiles, mainPath });
  } catch (e) {
    setStatus(
      `${e instanceof Error ? e.message : String(e)} — the server must allow cross-origin requests (CORS).`,
      true,
    );
    renderButton.disabled = false;
    urlInput.disabled = false;
    worker?.terminate();
  }
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  loadAndRender(urlInput.value.trim());
});
