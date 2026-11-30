// Geography: the real heightmaps written by tools/export_pilot.py into pilot/data/<area>/.
// Metres, x east, -z north, origin set per area. Grids are row-major, row 0 = north (min z).
// The detail grid (30 m) is where you sail; the backdrop grid (100 m) shows the mountains around it.
import { lerp, params, smooth } from '../core/util';

export interface Grid { nx: number; nz: number; dx: number; minX: number; minZ: number; h: Float32Array }

export interface Label { name: string; kind: string; x: number; y: number; z: number; max: number; ele?: number }
export interface AreaMeta {
  area: string; title: string; coord: string; note: string;
  width: number; height: number; spacing: number; minX: number; minZ: number;
  backdrop: { width: number; height: number; spacing: number; minX: number; minZ: number };
  origin: { lon: number; lat: number; E0: number; N0: number };
  labels: Label[];
  flyover: [number, number, number][];
  boat: { x: number; z: number; hdg: number };
  wind: { from: number; kn: number };
  lakes?: { name: string | null; surface: number; rings: [number, number][][] }[];
  u16?: { height: { offset: number; scale: number }; backdrop: { offset: number; scale: number } };
  /** Named places the masthead can jump the boat to. */
  starts?: { name: string; x: number; z: number; hdg: number }[];
}

export const AREA = (params.get('area') || 'coast').replace(/[^a-z0-9_-]/gi, '');
export const DATA = `${import.meta.env.BASE_URL}data/${AREA}/`;
/** The 2 m lidar window is on by default where one exists; ?lidar=0 turns it off. */
export const LIDAR_ON = (AREA === 'howe' || AREA === 'coast') && params.get('lidar') !== '0';

const EDGE_BLEND = 900; // detail heights blend into the backdrop over this many metres at the grid edge
const BACK_FADE = 3000; // the backdrop's own outer edge sinks into the sea over this distance
export const BACK_DROP = 3; // backdrop sits this far below the detail where they overlap

/** The loaded area. `detail.h` is blended into the backdrop at its edge; `seabed` keeps the
 *  unblended heights for the water shader, so the sea colour stays right at the edge. */
export const geo = {
  detail: { nx: 2, nz: 2, dx: 30, minX: 0, minZ: 0, h: new Float32Array(4) } as Grid,
  maxX: 1, maxZ: 1,
  seabed: new Float32Array(4),
  mask: new Uint8Array(4), // 1 = built-up
  backdrop: { nx: 0, nz: 0, dx: 100, minX: 0, minZ: 0, h: new Float32Array(0) } as Grid, // empty until loaded
  // A 2 m lidar window around Horseshoe Bay (tools/spike_lidar.py), drawn over the 30 m ground.
  lidar: null as Grid | null,
  meta: null as AreaMeta | null
};

export function gridSample(g: Grid, x: number, z: number, outside: number) {
  const fx = (x - g.minX) / g.dx, fz = (z - g.minZ) / g.dx;
  if (fx < 0 || fz < 0 || fx >= g.nx - 1 || fz >= g.nz - 1) return outside;
  const ix = fx | 0, iz = fz | 0, tx = fx - ix, tz = fz - iz, i = iz * g.nx + ix, h = g.h;
  return (h[i] * (1 - tx) + h[i + 1] * tx) * (1 - tz) + (h[i + g.nx] * (1 - tx) + h[i + g.nx + 1] * tx) * tz;
}
let tileHeight: ((x: number, z: number) => number) | null = null;
/** Let sampleH ask the lidar tiles first (NaN where none is loaded). */
export function setTileHeight(fn: (x: number, z: number) => number) { tileHeight = fn; }

/** Ground height at (x, z): lidar, then the detail grid, the backdrop around it, -300 m beyond both. */
export function sampleH(x: number, z: number) {
  if (tileHeight) { const t = tileHeight(x, z); if (t === t) return t; }
  if (geo.lidar) { const l = gridSample(geo.lidar, x, z, NaN); if (l === l) return l; }
  const g = geo.detail;
  const fx = (x - g.minX) / g.dx, fz = (z - g.minZ) / g.dx;
  if (fx < 0 || fz < 0 || fx >= g.nx - 1 || fz >= g.nz - 1) return gridSample(geo.backdrop, x, z, -300);
  const ix = fx | 0, iz = fz | 0, tx = fx - ix, tz = fz - iz, i = iz * g.nx + ix, H = g.h, NX = g.nx;
  return (H[i] * (1 - tx) + H[i + 1] * tx) * (1 - tz) + (H[i + NX] * (1 - tx) + H[i + NX + 1] * tx) * tz;
}
export function isTown(x: number, z: number) {
  const g = geo.detail;
  const c = Math.round((x - g.minX) / g.dx), r = Math.round((z - g.minZ) / g.dx);
  return c >= 0 && r >= 0 && c < g.nx && r < g.nz && geo.mask[r * g.nx + c] === 1;
}

