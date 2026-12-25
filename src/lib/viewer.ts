// The 3D view. It draws; it does not simulate. The server sends where every
// body is 25 times a second and this glides between those poses at the
// screen's own rate — the same whether the poses come from the simulator or
// from a real duck.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { RenderPack } from "../../scripts/render-pack.ts";
import type { SceneProp, StageScene } from "../../server/stage.ts";

const ICE = new THREE.Color("#dcebf2");
const SKY = new THREE.Color("#eef6fa");
const PRINT = new THREE.Color("#1d7fa6");
/** Poses are shown this long after they arrive, so there is always a next one to glide toward. */
const DELAY_MS = 70;
const MAX_PRINTS = 420;
const MAX_SHADOWS = 8;

interface Pack { json: RenderPack; bin: ArrayBuffer }
interface Sample { at: number; data: Float32Array }

const packs = new Map<string, Promise<Pack>>();

function loadPack(footwear: string): Promise<Pack> {
  let pending = packs.get(footwear);
  if (!pending) {
    pending = (async () => {
      const json = (await (await fetch(`/model/render/${footwear}.json`)).json()) as RenderPack;
      const bin = await (await fetch(`/model/render/${json.bin}`)).arrayBuffer();
      return { json, bin };
    })();
    packs.set(footwear, pending);
    pending.catch(() => packs.delete(footwear));
  }
  return pending;
}

const toLinear = (byte: number): number => {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};

function bodyGeometry(pack: Pack, index: number): THREE.BufferGeometry {
  const body = pack.json.bodies[index];
  const positions = new Float32Array(pack.bin, body.positions[0], body.positions[1]);
  const bytes = new Uint8Array(pack.bin, body.colors[0], body.colors[1]);
  const colors = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) colors[i] = toLinear(bytes[i]);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(pack.bin, body.indices[0], body.indices[1]), 1));
  return geometry;
}

function propMesh(prop: SceneProp): THREE.Mesh {
  const material = new THREE.MeshLambertMaterial({ color: new THREE.Color(prop.color) });
  switch (prop.kind) {
    case "ball":
      return new THREE.Mesh(new THREE.SphereGeometry(prop.size[0], 24, 16), material);
    case "cone": {
      // Cones stand along z in the simulator; three's cone points along y.
      const geometry = new THREE.ConeGeometry(prop.size[0], prop.size[1], 20);
      geometry.rotateX(Math.PI / 2);
      return new THREE.Mesh(geometry, material);
    }
    default:
      return new THREE.Mesh(new THREE.BoxGeometry(prop.size[0], prop.size[1], prop.size[2]), material);
  }
}

/** The rink: pale ice with a ten-centimetre grid, soft shadows under things, fading into the sky. */
function floorMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      ice: { value: ICE },
      sky: { value: SKY },
      focus: { value: new THREE.Vector2() },
      shadows: { value: Array.from({ length: MAX_SHADOWS }, () => new THREE.Vector3(0, 0, 0)) },
    },
    vertexShader: /* glsl */ `
      varying vec2 at;
      void main() {
        at = position.xy;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 ice;
      uniform vec3 sky;
      uniform vec2 focus;
      uniform vec3 shadows[${MAX_SHADOWS}];
      varying vec2 at;
      float grid(vec2 p, float cell, float width) {
        vec2 g = abs(fract(p / cell - 0.5) - 0.5) / fwidth(p / cell);
        return 1.0 - min(min(g.x, g.y) / width, 1.0);
      }
      void main() {
        float far = distance(at, focus);
        float fine = grid(at, 0.1, 1.0) * (1.0 - smoothstep(0.6, 1.8, far));
        float coarse = grid(at, 0.5, 1.4) * (1.0 - smoothstep(2.0, 5.0, far));
        vec3 color = ice;
        color = mix(color, ice * 0.9, fine * 0.55);
        color = mix(color, ice * 0.8, coarse * 0.6);
        float shade = 0.0;
        for (int i = 0; i < ${MAX_SHADOWS}; i++) {
          if (shadows[i].z <= 0.0) continue;
          float d = distance(at, shadows[i].xy) / shadows[i].z;
          shade = max(shade, 1.0 - smoothstep(0.35, 1.0, d));
        }
        color *= 1.0 - 0.3 * shade;
        color = mix(color, sky, smoothstep(2.5, 7.0, far));
        gl_FragColor = vec4(color, 1.0);
        #include <colorspace_fragment>
      }`,
  });
}

