// Terrain: the detail grid and the backdrop around it, each drawn with one draw call per pass.
// Each grid's heights, normals and cavity live in a float texture. One shared patch of
// PATCH x PATCH cells is drawn as many instances, each placed by the vertex shader. Before every
// pass, a quadtree over the grid picks the patches that pass needs: only those in its view, with
// finer patches near the camera and coarser ones (every 2nd, 4th, ... sample) further away.
// One material per grid so each has its own uHole (an xz rectangle not drawn; empty for the
// detail grid); the shared lighting uniforms in U stay shared.
import * as THREE from 'three';
import { U, beforeRenderHooks, passes, renderer, scene } from '../core/renderer';
import { params } from '../core/util';
import { BACK_DROP, geo, type Grid } from './data';
import NOISE from '../shaders/noise.glsl?raw';
import SKY_COMMON from '../shaders/sky_common.glsl?raw';
import terrainVert from '../shaders/terrain.vert?raw';
import terrainFrag from '../shaders/terrain.frag?raw';
import bakeTerrainFrag from '../shaders/terrain_bake.frag?raw';

// Rock and pebble photo textures (Poly Haven, CC0, 1k) for close-up ground, shared by every grid.
const loader = new THREE.TextureLoader();
function groundTexture(name: string, colour: boolean, onLoad: (t: THREE.Texture) => void) {
  const t = loader.load(`${import.meta.env.BASE_URL}textures/${name}`, onLoad);
  t.name = name.replace(/_(diff|nor_gl)_1k\.jpg$/, '');
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 8;
  t.colorSpace = colour ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  return t;
}
// ?rock= and ?peb= (or the debug panel) pick the textures. Mean linear colour of each; only the
// defaults are in git, the others are local test files in web/public/textures/.
const TEX_MEAN: Record<string, [number, number, number]> = {
  aerial_rocks_02: [0.169, 0.119, 0.049], dry_river_pebbles: [0.228, 0.160, 0.096], gray_rocks: [0.195, 0.171, 0.134],
  lichen_rock: [0.064, 0.049, 0.034], low_tide_rocks: [0.140, 0.107, 0.068], mossy_rock: [0.161, 0.154, 0.100],
  rock_3: [0.173, 0.121, 0.079], rocks_ground_06: [0.299, 0.241, 0.183], seaside_rock: [0.061, 0.052, 0.039]
};
// Brightness of a texture relative to the others at the same slider setting (1 if not listed).
const TEX_GAIN: Record<string, number> = { lichen_rock: 0.75 };
// Applied to the brightness target, so the texture and its faded distant colour darken together.
const gain = (name: string) => TEX_GAIN[name] ?? 1;
export const ROCK_TEXTURES = ['aerial_rocks_02', 'mossy_rock', 'rock_3', 'lichen_rock', 'seaside_rock'];
export const PEBBLE_TEXTURES = ['dry_river_pebbles', 'gray_rocks', 'low_tide_rocks', 'rocks_ground_06'];
const pick = (key: string, fallback: string) => { const v = params.get(key) || ''; return v in TEX_MEAN ? v : fallback; };
/** The ground textures in use and their brightness (linear albedo); the debug panel changes them. */
export const groundLook = {
  // Defaults: picked after testing on the shore (2 Nov 2026).
  rock: pick('rock', 'lichen_rock'), peb: pick('peb', 'gray_rocks'),
  rockLum: parseFloat(params.get('rocklum') || '') || 0.05, pebLum: parseFloat(params.get('peblum') || '') || 0.045
};
/** A 1-pixel texture: the given linear colour, or a flat normal when null. */
function standIn(linear: [number, number, number] | null) {
  const s = { r: 0.5, g: 0.5, b: 1 };
  if (linear) new THREE.Color().setRGB(...linear).getRGB(s, THREE.SRGBColorSpace);
  const t = new THREE.DataTexture(new Uint8Array([s.r * 255, s.g * 255, s.b * 255, 255]), 1, 1);
  t.colorSpace = linear ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.needsUpdate = true;
  return t;
}
// Stand-ins match the far look (each texture fades to its mean colour) until loadGroundTextures.
const GROUND_TEX = {
  tRock: { value: standIn(TEX_MEAN[groundLook.rock]) as THREE.Texture },
  tRockN: { value: standIn(null) as THREE.Texture },
  tPeb: { value: standIn(TEX_MEAN[groundLook.peb]) as THREE.Texture },
  tPebN: { value: standIn(null) as THREE.Texture },
  uRockMean: { value: new THREE.Vector3(...TEX_MEAN[groundLook.rock]) },
  uPebMean: { value: new THREE.Vector3(...TEX_MEAN[groundLook.peb]) },
  uRockLum: { value: groundLook.rockLum * gain(groundLook.rock) }, uPebLum: { value: groundLook.pebLum * gain(groundLook.peb) }
};
/** Load the groundLook textures that aren't in use yet; each replaces the old one once loaded. */
export function loadGroundTextures() {
  const swap = (col: 'tRock' | 'tPeb', nrm: 'tRockN' | 'tPebN', mean: 'uRockMean' | 'uPebMean', name: string) => {
    if (GROUND_TEX[col].value.name === name) return;
    const put = (key: 'tRock' | 'tPeb' | 'tRockN' | 'tPebN') => (t: THREE.Texture) => {
      GROUND_TEX[key].value.dispose();
      GROUND_TEX[key].value = t;
    };
    groundTexture(`${name}_diff_1k.jpg`, true, put(col));
    groundTexture(`${name}_nor_gl_1k.jpg`, false, put(nrm));
    GROUND_TEX[mean].value.set(...TEX_MEAN[name]);
  };
  swap('tRock', 'tRockN', 'uRockMean', groundLook.rock);
  swap('tPeb', 'tPebN', 'uPebMean', groundLook.peb);
}

