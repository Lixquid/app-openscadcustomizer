import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";

const canvas = document.querySelector<HTMLCanvasElement>("#viewer-canvas")!;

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

const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100000);
camera.position.set(150, 120, 150);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;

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

/** Snap the camera to a named view (or the default reset framing). */
export function setView(view: ViewName) {
  controls.target.copy(viewCenter);
  camera.position.copy(viewCenter).addScaledVector(VIEW_DIRECTIONS[view], viewDistance);
  controls.update();
}

scene.add(new THREE.HemisphereLight(0xffffff, 0x404050, 2.2));

const sun = new THREE.DirectionalLight(0xffffff, 1.6);
sun.position.set(200, 400, 100);
scene.add(sun);

const modelGroup = new THREE.Group();
scene.add(modelGroup);

function resize() {
  const width = canvas.clientWidth || 1;
  const height = canvas.clientHeight || 1;
  renderer?.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(canvas);
resize();

renderer?.setAnimationLoop(() => {
  controls.update();
  renderer.render(scene, camera);
});

/** Remove any previously displayed model. */
export function clearModel() {
  modelGroup.clear();
}

/** Frame the camera so the whole model is comfortably in view. */
function frameModel(bbox: THREE.Box3) {
  const size = bbox.getSize(new THREE.Vector3());
  const center = bbox.getCenter(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  const distance = (maxDim / 2) / Math.tan((camera.fov * Math.PI) / 360) * 1.4;

  controls.target.copy(center);
  const direction = new THREE.Vector3(1, 0.8, 1).normalize();
  camera.position.copy(center).addScaledVector(direction, distance);
  camera.near = maxDim / 100;
  camera.far = distance * 10;
  camera.updateProjectionMatrix();
  controls.update();

  // Remember the framing so view presets can be applied later.
  viewCenter.copy(center);
  viewDistance = distance;

  // Scale the grid helper to the model.
  const grid = new THREE.GridHelper(
    maxDim * 2,
    20,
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
  frameModel(geometry.boundingBox!);
}
