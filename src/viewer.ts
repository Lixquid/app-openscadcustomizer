import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";

const canvas = document.querySelector<HTMLCanvasElement>("#viewer-canvas")!;
const dimensionsPanel = document.querySelector<HTMLElement>("#viewer-dimensions")!;
const viewerFooter = document.querySelector<HTMLElement>("#viewer-footer")!;
const viewerContainer = document.querySelector<HTMLElement>("#viewer-container")!;

// Keep --viewer-footer-height matching the footer toolbar's real height so
// the dimensions panel can sit a fixed distance above it, even when the
// toolbar changes size (e.g. its buttons wrapping on narrow screens).
new ResizeObserver(() => {
  viewerContainer.style.setProperty(
    "--viewer-footer-height",
    `${viewerFooter.offsetHeight}px`,
  );
}).observe(viewerFooter);

let dimensionsVisible = true;

/** Toggle the dimensions panel's visibility, returning the new state. */
export function toggleDimensionsPanel(): boolean {
  dimensionsVisible = !dimensionsVisible;
  // Only unhide when there is actually something to show; before the first
  // render the panel is empty and stays hidden.
  dimensionsPanel.hidden = !dimensionsVisible || dimensionsPanel.childNodes.length === 0;
  return dimensionsVisible;
}

/**
 * Whether the viewer is usable. False when the browser cannot provide a
 * WebGL context, or when creating the renderer throws anyway (e.g. blocked
 * GPU, a context that dies during setup).
 */
let createdRenderer: THREE.WebGLRenderer | null = null;
try {
  const probe = document.createElement("canvas");
  if (probe.getContext("webgl2") ?? probe.getContext("webgl")) {
    // A context being available doesn't guarantee the renderer can be
    // constructed — this still fails on some blocked-GPU setups.
    createdRenderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  }
} catch {
  createdRenderer = null;
}
export const previewAvailable = createdRenderer !== null;

// Without a usable renderer there is nothing to render into — the rest of
// the app (customizer, STL download) keeps working; viewer calls no-op.
const renderer = createdRenderer;
renderer?.setPixelRatio(Math.min(window.devicePixelRatio, 2));

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x1f232b);

/** How the scene is projected onto the screen. */
export type ProjectionMode = "perspective" | "isometric";

const perspectiveCamera = new THREE.PerspectiveCamera(45, 1, 0.1, 100000);
perspectiveCamera.position.set(150, 120, 150);

// Isometric mode uses an orthographic camera. Camera distance does not
// affect its size, so the visible area is controlled by orthoHeight * zoom.
const orthoCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 100000);
orthoCamera.position.copy(perspectiveCamera.position);

let projectionMode: ProjectionMode = "perspective";
/** Frustum height (world units) of the ortho camera at zoom 1. */
let orthoHeight = 200;

const controls = new OrbitControls(perspectiveCamera, canvas);
controls.enableDamping = true;
const orthoControls = new OrbitControls(orthoCamera, canvas);
orthoControls.enableDamping = true;
orthoControls.enabled = false;

function updateOrthoFrustum() {
  const half = orthoHeight / 2;
  const aspect = perspectiveCamera.aspect || 1;
  orthoCamera.left = -half * aspect;
  orthoCamera.right = half * aspect;
  orthoCamera.top = half;
  orthoCamera.bottom = -half;
  orthoCamera.updateProjectionMatrix();
}

/** Camera projection the viewer currently renders with. */
export function getProjectionMode(): ProjectionMode {
  return projectionMode;
}

/**
 * Switch between perspective and isometric (orthographic) projection.
 * The current view direction and framing are preserved: the new camera
 * shows the same area of the scene from the same angle.
 */
export function setProjectionMode(mode: ProjectionMode) {
  if (mode === projectionMode) return;
  projectionMode = mode;
  const direction = new THREE.Vector3();
  if (mode === "isometric") {
    direction.copy(perspectiveCamera.position).sub(controls.target).normalize();
    const distance = perspectiveCamera.position.distanceTo(controls.target);
    // Match the ortho frustum to what the perspective camera currently shows.
    orthoHeight = 2 * distance * Math.tan((perspectiveCamera.fov * Math.PI) / 360);
    orthoCamera.zoom = 1;
    orthoControls.target.copy(controls.target);
    orthoCamera.position.copy(controls.target).addScaledVector(direction, distance);
    orthoCamera.near = 0.1;
    orthoCamera.far = distance * 10;
    updateOrthoFrustum();
  } else {
    direction.copy(orthoCamera.position).sub(orthoControls.target).normalize();
    // Zoomed-in ortho views show less; convert back to a perspective distance.
    const visibleHeight = orthoHeight / orthoCamera.zoom;
    const distance = visibleHeight / (2 * Math.tan((perspectiveCamera.fov * Math.PI) / 360));
    controls.target.copy(orthoControls.target);
    perspectiveCamera.position.copy(controls.target).addScaledVector(direction, distance);
    perspectiveCamera.near = Math.max(0.1, distance / 100);
    perspectiveCamera.far = distance * 10;
    perspectiveCamera.updateProjectionMatrix();
  }
  controls.enabled = mode === "perspective";
  orthoControls.enabled = mode === "isometric";
}