/** Apply groundLook: swap textures if they changed, and write the choice into the address bar. */
export function applyGroundLook() {
  loadGroundTextures();
  GROUND_TEX.uRockLum.value = groundLook.rockLum * gain(groundLook.rock);
  GROUND_TEX.uPebLum.value = groundLook.pebLum * gain(groundLook.peb);
  const url = new URL(location.href);
  url.searchParams.set('rock', groundLook.rock); url.searchParams.set('peb', groundLook.peb);
  url.searchParams.set('rocklum', groundLook.rockLum.toFixed(3)); url.searchParams.set('peblum', groundLook.pebLum.toFixed(3));
  history.replaceState(null, '', url);
}

const PATCH = 32; // cells along a patch side
// A patch is split into four finer ones when the camera is closer than this many patch widths.
// Larger keeps fine detail further out (more triangles); ?lod= to try others.
const LOD_RANGE = Math.max(0.5, parseFloat(params.get('lod') || '') || 3);
const MAX_PATCHES = 4096;

// The shared patch: (size + 1)^2 vertices whose position is (column, row, 0), then the four edges
// again as skirt vertices (column, row, 1), joined to the edge by quads drawn from both sides.
export function patchShape(size: number) {
  const V = size + 1, pos: number[] = [], idx: number[] = [];
  for (let j = 0; j < V; j++) for (let i = 0; i < V; i++) pos.push(i, j, 0);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    const a = j * V + i, b = a + 1, c = a + V, d = c + 1;
    idx.push(a, c, b, c, d, b); // counter-clockwise seen from above
  }
  const side = [...Array(V).keys()];
  let v = V * V;
  for (const ring of [side, side.map(i => size * V + i), side.map(j => j * V), side.map(j => j * V + size)]) {
    const base = v;
    for (const top of ring) { pos.push(top % V, Math.floor(top / V), 1); v++; }
    for (let e = 0; e < ring.length - 1; e++) {
      const a = ring[e], b = ring[e + 1], c = base + e, d = base + e + 1;
      idx.push(a, c, b, c, d, b, a, b, c, c, b, d);
    }
  }
  return { position: new THREE.Float32BufferAttribute(pos, 3), index: new THREE.Uint16BufferAttribute(idx, 1), triangles: idx.length / 3 };
}
const shape = patchShape(PATCH);

