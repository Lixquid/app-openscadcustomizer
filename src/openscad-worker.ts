/**
 * Web worker that runs the OpenSCAD WebAssembly engine.
 *
 * Files fetched by the main thread are written into the engine's virtual
 * filesystem (preserving their URL structure so relative `use`/`include`
 * paths resolve), then the engine is invoked to export an STL which is sent
 * back for display.
 */

/// <reference lib="webworker" />

type OpenSCADModule = any;

// The Emscripten glue is bundled as a real module; the WebAssembly binary
// stays in public/openscad/ and is located at runtime via locateFile.
import OpenSCADFactory from "./vendor/openscad.js";
import { collectFonts, FONT_FILES, type LoadedFont } from "./fonts";

/** Font bytes supplied with a render request. */
interface RenderRequestFont {
  /** File name (within /fonts) the TTF should be written to. */
  filename: string;
  /** Set for Fontsource fonts: the font= value the TTF was resolved for. */
  spec?: string;
  data: Uint8Array;
}

interface RenderRequest {
  type: "render";
  /** Virtual path -> source text for every fetched file. */
  files: Record<string, string>;
  /** Virtual path of the top-level .scad file. */
  mainPath: string;
  /**
   * Font TTFs already available on the main thread: the bundled fonts and
   * the Fontsource TTFs of earlier renders. Written straight into /fonts,
   * so no font network traffic is needed.
   */
  fonts?: RenderRequestFont[];
}

interface WorkerMessage {
  type: "log" | "done" | "error" | "fonts";
  text?: string;
  error?: boolean;
  warning?: boolean;
  stl?: ArrayBuffer;
  message?: string;
  /** Fonts downloaded from Fontsource for the current render. */
  fonts?: LoadedFont[];
}

function postMessage(message: WorkerMessage, transfer?: Transferable[]) {
  self.postMessage(message, transfer ?? []);
}

let modulePromise: Promise<OpenSCADModule> | null = null;

/** Fetch a bundled font once; null when it cannot be loaded. */
const fontCache = new Map<string, Promise<Uint8Array | null>>();
function fetchFont(name: string): Promise<Uint8Array | null> {
  let promise = fontCache.get(name);
  if (!promise) {
    promise = fetch(`/fonts/${name}`)
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.arrayBuffer();
      })
      .then((buffer) => new Uint8Array(buffer))
      .catch((e) => {
        postMessage({
          type: "log",
          warning: true,
          text: `Could not load font ${name}: ${describeError(e)}. text() will have limited fonts available.`,
        });
        return null;
      });
    fontCache.set(name, promise);
  }
  return promise;
}

function getModule(): Promise<OpenSCADModule> {
  if (!modulePromise) {
    modulePromise = (async () => {
      postMessage({
        type: "log",
        text: "Downloading OpenSCAD WebAssembly engine...",
      });
      return OpenSCADFactory({
        locateFile: (file: string) => `/openscad/${file}`,
        noInitialRun: true,
        print: (text: string) => postMessage({ type: "log", text }),
        // OpenSCAD writes both informational output and diagnostics to stderr,
        // so classify each line by its prefix instead of marking it all as
        // errors.
        printErr: (text: string) => postMessage(classifyStderr(text)),
      });
    })();
  }
  return modulePromise;
}

/**
 * Classify a single stderr line. Only `ERROR:` lines are errors; `WARNING:`
 * lines are warnings; anything else (progress info, cache stats, ...) is a
 * plain log line.
 */
function classifyStderr(text: string) {
  if (/^(ERROR|TRACE ERROR):/i.test(text)) {
    return { type: "log" as const, text, error: true };
  }
  if (/^WARNING:/i.test(text)) {
    return { type: "log" as const, text, warning: true };
  }
  return { type: "log" as const, text };
}

function mkdirp(fs: any, path: string) {
  let dir = "";
  for (const part of path.split("/")) {
    if (!part) continue;
    dir += "/" + part;
    try {
      fs.mkdir(dir);
    } catch {
      // Already exists.
    }
  }
}

