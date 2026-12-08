// The flyover: a closed spline through the area's waypoints (pilot_height.json), lifted to clear
// the ground, and the title camera that flies along it looking ahead. A click on the chart leaves
// the loop: the camera flies to the spot and circles it until flyBack() returns it to the loop
// where it left off.
import * as THREE from 'three';
import { look } from '../core/input';
import { camera } from '../core/renderer';
import { view } from '../core/state';
import { lerp, smooth } from '../core/util';
import { sampleH } from '../world/data';

const PS = 3000;
let pathPts: THREE.Vector3[] = [];
const pathY = new Float32Array(PS + 1);
let pathLen = 1;
export const flyTuning = { speed: 78 }; // m/s along the path

export function buildPath(points: [number, number, number][]) {
  const curve = new THREE.CatmullRomCurve3(points.map(p => new THREE.Vector3(...p)), true, 'centripetal');
  pathPts = curve.getSpacedPoints(PS);
  pathLen = curve.getLength();
  // Height: at least 55 m over the ground, the highest need within 45 samples either side
  // (about 1 km on the 66 km Howe Sound loop), smoothed.
  const req = new Float32Array(PS + 1);
  for (let i = 0; i <= PS; i++) { const p = pathPts[i]; req[i] = Math.max(p.y, Math.max(sampleH(p.x, p.z), 0) + 55); }
  const mx = new Float32Array(PS + 1);
  for (let i = 0; i <= PS; i++) { let m = 0; for (let k = -45; k <= 45; k++) m = Math.max(m, req[(i + k + PS) % PS]); mx[i] = m; }
  for (let i = 0; i <= PS; i++) { let s = 0; for (let k = -30; k <= 30; k++) s += mx[(i + k + PS) % PS]; pathY[i] = s / 61; }
  fly.phase = 'tour';
}
function pathAt(u: number, out: THREE.Vector3) {
  u = ((u % 1) + 1) % 1;
  const f = u * PS, i = Math.floor(f), t = f - i, a = pathPts[i], b = pathPts[(i + 1) % PS];
  return out.set(lerp(a.x, b.x, t), lerp(pathY[i], pathY[(i + 1) % PS], t), lerp(a.z, b.z, t));
}

/* Off the loop. A flight is a cubic Bezier from the camera's position and direction of travel to
   an end point and direction, lifted where the ground needs it, flown with a cubic ease from the
   current speed to the end speed. */
const CIRCLE_R = 1100, CIRCLE_SPEED = 38; // m, m/s
const FN = 160; // flight samples
const fly = {
  phase: 'tour' as 'tour' | 'flight' | 'circle',
  next: 'circle' as 'circle' | 'tour',
  pts: Array.from({ length: FN + 1 }, () => new THREE.Vector3()), cum: new Float32Array(FN + 1),
  t: 0, dur: 1, m0: 0, m1: 0, look0: new THREE.Vector3(),
  cx: 0, cy: 0, cz: 0, h: 0, ang: 0, dir: 1
};
const vel = new THREE.Vector3(), prevPos = new THREE.Vector3();