/**
 * tTerrain for an MX x MZ height grid: height, normal x and z (y is rebuilt in the shader) and
 * cavity per sample. Computed on the GPU where float render targets exist (?terrainbake=cpu forces
 * the CPU), which also uploads a quarter of the data.
 */
function terrainTexture(mh: Float32Array, MX: number, MZ: number, step: number, cavScale: number): THREE.Texture {
  if (params.get('terrainbake') === 'cpu' || !renderer.extensions.has('EXT_color_buffer_float')) {
    return terrainTextureCpu(mh, MX, MZ, step, cavScale);
  }
  const heights = new THREE.DataTexture(mh, MX, MZ, THREE.RedFormat, THREE.FloatType);
  heights.minFilter = heights.magFilter = THREE.NearestFilter;
  heights.needsUpdate = true;
  const rt = new THREE.WebGLRenderTarget(MX, MZ, {
    type: THREE.FloatType, format: THREE.RGBAFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
    depthBuffer: false, generateMipmaps: false
  });
  BAKE.material.uniforms.tH.value = heights;
  BAKE.material.uniforms.uStep.value = step;
  BAKE.material.uniforms.uCav.value = cavScale;
  const prev = renderer.getRenderTarget();
  renderer.setRenderTarget(rt);
  renderer.render(BAKE.scene, BAKE.camera);
  renderer.setRenderTarget(prev);
  heights.dispose();
  return rt.texture;
}
const BAKE = (() => {
  const material = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: { tH: { value: null as THREE.Texture | null }, uStep: { value: 1 }, uCav: { value: 1 } },
    vertexShader: 'in vec3 position;\nvoid main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: bakeTerrainFrag, depthTest: false, depthWrite: false
  });
  // one triangle over the whole target
  const tri = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  const mesh = new THREE.Mesh(tri, material);
  mesh.frustumCulled = false;
  const scene = new THREE.Scene().add(mesh);
  return { material, scene, camera: new THREE.Camera() };
})();

function terrainTextureCpu(mh: Float32Array, MX: number, MZ: number, step: number, cavScale: number) {
  const tex = new Float32Array(MX * MZ * 4);
  for (let r = 0; r < MZ; r++) for (let c = 0; c < MX; c++) {
    const c0 = Math.max(c - 1, 0), c1 = Math.min(c + 1, MX - 1), r0 = Math.max(r - 1, 0), r1 = Math.min(r + 1, MZ - 1);
    const gx = (mh[r * MX + c1] - mh[r * MX + c0]) / ((c1 - c0) * step);
    const gz = (mh[r1 * MX + c] - mh[r0 * MX + c]) / ((r1 - r0) * step);
    const inv = 1 / Math.hypot(gx, 1, gz), k = r * MX + c;
    let s = 0, n = 0;
    for (let dr = -3; dr <= 3; dr += 3) for (let dc = -3; dc <= 3; dc += 3) {
      const rr = r + dr, cc = c + dc;
      if (rr >= 0 && rr < MZ && cc >= 0 && cc < MX && (dr || dc)) { s += mh[rr * MX + cc]; n++; }
    }
    tex[k * 4] = mh[k]; tex[k * 4 + 1] = -gx * inv; tex[k * 4 + 2] = -gz * inv;
    tex[k * 4 + 3] = Math.max(-1, Math.min(1, (s / n - mh[k]) / cavScale));
  }
  const map = new THREE.DataTexture(tex, MX, MZ, THREE.RGBAFormat, THREE.FloatType);
  map.minFilter = map.magFilter = THREE.NearestFilter;
  map.needsUpdate = true;
  return map;
}