/** Center and camera distance of the current framing, used by view presets. */
const viewCenter = new THREE.Vector3();
let viewDistance = 300;

/** Named camera presets. Each is the direction the camera sits in. */
export type ViewName =
  | "reset"
  | "top"
  | "bottom"
  | "left"
  | "right"
  | "front"
  | "back";

const VIEW_DIRECTIONS: Record<ViewName, THREE.Vector3> = {
  reset: new THREE.Vector3(1, 0.8, 1).normalize(),
  top: new THREE.Vector3(0, 1, 0),
  bottom: new THREE.Vector3(0, -1, 0),
  left: new THREE.Vector3(-1, 0, 0),
  right: new THREE.Vector3(1, 0, 0),
  front: new THREE.Vector3(0, 0, 1),
  back: new THREE.Vector3(0, 0, -1),
};

/** Move both cameras (they are kept in sync) so view presets work in either projection mode. */
function applyViewToCameras(direction: THREE.Vector3) {
  controls.target.copy(viewCenter);
  orthoControls.target.copy(viewCenter);
  perspectiveCamera.position.copy(viewCenter).addScaledVector(direction, viewDistance);
  orthoCamera.position.copy(viewCenter).addScaledVector(direction, viewDistance);
  controls.update();
  orthoControls.update();
}

/** Snap the camera to a named view (or the default reset framing). */
export function setView(view: ViewName) {
  applyViewToCameras(VIEW_DIRECTIONS[view]);
}

scene.add(new THREE.HemisphereLight(0xffffff, 0x404050, 2.2));

const sun = new THREE.DirectionalLight(0xffffff, 1.6);
sun.position.set(200, 400, 100);
scene.add(sun);

const modelGroup = new THREE.Group();
scene.add(modelGroup);

/** Major grid lines; tracked so their GPU buffers can be freed. */
const gridMajorLines: THREE.LineSegments[] = [];

/** Dimension labels along the grid edges; tracked so their GPU resources can be freed. */
const gridLabels: THREE.Sprite[] = [];

/** Whether the major grid lines' text labels should currently be shown. */
let gridLabelsVisible = true;

/** Toggle the major grid lines' text labels, returning the new state. */
export function toggleGridLabels(): boolean {
  gridLabelsVisible = !gridLabelsVisible;
  for (const sprite of gridLabels) sprite.visible = gridLabelsVisible;
  return gridLabelsVisible;
}

/** Free the GPU resources of the major grid lines and edge labels. */
function clearGridMajorLines() {
  for (const line of gridMajorLines) {
    line.geometry.dispose();
    (line.material as THREE.LineBasicMaterial).dispose();
  }
  gridMajorLines.length = 0;
  for (const sprite of gridLabels) {
    sprite.material.map?.dispose();
    sprite.material.dispose();
  }
  gridLabels.length = 0;
}

/**
 * Build a camera-facing text label as a sprite. The text is rendered into an
 * offscreen canvas once; the texture is disposed when the grid is rebuilt.
 */
function makeGridLabel(text: string, worldHeight: number): THREE.Sprite {
  const font = "600 96px system-ui, sans-serif";
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  ctx.font = font;
  const pad = 24;
  canvas.width = Math.ceil(ctx.measureText(text).width) + pad * 2;
  canvas.height = 128;
  // Assigning canvas.width reset the 2D context state, including the font.
  ctx.font = font;
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#8b95a8";
  ctx.fillText(text, pad, canvas.height / 2);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false }),
  );
  sprite.scale.set((worldHeight * canvas.width) / canvas.height, worldHeight, 1);
  return sprite;
}