function startFlight(end: THREE.Vector3, endDir: THREE.Vector3, endSpeed: number, next: 'circle' | 'tour') {
  const p0 = camera.position, v0 = vel.length();
  const d0 = v0 > 2 ? vel.clone().divideScalar(v0) : camera.getWorldDirection(new THREE.Vector3());
  d0.y = 0; d0.normalize();
  const k = Math.min(p0.distanceTo(end) / 3, 4000);
  const c1 = p0.clone().addScaledVector(d0, k), c2 = end.clone().addScaledVector(endDir, -k);
  c1.y = p0.y; c2.y = end.y;
  const P = fly.pts, need = new Float32Array(FN + 1);
  const b = new THREE.CubicBezierCurve3(p0.clone(), c1, c2, end.clone());
  for (let i = 0; i <= FN; i++) {
    b.getPoint(i / FN, P[i]);
    need[i] = Math.max(0, Math.max(sampleH(P[i].x, P[i].z), 0) + 90 - P[i].y);
  }
  // Lift: the largest need within 6 samples, smoothed, fading out at the two ends (both clear).
  const mx = need.map((_, i) => { let m = 0; for (let j = Math.max(0, i - 6); j <= Math.min(FN, i + 6); j++) m = Math.max(m, need[j]); return m; });
  for (let i = 0; i <= FN; i++) {
    let s = 0, n = 0;
    for (let j = Math.max(0, i - 6); j <= Math.min(FN, i + 6); j++) { s += mx[j]; n++; }
    P[i].y += (s / n) * Math.min(1, i / 8, (FN - i) / 8);
  }
  // Long flights climb: a hop of 20 km rises about 1 km more over its middle.
  const chord = p0.distanceTo(end), climb = Math.min(1500, chord * 0.05);
  for (let i = 0; i <= FN; i++) P[i].y += climb * Math.sin(Math.PI * i / FN) ** 2;
  fly.cum[0] = 0;
  for (let i = 1; i <= FN; i++) fly.cum[i] = fly.cum[i - 1] + P[i].distanceTo(P[i - 1]);
  const L = Math.max(1, fly.cum[FN]);
  fly.dur = Math.min(30, Math.max(5, 3 * Math.sqrt(L / 100)));
  // End slopes of the ease, as fractions of the flight per unit time; at most 2.5 keeps it monotonic.
  fly.m0 = Math.min(2.5, Math.min(v0, 300) * fly.dur / L);
  fly.m1 = Math.min(2.5, endSpeed * fly.dur / L);
  fly.look0.subVectors(camTarget, p0).normalize();
  fly.t = 0; fly.next = next; fly.phase = 'flight';
}
// Point at fraction f of the flight's length.
function flightAt(f: number, out: THREE.Vector3) {
  const C = fly.cum, s = Math.min(1, Math.max(0, f)) * C[FN];
  let lo = 0, hi = FN;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (C[m] <= s) lo = m; else hi = m; }
  const t = C[hi] > C[lo] ? (s - C[lo]) / (C[hi] - C[lo]) : 0;
  return out.lerpVectors(fly.pts[lo], fly.pts[hi], t);
}
function circlePos(ang: number, out: THREE.Vector3) {
  return out.set(fly.cx + Math.sin(ang) * CIRCLE_R, fly.h, fly.cz - Math.cos(ang) * CIRCLE_R);
}

/** Fly the camera to (x, z) and circle it. */
export function flyTo(x: number, z: number) {
  const g = Math.max(sampleH(x, z), 0);
  let ring = 0;
  for (let i = 0; i < 48; i++) {
    const a = i / 48 * Math.PI * 2;
    for (const r of [CIRCLE_R * 0.5, CIRCLE_R]) ring = Math.max(ring, sampleH(x + Math.sin(a) * r, z - Math.cos(a) * r));
  }
  Object.assign(fly, { cx: x, cy: g, cz: z, h: Math.max(g + CIRCLE_R * 0.45, ring + 120) });
  // Join the circle at its point nearest the camera, turning the way the camera is already heading.
  const p = camera.position;
  fly.ang = Math.atan2(p.x - x, -(p.z - z));
  const tangent = new THREE.Vector3(Math.cos(fly.ang), 0, Math.sin(fly.ang));
  const heading = vel.lengthSq() > 4 ? vel : camera.getWorldDirection(new THREE.Vector3());
  fly.dir = tangent.x * heading.x + tangent.z * heading.z >= 0 ? 1 : -1;
  startFlight(circlePos(fly.ang, new THREE.Vector3()), tangent.multiplyScalar(fly.dir), CIRCLE_SPEED, 'circle');
}

/** Back to the loop where it was left, arriving along it at the tour's speed. */
export function flyBack() {
  if (fly.phase === 'tour') return;
  const end = pathAt(view.flyU, new THREE.Vector3()), dir = pathAt(view.flyU + 50 / pathLen, new THREE.Vector3()).sub(end);
  dir.y = 0;
  startFlight(end, dir.normalize(), flyTuning.speed, 'tour');
}
export const offLoop = () => fly.phase !== 'tour';