/** The shared patch, drawn as up to MAX_PATCHES instances placed by aPatch; none to start with. */
function patchGeometry() {
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setIndex(shape.index);
  geometry.setAttribute('position', shape.position);
  const patches = new THREE.InstancedBufferAttribute(new Float32Array(MAX_PATCHES * 3), 3);
  patches.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('aPatch', patches);
  geometry.instanceCount = 0;
  return geometry;
}

function terrainMaterial(hole: THREE.Vector4, map: THREE.Texture, relief: number, grid: THREE.Vector3, last: THREE.Vector2) {
  return new THREE.ShaderMaterial({
    uniforms: {
      ...U, ...GROUND_TEX, uHole: { value: hole }, tTerrain: { value: map }, uRelief: { value: relief },
      uGrid: { value: grid }, uLast: { value: last }
    },
    vertexShader: terrainVert,
    fragmentShader: SKY_COMMON + NOISE + terrainFrag
  });
}

/** The ground's look (textures, fragment shader) over another vertex shader, such as the lidar tiles'. */
export function groundMaterial(vertexShader: string, uniforms: Record<string, THREE.IUniform>) {
  return new THREE.ShaderMaterial({
    uniforms: { ...U, ...GROUND_TEX, uHole: { value: new THREE.Vector4(1, 1, 0, 0) }, uRelief: { value: 0 }, ...uniforms },
    vertexShader,
    fragmentShader: SKY_COMMON + NOISE + terrainFrag
  });
}

/** 0 = the rectangle has no lidar, 1 = some, 2 = all of it: the 30 m ground skips what the lidar draws. */
let lidarCover: ((x0: number, z0: number, x1: number, z1: number) => number) | null = null;
export function setLidarCover(fn: typeof lidarCover) { lidarCover = fn; }

/** A terrain mesh with nothing to draw, so the terrain shader can compile before any data arrives. */
export function terrainStandIn() {
  const map = new THREE.DataTexture(new Float32Array(4), 1, 1, THREE.RGBAFormat, THREE.FloatType);
  map.needsUpdate = true;
  const mesh = new THREE.Mesh(patchGeometry(), terrainMaterial(new THREE.Vector4(1, 1, 0, 0), map, 0, new THREE.Vector3(0, 0, 1), new THREE.Vector2(1, 1)));
  mesh.frustumCulled = false;
  return mesh;
}

