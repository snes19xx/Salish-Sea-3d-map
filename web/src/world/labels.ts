// Place names over the 3D view (positions from pilot_height.json).
import * as THREE from 'three';
import { sail } from '../boat/sailing';
import { camera, stage } from '../core/renderer';
import { state } from '../core/state';
import { $, smooth } from '../core/util';
import { sampleH, type Label } from './data';

interface Placed {
  el: HTMLDivElement; pos: THREE.Vector3; max: number; seen: number; hid?: boolean;
  w?: number; h?: number; op?: string; tf?: string;
  fade?: number; x?: number; y?: number; show?: boolean; // this frame
}
let LABELS: Placed[] = [];
export const labelState = { on: true };

/** Builds the label elements, most important (seen from furthest) first. */
export function makeLabels(list: Label[]) {
  LABELS = [...list].sort((a, b) => b.max - a.max).map(({ name, kind, x, y, z, max, ele }) => {
    const el = document.createElement('div');
    el.className = kind === 'peak' ? 'lbl land peak' : 'lbl ' + kind;
    el.textContent = name;
    if (ele != null) {
      const span = document.createElement('span');
      span.className = 'ele';
      span.textContent = `${ele} m`;
      el.append(span);
    }
    $('#labels').appendChild(el);
    return { el, pos: new THREE.Vector3(x, y, z), max, seen: 1 };
  });
  // web fonts change the widths
  document.fonts.ready.then(() => { for (const L of LABELS) L.w = undefined; });
}

/** True when the ground rises above the sight line from the camera to p, d metres away. */
function behindGround(p: THREE.Vector3, d: number) {
  const c = camera.position, steps = Math.min(48, Math.ceil(d / 150));
  for (let i = 1; i < steps; i++) {
    const t = 0.97 * i / steps; // skip the label's own slope
    if (sampleH(c.x + (p.x - c.x) * t, c.z + (p.z - c.z) * t) > c.y + (p.y - c.y) * t + 5) return true;
  }
  return false;
}

// In Sail mode a place's name fades out as the boat arrives: gone within NEAR_BOAT[0] metres of
// the label's spot, full again beyond NEAR_BOAT[1].
const NEAR_BOAT = [800, 1600];
const CHECK_EVERY = 4; // frames between ground checks
const _v = new THREE.Vector3();
let frame = 0, last = performance.now();
export function updateLabels() {
  if (!labelState.on) return;
  const now = performance.now(), ease = 1 - Math.exp(-(now - last) / 120);
  last = now; frame++;
  const sailing = state.mode === 'sail', W = stage.clientWidth, H = stage.clientHeight;
  const wanted: Placed[] = [];
  LABELS.forEach((L, i) => {
    const d = L.pos.distanceTo(camera.position);
    _v.copy(L.pos).project(camera);
    const vis = _v.z < 1 && _v.z > -1 && Math.abs(_v.x) < 1.1 && Math.abs(_v.y) < 1.1 && d < L.max;
    if (vis && (frame + i) % CHECK_EVERY === 0) L.hid = behindGround(L.pos, d);
    const atBoat = sailing ? smooth(NEAR_BOAT[0], NEAR_BOAT[1], Math.hypot(L.pos.x - sail.x, L.pos.z - sail.z)) : 1;
    L.fade = vis ? smooth(L.max, L.max * 0.6, d) * smooth(150, 600, d) * atBoat : 0;
    L.x = (_v.x + 1) / 2 * W; L.y = (1 - _v.y) / 2 * H;
    L.show = false;
    if (L.fade > 0.05 && !L.hid) wanted.push(L);
  });

  // Overlapping names give way: clearer first, then those already shown (no flicker), then the
  // ones seen from further away.
  const rank = (L: Placed) => Math.round(L.fade! * 5) + (L.seen > 0.5 ? 2 : 0);
  wanted.sort((a, b) => rank(b) - rank(a) || b.max - a.max);
  const taken: number[][] = [];
  for (const L of wanted) {
    if (L.w === undefined) { L.w = L.el.offsetWidth; L.h = L.el.offsetHeight; }
    const box = [L.x! - L.w / 2 - 6, L.y! - L.h! - 3, L.x! + L.w / 2 + 6, L.y! + 3];
    if (taken.some(t => box[0] < t[2] && box[2] > t[0] && box[1] < t[3] && box[3] > t[1])) continue;
    taken.push(box);
    L.show = true;
  }

  for (const L of LABELS) {
    L.seen += ((L.show ? 1 : 0) - L.seen) * ease;
    const op = (L.fade! * L.seen).toFixed(2);
    if (op !== L.op) { L.op = op; L.el.style.opacity = op; }
    if (op === '0.00') continue;
    const tf = `translate(${L.x!.toFixed(1)}px, ${L.y!.toFixed(1)}px) translate(-50%, -100%)`;
    if (tf !== L.tf) { L.tf = tf; L.el.style.transform = tf; }
  }
}