const camTarget = new THREE.Vector3(), tmpA = new THREE.Vector3(), tmpB = new THREE.Vector3(), tmpC = new THREE.Vector3();
const goal = new THREE.Vector3(), loopPos = new THREE.Vector3();
const Y_AXIS = new THREE.Vector3(0, 1, 0);
// Where the tour camera stands and looks at loop position u.
function tourPose(u: number, pos: THREE.Vector3, want: THREE.Vector3) {
  pathAt(u, pos);
  pathAt(u + 260 / pathLen, want);
  tmpC.subVectors(want, pos).normalize();
  const yaw = Math.atan2(tmpC.x, -tmpC.z);
  const pitch = Math.asin(Math.max(-0.6, Math.min(0.4, tmpC.y))) - 0.07;
  want.set(pos.x + Math.sin(yaw) * Math.cos(pitch) * 300, pos.y + Math.sin(pitch) * 300, pos.z - Math.cos(yaw) * Math.cos(pitch) * 300);
}
// Only the camera motion is smoothed; drag applies on the next frame so the view follows the mouse
// without lag, and eases back to straight ahead when let go.
export function updateFly(dt: number) {
  prevPos.copy(camera.position);
  if (fly.phase === 'flight') {
    fly.t = Math.min(1, fly.t + dt / fly.dur);
    const u = fly.t, u2 = u * u, u3 = u2 * u;
    const f = (u3 - 2 * u2 + u) * fly.m0 + (-2 * u3 + 3 * u2) + (u3 - u2) * fly.m1; // cubic Hermite
    flightAt(f, tmpA);
    // From the view it had, turn to look along the flight, then to the spot (or the loop ahead).
    const ahead = flightAt(f + 0.01, tmpB).sub(tmpA).normalize();
    ahead.lerp(fly.look0, 1 - smooth(0, 0.25, u)).normalize();
    if (fly.next === 'circle') goal.set(fly.cx, fly.cy, fly.cz).sub(tmpA).normalize();
    else { tourPose(view.flyU, loopPos, goal); goal.sub(loopPos).normalize(); }
    const w = smooth(0.35, 1, u);
    const want = tmpB.copy(ahead).multiplyScalar(1 - w).addScaledVector(goal, w).normalize().multiplyScalar(300).add(tmpA);
    if (u >= 1) fly.phase = fly.next;
    aim(tmpA, want, dt, true);
  } else if (fly.phase === 'circle') {
    fly.ang += fly.dir * CIRCLE_SPEED / CIRCLE_R * dt;
    aim(circlePos(fly.ang, tmpA), tmpB.set(fly.cx, fly.cy, fly.cz), dt, true);
  } else {
    view.flyU = (view.flyU + dt * flyTuning.speed / pathLen) % 1;
    tourPose(view.flyU, tmpA, tmpB);
    aim(tmpA, tmpB, dt, false);
  }
  if (dt > 0) vel.subVectors(camera.position, prevPos).divideScalar(dt);
  if (vel.length() > 400) vel.set(0, 0, 0); // a jump, not motion
}
// Off the loop the camera moves fast, so the smoothed target is carried along with it; on the
// loop it stays put in the world.
function aim(pos: THREE.Vector3, want: THREE.Vector3, dt: number, carry: boolean) {
  if (!look.dragging) { look.yaw *= Math.exp(-dt * 0.6); look.pitch *= Math.exp(-dt * 0.6); }
  if (carry && view.camInit) camTarget.add(tmpC.subVectors(pos, camera.position));
  camera.position.copy(pos);
  if (!view.camInit) { camTarget.copy(want); view.camInit = true; }
  camTarget.lerp(want, 1 - Math.exp(-dt * 2.5));
  camera.lookAt(camTarget);
  camera.rotateOnWorldAxis(Y_AXIS, -look.yaw);
  camera.rotateX(look.pitch);
}