// Terrain for a grid, using every stride-th sample. heightAt(x, z, h) may adjust each sample;
// patches entirely inside hole are never drawn.
function terrainMesh(g: Grid, stride: number, hole: THREE.Vector4, heightAt: ((x: number, z: number, h: number) => number) | null, renderOrder: number, covered = false) {
  const SX = Math.floor((g.nx - 1) / stride), SZ = Math.floor((g.nz - 1) / stride);
  const step = stride * g.dx;
  const MX = SX + 1, MZ = SZ + 1;
  const mh = new Float32Array(MX * MZ);
  for (let r = 0; r < MZ; r++) for (let c = 0; c < MX; c++) {
    const h = g.h[(r * stride) * g.nx + c * stride];
    mh[r * MX + c] = heightAt ? heightAt(g.minX + c * step, g.minZ + r * step, h) : h;
  }
  // Cavity (local hollowness, which darkens gullies) is scaled to the demo's 37.5 m spacing.
  const map = terrainTexture(mh, MX, MZ, step, 25 * Math.max(1, step / 37.5));

  // Quadtree levels: a node at level L covers PATCH << L cells and is drawn with every (1 << L)-th
  // sample. Each level keeps its nodes' lowest and highest ground, for culling and distance.
  const levels: { nx: number; nz: number; lo: Float32Array; hi: Float32Array }[] = [];
  let nx = Math.ceil(SX / PATCH), nz = Math.ceil(SZ / PATCH);
  {
    const lo = new Float32Array(nx * nz).fill(Infinity), hi = new Float32Array(nx * nz).fill(-Infinity);
    for (let r = 0; r < MZ; r++) for (let c = 0; c < MX; c++) {
      const h = mh[r * MX + c];
      // A sample on a patch edge belongs to the patches on both sides.
      const iz1 = Math.min(Math.floor(r / PATCH), nz - 1), ix1 = Math.min(Math.floor(c / PATCH), nx - 1);
      for (let iz = Math.max(Math.ceil(r / PATCH) - 1, 0); iz <= iz1; iz++)
        for (let ix = Math.max(Math.ceil(c / PATCH) - 1, 0); ix <= ix1; ix++) {
          const k = iz * nx + ix;
          if (h < lo[k]) lo[k] = h;
          if (h > hi[k]) hi[k] = h;
        }
    }
    levels.push({ nx, nz, lo, hi });
  }
  while (nx > 1 || nz > 1) {
    const prev = levels[levels.length - 1];
    nx = Math.ceil(nx / 2); nz = Math.ceil(nz / 2);
    const lo = new Float32Array(nx * nz).fill(Infinity), hi = new Float32Array(nx * nz).fill(-Infinity);
    for (let iz = 0; iz < prev.nz; iz++) for (let ix = 0; ix < prev.nx; ix++) {
      const k = (iz >> 1) * nx + (ix >> 1), p = iz * prev.nx + ix;
      lo[k] = Math.min(lo[k], prev.lo[p]); hi[k] = Math.max(hi[k], prev.hi[p]);
    }
    levels.push({ nx, nz, lo, hi });
  }

  const geometry = patchGeometry();
  const patches = geometry.getAttribute('aPatch') as THREE.InstancedBufferAttribute;
  // Fake fine relief only on the coarse grids; the 2 m lidar has the real thing.
  const material = terrainMaterial(hole, map, g.dx >= 10 ? 1 : 0, new THREE.Vector3(g.minX, g.minZ, step), new THREE.Vector2(SX, SZ));
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false; // culled patch by patch below
  mesh.renderOrder = renderOrder;
  mesh.userData.triangles = SX * SZ * 2; // at full detail

  // Pick the patches for one pass.
  const frustum = new THREE.Frustum(), viewProj = new THREE.Matrix4(), box = new THREE.Box3();
  let count = 0, eye = new THREE.Vector3(), range = LOD_RANGE;
  const visit = (L: number, ix: number, iz: number) => {
    const lv = levels[L];
    if (ix >= lv.nx || iz >= lv.nz) return;
    const k = iz * lv.nx + ix, cells = PATCH << L, s = 1 << L, c0 = ix * cells, r0 = iz * cells;
    const x0 = g.minX + c0 * step, x1 = g.minX + Math.min(c0 + cells, SX) * step;
    const z0 = g.minZ + r0 * step, z1 = g.minZ + Math.min(r0 + cells, SZ) * step;
    if (hole.x < x0 && x1 < hole.z && hole.y < z0 && z1 < hole.w) return;
    const cov = covered && lidarCover ? lidarCover(x0, z0, x1, z1) : 0;
    if (cov === 2) return;
    // Wholly under water: the sea is opaque and flat at 0 m and the cameras stay above it (chase
    // 2.5 m, flyover 55 m), and the reflection discards terrain below the surface, so it never shows.
    if (lv.hi[k] < -1) return;
    box.min.set(x0, lv.lo[k] - 2 * s * step, z0); // down to the bottom of the skirts
    box.max.set(x1, lv.hi[k], z1);
    if (!frustum.intersectsBox(box)) return;
    if (L > 0 && (cov === 1 || box.distanceToPoint(eye) < range * cells * step)) {
      // Nearest child first, so the patches come out front to back: the GPU then skips shading
      // ground hidden behind ground it has already drawn.
      const half = cells / 2;
      const fx = eye.x < g.minX + (c0 + half) * step ? 0 : 1, fz = eye.z < g.minZ + (r0 + half) * step ? 0 : 1;
      visit(L - 1, 2 * ix + fx, 2 * iz + fz); visit(L - 1, 2 * ix + 1 - fx, 2 * iz + fz);
      visit(L - 1, 2 * ix + fx, 2 * iz + 1 - fz); visit(L - 1, 2 * ix + 1 - fx, 2 * iz + 1 - fz);
      return;
    }
    if (count === MAX_PATCHES) return;
    patches.array[count * 3] = c0; patches.array[count * 3 + 1] = r0; patches.array[count * 3 + 2] = s;
    count++;
  };
  beforeRenderHooks.push(cam => {
    if (!mesh.visible) return;
    viewProj.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    frustum.setFromProjectionMatrix(viewProj);
    eye = cam.position;
    // The reflection (uClip on) is drawn at a third of the resolution or less and blurred by the
    // waves, so it gets coarser patches.
    range = U.uClip.value > 0.5 ? LOD_RANGE / 2 : LOD_RANGE;
    count = 0;
    const top = levels.length - 1;
    for (let iz = 0; iz < levels[top].nz; iz++) for (let ix = 0; ix < levels[top].nx; ix++) visit(top, ix, iz);
    geometry.instanceCount = count;
    patches.clearUpdateRanges();
    patches.addUpdateRange(0, count * 3);
    patches.needsUpdate = true;
  });
  return { mesh, levels: levels.length, patchesDrawn: () => geometry.instanceCount };
}