export class Viewer {
  readonly #renderer: THREE.WebGLRenderer;
  readonly #scene = new THREE.Scene();
  readonly #camera = new THREE.PerspectiveCamera(34, 1, 0.02, 40);
  readonly #controls: OrbitControls;
  /** Everything in the simulator's own axes (z up) hangs off this. */
  readonly #world = new THREE.Group();
  readonly #floor: THREE.ShaderMaterial;
  readonly #prints: THREE.InstancedMesh;
  readonly #canvas: HTMLCanvasElement;

  #bodies: THREE.Object3D[] = [];
  #robot = new THREE.Group();
  #props: { prop: SceneProp; mesh: THREE.Mesh }[] = [];
  #version = -1;
  #want = -1;
  #samples: Sample[] = [];
  #raf = 0;
  #running = false;
  #lastTime = 0;
  #focus = new THREE.Vector3(0, 0, 0.11);
  #printCount = 0;
  #printNext = 0;
  #lastPrint: { x: number; y: number; side: number } | null = null;
  #printAges = new Float32Array(MAX_PRINTS);
  #wheels = false;
  #seen = false;
  #touched = false;
  onReady: (() => void) | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.#canvas = canvas;
    this.#renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
    this.#renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.#scene.background = SKY;
    this.#world.rotation.x = -Math.PI / 2;
    this.#scene.add(this.#world);

    this.#scene.add(new THREE.HemisphereLight(0xffffff, 0xb7d3e2, 1.25));
    const sun = new THREE.DirectionalLight(0xfff6e6, 1.9);
    sun.position.set(0.6, 1.6, 0.9);
    this.#scene.add(sun);
    const fill = new THREE.DirectionalLight(0xcfe8ff, 0.5);
    fill.position.set(-1, 0.6, -0.8);
    this.#scene.add(fill);