function resize() {
  // Ignore resizes while frozen: the snapshot image covers the canvas, so
  // there is nothing to keep in sync until the drag ends.
  if (frozen) return;
  const width = canvas.clientWidth || 1;
  const height = canvas.clientHeight || 1;
  renderer?.setSize(width, height, false);
  perspectiveCamera.aspect = width / height;
  perspectiveCamera.updateProjectionMatrix();
  updateOrthoFrustum();
}

/** Whether the canvas's drawing buffer is frozen at its current size. */
let frozen = false;

/** Opaque snapshot of the last frame, shown over the canvas while frozen. */
let snapshot: HTMLImageElement | null = null;

/**
 * Freeze or unfreeze the canvas while the divider is being dragged.
 *
 * Resizing a WebGL canvas (either its drawing buffer or its CSS box) can
 * make the browser clear or re-composite it mid-frame, which shows up as a
 * flicker while dragging. While frozen, the canvas stops resizing entirely:
 * one final frame is rendered, copied into a plain <img>, and that image is
 * stretched over the canvas instead. Unfreezing hides the image and renders
 * once at the new size.
 */
export function setViewerFrozen(value: boolean) {
  if (!renderer) return;
  if (frozen === value) return;
  frozen = value;
  if (value) {
    // Render one last frame and read it back immediately: toDataURL is only
    // guaranteed to see the frame when called synchronously after rendering
    // (the drawing buffer is cleared after compositing otherwise).
    renderer.render(scene, projectionMode === "isometric" ? orthoCamera : perspectiveCamera);
    if (!snapshot) {
      snapshot = document.createElement("img");
      snapshot.className = "viewer-snapshot";
      snapshot.draggable = false;
      // Sit directly above the canvas in the DOM so the footer toolbar and
      // dimensions panel (positioned later) still paint on top of it.
      canvas.parentNode!.insertBefore(snapshot, canvas.nextSibling);
    }
    snapshot.src = canvas.toDataURL();
    snapshot.hidden = false;
  } else {
    snapshot!.hidden = true;
    resize();
  }
}

new ResizeObserver(resize).observe(canvas);
resize();

renderer?.setAnimationLoop(() => {
  controls.update();
  orthoControls.update();
  renderer.render(scene, projectionMode === "isometric" ? orthoCamera : perspectiveCamera);
});

/** Remove any previously displayed model. */
export function clearModel() {
  clearGridMajorLines();
  modelGroup.clear();
  dimensionsPanel.hidden = true;
}