// The detail grid's hole for the lidar window; empty until addLidarTerrain.
const lidarHole = new THREE.Vector4(1, 1, 0, 0);

/**
 * Draw the 2 m lidar window (geo.lidar) and cut a hole of its size in the 30 m ground. Its edges
 * follow the 30 m triangles (tools/spike_lidar.py), so the two meet without a step.
 */
export function addLidarTerrain() {
  const L = geo.lidar;
  if (!L) return;
  scene.add(terrainMesh(L, 1, new THREE.Vector4(1, 1, 0, 0), null, 0).mesh);
  lidarHole.set(L.minX, L.minZ, L.minX + (L.nx - 1) * L.dx, L.minZ + (L.nz - 1) * L.dx);
}

/** Build the detail and backdrop terrain for the loaded area. Returns a one-line summary. */
export function buildTerrain() {
  const g = geo.detail, BG = geo.backdrop;
  // Detail: ?stride=2 for a lighter mesh. sampleH keeps full resolution.
  const STRIDE = Math.max(1, parseInt(params.get('stride') || '', 10) || 1);
  const detail = terrainMesh(g, STRIDE, lidarHole, null, 1, true);
  scene.add(detail.mesh);
  // Backdrop: not drawn inside the detail area (inset by 300 m so the two overlap slightly), and
  // lowered a little under the detail so they never fight for the same pixels.
  const inset = 300;
  const hole = new THREE.Vector4(g.minX + inset, g.minZ + inset, geo.maxX - inset, geo.maxZ - inset);
  const inDetail = (x: number, z: number) => x >= g.minX - BG.dx && x <= geo.maxX + BG.dx && z >= g.minZ - BG.dx && z <= geo.maxZ + BG.dx;
  const backdrop = terrainMesh(BG, 1, hole, (x, z, h) => inDetail(x, z) ? h - BACK_DROP : h, 3);
  scene.add(backdrop.mesh);
  passes.backdrop = backdrop.mesh; passes.backdropHole = hole;
  return `detail ${g.nx} x ${g.nz} at ${g.dx} m, stride ${STRIDE}, ${detail.levels} levels; ` +
    `backdrop ${BG.nx} x ${BG.nz} at ${BG.dx} m, ${backdrop.levels} levels; patches of ${PATCH} cells (${shape.triangles} triangles), lod ${LOD_RANGE}`;
}