    this.#floor = floorMaterial();
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), this.#floor);
    this.#world.add(floor);

    const print = new THREE.CircleGeometry(0.011, 12);
    this.#prints = new THREE.InstancedMesh(print, new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.5, depthWrite: false }), MAX_PRINTS);
    this.#prints.count = 0;
    this.#prints.frustumCulled = false;
    this.#prints.renderOrder = 1;
    this.#world.add(this.#prints);
    this.#world.add(this.#robot);

    this.#controls = new OrbitControls(this.#camera, canvas);
    this.#controls.addEventListener("start", () => (this.#touched = true));
    this.#controls.enablePan = false;
    this.#controls.enableDamping = true;
    this.#controls.dampingFactor = 0.12;
    this.#controls.minDistance = 0.28;
    this.#controls.maxDistance = 3.2;
    this.#controls.maxPolarAngle = Math.PI * 0.49;
    this.#controls.rotateSpeed = 0.7;
    this.#controls.zoomSpeed = 0.8;
    this.#home();
  }

  /**
   * The starting view: three-quarters from the front, the whole duck in frame.
   * A short view (a phone, with the remote under it) stands further back so the
   * head clears the buttons that float over the top.
   */
  #home(): void {
    const height = this.#canvas.clientHeight || 480;
    const back = Math.min(1.4, Math.max(1, 440 / height));
    const target = this.#controls.target;
    target.y = 0.135;
    this.#camera.position.set(target.x + 0.5 * back, 0.135 + 0.17 * back, target.z + 0.52 * back);
    this.#controls.update();
  }

  /** A new world on the server: load the matching model and rebuild the props. */
  async setScene(scene: StageScene): Promise<void> {
    this.#want = scene.version;
    const pack = await loadPack(scene.footwear);
    if (this.#want !== scene.version) return; // a newer one arrived while loading

    for (const child of [...this.#robot.children]) {
      this.#robot.remove(child);
      (child as THREE.Mesh).geometry?.dispose();
    }
    for (const { mesh } of this.#props) {
      this.#world.remove(mesh);
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
    const material = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
    const byName = new Map(pack.json.bodies.map((body, index) => [body.name, index]));
    this.#bodies = scene.bodies.map((name) => {
      const index = byName.get(name);
      const mesh = index === undefined ? new THREE.Object3D() : new THREE.Mesh(bodyGeometry(pack, index), material);
      mesh.matrixAutoUpdate = true;
      this.#robot.add(mesh);
      return mesh;
    });
    this.#props = scene.props.map((prop) => {
      const mesh = propMesh(prop);
      this.#world.add(mesh);
      return { prop, mesh };
    });
    this.#wheels = scene.footwear === "wheels";
    this.#version = scene.version;
    this.#samples = [];
    this.#robot.visible = false;
    for (const { mesh } of this.#props) mesh.visible = false;
    this.clearPrints();
    this.#seen = false;
  }

  /** One message of poses from the server. */
  push(frame: Float32Array): void {
    if (frame[0] !== this.#version) return;
    this.#samples.push({ at: performance.now(), data: frame });
    if (this.#samples.length > 8) this.#samples.shift();
  }

  clearPrints(): void {
    this.#printCount = 0;
    this.#printNext = 0;
    this.#prints.count = 0;
    this.#lastPrint = null;
  }

  /** Put the camera back where it starts, relative to the duck. */
  resetView(): void {
    this.#touched = false;
    this.#home();
  }

  resize(): void {
    const width = this.#canvas.clientWidth, height = this.#canvas.clientHeight;
    if (!width || !height) return;
    this.#renderer.setSize(width, height, false);
    this.#camera.aspect = width / height;
    // A tall, narrow view (a phone held upright) needs a wider angle to keep the duck's surroundings in sight.
    this.#camera.fov = width < height ? 44 : 34;
    this.#camera.updateProjectionMatrix();
    // Until someone has turned the camera themselves, keep the duck framed for this size.
    if (!this.#touched) this.#home();
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#lastTime = performance.now();
    const loop = (): void => {
      if (!this.#running) return;
      this.#raf = requestAnimationFrame(loop);
      this.#draw();
    };
    this.#raf = requestAnimationFrame(loop);
  }

  stop(): void {
    this.#running = false;
    cancelAnimationFrame(this.#raf);
  }

  dispose(): void {
    this.stop();
    this.#controls.dispose();
    this.#renderer.dispose();
  }

  #pose(): boolean {
    const samples = this.#samples;
    if (samples.length === 0) return false;
    const when = performance.now() - DELAY_MS;
    let a = samples[0], b = samples[0];
    for (let i = samples.length - 1; i >= 0; i--) {
      if (samples[i].at <= when) {
        a = samples[i];
        b = samples[Math.min(i + 1, samples.length - 1)];
        break;
      }
    }
    const span = b.at - a.at;
    const t = span > 0 ? Math.min(1, Math.max(0, (when - a.at) / span)) : 0;
    const A = a.data, B = b.data;
    const objects: THREE.Object3D[] = this.#bodies;
    const total = objects.length + this.#props.length;
    for (let i = 0; i < total; i++) {
      const o = 2 + i * 7;
      const object = i < objects.length ? objects[i] : this.#props[i - objects.length].mesh;
      object.position.set(A[o] + (B[o] - A[o]) * t, A[o + 1] + (B[o + 1] - A[o + 1]) * t, A[o + 2] + (B[o + 2] - A[o + 2]) * t);
      // Quaternions arrive w-first; blend along the short way round.
      let dot = A[o + 3] * B[o + 3] + A[o + 4] * B[o + 4] + A[o + 5] * B[o + 5] + A[o + 6] * B[o + 6];
      const s = dot < 0 ? -1 : 1;
      object.quaternion
        .set(A[o + 4] + (s * B[o + 4] - A[o + 4]) * t, A[o + 5] + (s * B[o + 5] - A[o + 5]) * t, A[o + 6] + (s * B[o + 6] - A[o + 6]) * t, A[o + 3] + (s * B[o + 3] - A[o + 3]) * t)
        .normalize();
    }
    return true;
  }

  #leavePrints(x: number, y: number, yaw: number, height: number): void {
    // Only a duck that is up leaves tracks.
    if (height < 0.07) return;
    const last = this.#lastPrint;
    const gap = this.#wheels ? 0.016 : 0.034;
    if (last && Math.hypot(x - last.x, y - last.y) < gap) return;
    const side = last ? -last.side : 1;
    const matrix = new THREE.Matrix4();
    const spots = this.#wheels ? [0.045, -0.045] : [0.042 * side];
    for (const offset of spots) {
      const px = x - Math.sin(yaw) * offset, py = y + Math.cos(yaw) * offset;
      matrix.compose(
        new THREE.Vector3(px, py, 0.0012),
        new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), yaw),
        this.#wheels ? new THREE.Vector3(1.1, 0.35, 1) : new THREE.Vector3(1.7, 1, 1),
      );
      const slot = this.#printNext;
      this.#prints.setMatrixAt(slot, matrix);
      this.#printAges[slot] = 0;
      this.#printNext = (slot + 1) % MAX_PRINTS;
      this.#printCount = Math.min(MAX_PRINTS, this.#printCount + 1);
    }
    this.#prints.count = this.#printCount;
    this.#prints.instanceMatrix.needsUpdate = true;
    this.#lastPrint = { x, y, side };
  }

  #draw(): void {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.#lastTime) / 1000);
    this.#lastTime = now;

    if (this.#pose() && this.#bodies.length) {
      if (!this.#seen) {
        this.#seen = true;
        this.#robot.visible = true;
        for (const { mesh } of this.#props) mesh.visible = true;
        this.onReady?.();
      }
      const trunk = this.#bodies[0];
      const { x, y, z } = trunk.position;
      // Heading from the trunk's rotation about the vertical.
      const q = trunk.quaternion;
      const yaw = Math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z));
      this.#leavePrints(x, y, yaw, z);

      // Keep the duck in view: the camera glides along with it and keeps your angle.
      const ease = 1 - Math.exp(-dt * 5);
      const dx = (x - this.#focus.x) * ease, dy = (y - this.#focus.y) * ease;
      this.#focus.x += dx;
      this.#focus.y += dy;
      this.#controls.target.x += dx;
      this.#controls.target.z -= dy;
      this.#camera.position.x += dx;
      this.#camera.position.z -= dy;

      const shadows = this.#floor.uniforms.shadows.value as THREE.Vector3[];
      shadows[0].set(x, y, 0.07 + Math.min(0.06, z * 0.35));
      let k = 1;
      for (const { prop, mesh } of this.#props) {
        if (k >= MAX_SHADOWS) break;
        const reach = prop.kind === "ball" ? prop.size[0] * 1.5 : prop.kind === "cone" ? 0.05 : prop.kind === "box" ? Math.max(prop.size[0], prop.size[1]) * 0.9 : 0;
        shadows[k++].set(mesh.position.x, mesh.position.y, reach);
      }
      for (; k < MAX_SHADOWS; k++) shadows[k].z = 0;
      (this.#floor.uniforms.focus.value as THREE.Vector2).set(this.#focus.x, this.#focus.y);
    }

    // Tracks fade as they age.
    if (this.#printCount) {
      const color = new THREE.Color();
      for (let i = 0; i < this.#printCount; i++) {
        this.#printAges[i] += dt;
        const fade = Math.min(1, this.#printAges[i] / 14);
        color.copy(PRINT).lerp(ICE, 0.25 + fade * 0.75);
        this.#prints.setColorAt(i, color);
      }
      if (this.#prints.instanceColor) this.#prints.instanceColor.needsUpdate = true;
    }

    this.#controls.update();
    this.#renderer.render(this.#scene, this.#camera);
  }
}