/** Frame the camera so the whole model is comfortably in view. */
function frameModel(bbox: THREE.Box3) {
  const size = bbox.getSize(new THREE.Vector3());
  const center = bbox.getCenter(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  const distance = (maxDim / 2) / Math.tan((perspectiveCamera.fov * Math.PI) / 360) * 1.4;

  // Remember the framing so view presets can be applied later.
  viewCenter.copy(center);
  viewDistance = distance;
  // The ortho frustum height at the reset framing matches the perspective one.
  orthoHeight = maxDim * 1.4;
  orthoCamera.zoom = 1;
  updateOrthoFrustum();

  controls.target.copy(center);
  orthoControls.target.copy(center);
  const direction = new THREE.Vector3(1, 0.8, 1).normalize();
  perspectiveCamera.position.copy(center).addScaledVector(direction, distance);
  orthoCamera.position.copy(center).addScaledVector(direction, distance);
  perspectiveCamera.near = maxDim / 100;
  perspectiveCamera.far = distance * 10;
  orthoCamera.near = 0.1;
  orthoCamera.far = distance * 10;
  perspectiveCamera.updateProjectionMatrix();
  orthoCamera.updateProjectionMatrix();
  controls.update();
  orthoControls.update();

  // Scale the grid helper to the model, with square cells that are always a
  // power of ten (1mm, 10mm, 100mm, ...) based on the model size. The cell
  // count is kept even so that, with the grid centred on the model (which
  // geometry.center() puts at the origin), every grid line lands on a whole
  // multiple of the cell size rather than on a half-cell offset.
  const cell = Math.pow(10, Math.floor(Math.log10(maxDim)) - 1);
  const gridSize = Math.ceil((maxDim * 2) / (cell * 2)) * cell * 2;
  const grid = new THREE.GridHelper(
    gridSize,
    gridSize / cell,
    0x5f6b81,
    0x2b303a,
  );
  // Snap the grid to whole cell multiples so its lines fall on round world
  // positions even if the model centre isn't exactly at the origin.
  grid.position.set(
    Math.round(center.x / cell) * cell,
    bbox.min.y,
    Math.round(center.z / cell) * cell,
  );
  modelGroup.add(grid);

  // Lines on top of the grid, styled exactly like the central axis lines,
  // mark round increments in world space (multiples of the minor cell by
  // 5/10/20/50/...), chosen so there are roughly four of them per axis. For
  // example with 1mm cells and a ~80mm span this lands on every 10mm.
  const cells = gridSize / cell;
  let majorEvery = 10;
  for (const multiple of [5, 10, 20, 50, 100, 200, 500, 1000]) {
    majorEvery = multiple;
    // Edge positions are skipped, so the number of major lines per axis is
    // roughly cells / multiple; keep it at five or fewer (roughly four plus
    // the central axis line).
    if (Math.floor((cells - 1) / multiple) <= 5) break;
  }
  if (cells >= majorEvery) {
    const half = gridSize / 2;
    const spacing = majorEvery * cell;
    const points: number[] = [];
    // Major lines sit at world positions that are whole multiples of the
    // spacing (e.g. -20mm, -10mm, 10mm, 20mm), so they never depend on where
    // the grid's outer edges happen to fall. Lines at the very edges and at
    // the middle are skipped: the former would hug the grid's border and the
    // latter is already marked by the central axis lines.
    for (let k = Math.ceil(-half / spacing); k * spacing < half; k++) {
      const p = k * spacing;
      if (p <= -half || k === 0) continue;
      points.push(p, 0, -half, p, 0, half); // parallel to Z
      points.push(-half, 0, p, half, 0, p); // parallel to X
    }
    // A plain 1px line, styled exactly like the grid's central axis lines.
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute(
      "position",
      new THREE.Float32BufferAttribute(points, 3),
    );
    const major = new THREE.LineSegments(
      geometry,
      new THREE.LineBasicMaterial({ color: 0x3a4150 }),
    );
    // Lift a hair above the grid plane so the major lines don't z-fight
    // with the coincident thin grid lines underneath them.
    major.position.y = maxDim * 0.001;
    grid.add(major);
    gridMajorLines.push(major);

    // Dimension labels along two grid edges, one per major line, giving the
    // position of that line in mm (e.g. "10mm", "-20mm"). X-axis labels run
    // along the front edge, Z-axis labels along the left edge; both sit just
    // outside the grid so they never hide behind the model. Sized relative
    // to the spacing between labeled lines so they never overlap.
    const labelHeight = Math.max(spacing * 0.15, maxDim * 0.01);
    const labelY = maxDim * 0.002 + labelHeight / 2;
    const labelOffset = half + labelHeight * 0.6;
    const fmtMm = (v: number) => `${parseFloat(v.toFixed(3))}mm`;
    for (let k = Math.ceil(-half / spacing); k * spacing < half; k++) {
      const p = k * spacing;
      if (p <= -half || k === 0) continue;
      const xLabel = makeGridLabel(fmtMm(p), labelHeight);
      xLabel.position.set(p, labelY, labelOffset);
      xLabel.visible = gridLabelsVisible;
      grid.add(xLabel);
      gridLabels.push(xLabel);
      const zLabel = makeGridLabel(fmtMm(p), labelHeight);
      zLabel.position.set(-labelOffset, labelY, p);
      zLabel.visible = gridLabelsVisible;
      grid.add(zLabel);
      gridLabels.push(zLabel);
    }
  }
}

/** Display binary or ASCII STL data. */
export function showStl(data: ArrayBuffer) {
  clearGridMajorLines();
  modelGroup.clear();
  const geometry = new STLLoader().parse(data);
  geometry.center();

  const mesh = new THREE.Mesh(
    geometry,
    new THREE.MeshStandardMaterial({
      color: 0x8fa3bf,
      metalness: 0.1,
      roughness: 0.6,
      flatShading: true,
    }),
  );
  modelGroup.add(mesh);

  geometry.computeBoundingBox();
  const bbox = geometry.boundingBox!;
  frameModel(bbox);

  // Report the rendered object's size in the dimensions panel. The viewer
  // is Y-up (the top preset looks down +Y), so Y is the height.
  const size = bbox.getSize(new THREE.Vector3());
  const fmt = (v: number) =>
    (Math.round(v * 100) / 100).toString();
  dimensionsPanel.replaceChildren(
    `W ${fmt(size.x)}mm`,
    document.createElement("br"),
    `H ${fmt(size.y)}mm`,
    document.createElement("br"),
    `D ${fmt(size.z)}mm`,
  );
  dimensionsPanel.hidden = !dimensionsVisible;
}