const get = (name: string) => fetch(DATA + name).then(r => {
  if (!r.ok) throw new Error(`${DATA}${name}: HTTP ${r.status}`);
  return r;
});
/** A file from the area's data folder, gunzipped. */
export const gunzip = (name: string) => get(name).then(r =>
  new Response(r.body!.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()).then(b => new Uint8Array(b));

// Requested as this module loads (main.ts imports it first), not after the renderer's set-up.
const firstFrameData = Promise.all([
  get('pilot_height.json').then(r => r.json() as Promise<AreaMeta>),
  gunzip('pilot_height.u16z'),
  gunzip('pilot_backdrop.u16z'),
  gunzip('pilot_mask.u8z')
]);

/** The grids the first frame needs: detail, backdrop, mask and the area's metadata. */
export async function loadData() {
  const [meta, hBuf, bBuf, MASK] = await firstFrameData;
  if (!meta.u16) throw new Error(`${DATA}pilot_height.json has no "u16" entry: re-run tools/export_pilot.py`);
  const NX = meta.width, NZ = meta.height, DX = meta.spacing;
  if (MASK.length !== NX * NZ) throw new Error(`mask size ${MASK.length}, expected ${NX * NZ}`);
  const H = fromU16z(hBuf, NX, NZ, meta.u16.height);
  const b = meta.backdrop;
  const BG: Grid = { nx: b.width, nz: b.height, dx: b.spacing, minX: b.minX, minZ: b.minZ, h: fromU16z(bBuf, b.width, b.height, meta.u16.backdrop) };
  // Sink the backdrop's outer edge into the sea so the world has no walls.
  for (let r = 0; r < BG.nz; r++) for (let c = 0; c < BG.nx; c++) {
    const d = Math.min(c, BG.nx - 1 - c, r, BG.nz - 1 - r) * BG.dx;
    if (d < BACK_FADE) { const i = r * BG.nx + c; BG.h[i] = lerp(-70, BG.h[i], smooth(0, BACK_FADE, d)); }
  }
  // Blend the detail edge into the backdrop so the two meshes meet without a step.
  const seabed = H.slice();
  for (let r = 0; r < NZ; r++) for (let c = 0; c < NX; c++) {
    const d = Math.min(c, NX - 1 - c, r, NZ - 1 - r) * DX;
    if (d < EDGE_BLEND) {
      const i = r * NX + c, bh = gridSample(BG, meta.minX + c * DX, meta.minZ + r * DX, H[i]);
      H[i] = lerp(bh, H[i], smooth(0, EDGE_BLEND, d));
    }
  }
  geo.detail = { nx: NX, nz: NZ, dx: DX, minX: meta.minX, minZ: meta.minZ, h: H };
  geo.maxX = meta.minX + (NX - 1) * DX; geo.maxZ = meta.minZ + (NZ - 1) * DX;
  geo.seabed = seabed; geo.mask = MASK; geo.backdrop = BG; geo.meta = meta;
}

/** The 2 m lidar window into geo.lidar, where the area has one; requested after loadData. */
export async function loadLidar() {
  if (!LIDAR_ON) return false;
  type LidarMeta = { width: number; height: number; spacing: number; minX: number; minZ: number; u16: U16 };
  const [lm, lb] = await Promise.all([get('pilot_lidar.json').then(r => r.json() as Promise<LidarMeta>), gunzip('pilot_lidar.u16z')]);
  geo.lidar = { nx: lm.width, nz: lm.height, dx: lm.spacing, minX: lm.minX, minZ: lm.minZ, h: fromU16z(lb, lm.width, lm.height, lm.u16) };
  return true;
}

export type U16 = { offset: number; scale: number };
/**
 * The steps of a gunzipped .u16z grid (tools/export_pilot.py write_u16z): low bytes, then high
 * bytes, of each step minus left + up - upper-left, mod 65536. Height = offset + step * scale.
 */
export function unpackU16z(bytes: Uint8Array, nx: number, nz: number) {
  const n = nx * nz;
  if (bytes.length !== 2 * n) throw new Error(`height grid has ${bytes.length} bytes, expected ${2 * n}`);
  const q = new Uint16Array(n);
  for (let r = 0, i = 0; r < nz; r++) {
    for (let c = 0; c < nx; c++, i++) {
      const p = r && c ? q[i - 1] + q[i - nx] - q[i - nx - 1] : c ? q[i - 1] : r ? q[i - nx] : 0;
      q[i] = (p + (bytes[i] | bytes[n + i] << 8)) & 0xffff;
    }
  }
  return q;
}
function fromU16z(bytes: Uint8Array, nx: number, nz: number, { offset, scale }: U16) {
  const q = unpackU16z(bytes, nx, nz), h = new Float32Array(q.length);
  for (let i = 0; i < q.length; i++) h[i] = offset + q[i] * scale;
  return h;
}