async function render(request: RenderRequest) {
  const instance = await getModule();
  const fs = instance.FS;

  // Write every fetched file into the virtual filesystem.
  for (const [path, content] of Object.entries(request.files)) {
    mkdirp(fs, path.slice(0, path.lastIndexOf("/")));
    fs.writeFile(path, content);
    postMessage({ type: "log", text: `Wrote ${path} (${content.length} bytes)` });
  }

  // Fonts are resolved from $(cwd)/fonts; stay at the root like the reference
  // playground does.
  fs.chdir("/");

  // Make the bundled fonts available for text(): the engine's built-in
  // fontconfig default config scans /fonts.
  try {
    fs.mkdir("/fonts");
  } catch {
    // Already exists.
  }
  // Font bytes supplied by the main thread (bundled fonts plus TTFs reused
  // from earlier renders) go straight into /fonts with no network traffic.
  const provided = new Map(
    (request.fonts ?? []).map((font) => [font.filename, font]),
  );
  if (provided.size > 0) {
    postMessage({
      type: "log",
      text: `Reusing ${provided.size} cached font file(s) from the main thread.`,
    });
    for (const font of provided.values()) {
      fs.writeFile(`/fonts/${font.filename}`, font.data);
    }
  }

  const postLog = (text: string, warning?: boolean) =>
    postMessage({ type: "log", text, warning });
  await Promise.all([
    Promise.all(
      FONT_FILES.map(async (name) => {
        if (provided.has(name)) return;
        const data = await fetchFont(name);
        if (data) fs.writeFile(`/fonts/${name}`, data);
      }),
    ),
    // Fonts referenced by text() that are not bundled are resolved against
    // the Fontsource API and downloaded as TTFs. Specs covered by the fonts
    // above are skipped: their TTFs are already in /fonts.
    collectFonts(
      request.files,
      postLog,
      new Set(
        [...provided.values()]
          .filter((font) => font.spec !== undefined)
          .map((font) => font.spec!),
      ),
    ).then((fonts) => {
      for (const font of fonts) fs.writeFile(`/fonts/${font.filename}`, font.data);
      // Hand the TTFs to the main thread so it can expose them in the Files
      // panel; the buffers are transferred after the files are written.
      if (fonts.length > 0) {
        postMessage({ type: "fonts", fonts }, fonts.map((font) => font.data.buffer as ArrayBuffer));
      }
    }),
  ]);

  const outputPath = "/output.stl";
  try {
    fs.unlink(outputPath);
  } catch {
    // Didn't exist yet.
  }

  postMessage({
    type: "log",
    text: `Running OpenSCAD: ${request.mainPath} -o ${outputPath}`,
  });

  const args = [request.mainPath, "-o", outputPath, "--backend=manifold", "--export-format=binstl"];
  let runError: unknown = null;
  try {
    instance.callMain(args);
  } catch (e) {
    if (typeof e === "number" && instance.formatException) {
      // Raw C++ exception pointer.
      e = instance.formatException(e);
    }
    runError = e;
  }

  let stl: Uint8Array;
  try {
    stl = fs.readFile(outputPath);
  } catch {
    const reason =
      runError == null
        ? "OpenSCAD produced no output file."
        : `OpenSCAD failed: ${describeError(runError)}`;
    throw new Error(reason);
  }

  // A non-zero exit can still leave a usable file behind; log it but succeed.
  if (runError != null) {
    postMessage({
      type: "log",
      error: true,
      text: `OpenSCAD exited with an error, but output was produced: ${describeError(runError)}`,
    });
  }

  // Return the underlying buffer (view of the wasm heap) for zero-copy transfer.
  const buffer = stl.buffer as ArrayBuffer;
  postMessage({ type: "done", stl: buffer }, [buffer]);
}

function describeError(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

self.onmessage = async (event: MessageEvent<RenderRequest>) => {
  if (event.data?.type !== "render") return;
  try {
    await render(event.data);
  } catch (e) {
    postMessage({ type: "error", message: describeError(e) });
    // The engine instance may be dead after a failed run (e.g. an abort);
    // re-import a fresh one on the next render.
    modulePromise = null;
  }
};
