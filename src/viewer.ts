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
  // power of ten (1mm, 10mm, 100mm, ...) based on the model size.
  const cell = Math.pow(10, Math.floor(Math.log10(maxDim)) - 1);
  const gridSize = Math.ceil((maxDim * 2) / cell) * cell;
  const grid = new THREE.GridHelper(
    gridSize,
    gridSize / cell,
    0x3a4150,
    0x2b303a,
  );
  grid.position.set(center.x, bbox.min.y, center.z);
  modelGroup.add(grid);
}

/** Display binary or ASCII STL data. */
export function showStl(data: ArrayBuffer) {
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
