// The airborne cameras. Flyover tours the shore loop (the area's waypoints, pilot_height.json);
// Peaks tours a loop built here from the labelled peaks until a flight key hands over the drone.
// A click on the chart or the scene flies to the spot: Flyover circles it until flyBack()
// returns to the loop, the drone carries on from there under your control.
import * as THREE from 'three';
import { keys, look } from '../core/input';
import { camera } from '../core/renderer';
import { state, view } from '../core/state';
import { lerp, smooth } from '../core/util';
import { sampleH, type AreaMeta } from '../world/data';

const PS = 3000;
interface Loop { pts: THREE.Vector3[]; y: Float32Array; len: number; speed: number; u: number }
export type Route = 'shore' | 'peaks';
const loops: Partial<Record<Route, Loop>> = {};
let route: Route = 'shore', loop: Loop = { pts: [], y: new Float32Array(PS + 1), len: 1, speed: 78, u: 0 };
export const flyTuning = { speed: 78 }; // m/s along the shore loop

// Height: at least clear m over the ground, the highest need within 45 samples either side (about
// 1 km on the 66 km Howe Sound loop), smoothed.
function makeLoop(points: [number, number, number][], clear: number, speed: number): Loop {
  const curve = new THREE.CatmullRomCurve3(points.map(p => new THREE.Vector3(...p)), true, 'centripetal');
  const pts = curve.getSpacedPoints(PS), y = new Float32Array(PS + 1);
  const req = new Float32Array(PS + 1);
  for (let i = 0; i <= PS; i++) { const p = pts[i]; req[i] = Math.max(p.y, Math.max(sampleH(p.x, p.z), 0) + clear); }
  const mx = new Float32Array(PS + 1);
  for (let i = 0; i <= PS; i++) { let m = 0; for (let k = -45; k <= 45; k++) m = Math.max(m, req[(i + k + PS) % PS]); mx[i] = m; }
  for (let i = 0; i <= PS; i++) { let s = 0; for (let k = -30; k <= 30; k++) s += mx[(i + k + PS) % PS]; y[i] = s / 61; }
  return { pts, y, len: curve.getLength(), speed, u: 0 };
}
// The peaks in a loop (nearest neighbour, then 2-opt), passing each 800 m to the inside of the loop
// at 200 m over the summit.
function peakPoints(labels: AreaMeta['labels']): [number, number, number][] | null {
  const P = labels.filter(l => l.kind === 'peak').map(l => [l.x, l.z, l.y] as [number, number, number]);
  if (P.length < 3) return null;
  const order = [0], left = new Set(P.keys()); left.delete(0);
  const d = (a: number, b: number) => Math.hypot(P[a][0] - P[b][0], P[a][1] - P[b][1]);
  while (left.size) {
    const last = order[order.length - 1];
    const next = [...left].reduce((b, i) => d(last, i) < d(last, b) ? i : b);
    order.push(next); left.delete(next);
  }
  for (let improved = true; improved;) {
    improved = false;
    for (let i = 0; i < order.length - 1; i++) for (let j = i + 2; j < order.length; j++) {
      const a = order[i], b = order[i + 1], c = order[j], e = order[(j + 1) % order.length];
      if (a === e) continue;
      if (d(a, c) + d(b, e) < d(a, b) + d(c, e) - 1) { order.splice(i + 1, j - i, ...order.slice(i + 1, j + 1).reverse()); improved = true; }
    }
  }
  const cx = P.reduce((s, p) => s + p[0], 0) / P.length, cz = P.reduce((s, p) => s + p[1], 0) / P.length;
  return order.map(i => {
    const [x, z, h] = P[i], r = Math.hypot(cx - x, cz - z) || 1, k = Math.min(800, r / 2) / r;
    return [x + (cx - x) * k, h + 200, z + (cz - z) * k];
  });
}
export function buildPath(meta: AreaMeta) {
  loops.shore = makeLoop(meta.flyover, 55, flyTuning.speed);
  const peaks = peakPoints(meta.labels);
  if (peaks) loops.peaks = makeLoop(peaks, 180, 140); else delete loops.peaks;
  route = state.mode === 'peaks' && loops.peaks ? 'peaks' : 'shore'; loop = loops[route]!;
  view.flyU = route === 'peaks' ? 0 : view.flyU;
  bounds = [meta.minX, meta.minZ, meta.minX + (meta.width - 1) * meta.spacing, meta.minZ + (meta.height - 1) * meta.spacing];
  fly.phase = 'tour';
}
const loopSpeed = () => route === 'shore' ? flyTuning.speed : loop.speed;
function pathAt(u: number, out: THREE.Vector3) {
  u = ((u % 1) + 1) % 1;
  const f = u * PS, i = Math.floor(f), t = f - i, a = loop.pts[i], b = loop.pts[(i + 1) % PS];
  return out.set(lerp(a.x, b.x, t), lerp(loop.y[i], loop.y[(i + 1) % PS], t), lerp(a.z, b.z, t));
}

/* Off the loop. A flight is a cubic Bezier from the camera's position and direction of travel to
   an end point and direction, lifted where the ground needs it, flown with a cubic ease from the
   current speed to the end speed. */
const CIRCLE_R = 1100, CIRCLE_SPEED = 38; // m, m/s
const FN = 160; // flight samples
const fly = {
  phase: 'tour' as 'tour' | 'flight' | 'circle' | 'drone',
  next: 'circle' as 'circle' | 'tour' | 'drone',
  pts: Array.from({ length: FN + 1 }, () => new THREE.Vector3()), cum: new Float32Array(FN + 1),
  t: 0, dur: 1, m0: 0, m1: 0, look0: new THREE.Vector3(),
  cx: 0, cy: 0, cz: 0, h: 0, ang: 0, dir: 1
};
const vel = new THREE.Vector3(), prevPos = new THREE.Vector3();

function startFlight(end: THREE.Vector3, endDir: THREE.Vector3, endSpeed: number, next: typeof fly.next) {
  const p0 = camera.position, v0 = vel.length();
  const d0 = v0 > 2 ? vel.clone().divideScalar(v0) : camera.getWorldDirection(new THREE.Vector3());
  d0.y = 0; d0.normalize();
  const k = Math.min(Math.max(p0.distanceTo(end) / 3, 500), 1500);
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
  fly.dur = Math.min(20, Math.max(4, 2.2 * Math.sqrt(L / 100)));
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

/** Fly the camera to (x, z): Flyover circles it, the drone flies on over it. */
export function flyTo(x: number, z: number) {
  if (state.mode === 'peaks') { droneTo(x, z); return; }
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
  if (fly.phase !== 'tour') rejoin();
}
// Where to join loop l from the camera's present course: a point in front, not too close, where
// the loop runs the way the camera is going.
function joinAhead(l: Loop) {
  const v = vel.lengthSq() > 4 ? vel : camera.getWorldDirection(new THREE.Vector3());
  const hl = Math.hypot(v.x, v.z) || 1, hx = v.x / hl, hz = v.z / hl, c = camera.position;
  let best = 0, bs = Infinity;
  for (let i = 0; i < PS; i += 5) {
    const p = l.pts[i], q = l.pts[(i + 5) % PS], dx = p.x - c.x, dz = p.z - c.z, d = Math.hypot(dx, dz) || 1;
    const tl = Math.hypot(q.x - p.x, q.z - p.z) || 1, along = ((q.x - p.x) * hx + (q.z - p.z) * hz) / tl;
    const front = (dx * hx + dz * hz) / d;
    const score = d * (1.6 - along) * (front > 0.3 ? 1 : 4) + Math.max(0, 1000 - d) * 3;
    if (score < bs) { bs = score; best = i; }
  }
  return best / PS;
}
function rejoin() {
  if (fly.phase === 'drone') view.flyU = joinAhead(loop);
  const end = pathAt(view.flyU, new THREE.Vector3()), dir = pathAt(view.flyU + 50 / loop.len, new THREE.Vector3()).sub(end);
  dir.y = 0;
  startFlight(end, dir.normalize(), loopSpeed(), 'tour');
}
/** Fly over to the other loop, joining it where it was left (the first time, or from the drone,
 *  somewhere ahead). */
export function setRoute(r: Route) {
  const to = loops[r];
  if (!to) return;
  if (r === route) { if (fly.phase === 'drone' && r === 'shore') rejoin(); return; }
  loop.u = view.flyU;
  if (!to.u) to.u = joinAhead(to);
  route = r; loop = to; view.flyU = to.u;
  rejoin();
}
/** Trees are off while the camera is high or fast enough to outrun them: on flights, circling, on
 *  the peaks loop, and when the drone is boosting or well above the ground around it. A change
 *  holds for at least 4 s, so crossing ridges and valleys doesn't flicker them. */
export function treesOff() {
  if (fly.phase !== 'drone') return fly.phase !== 'tour' || route === 'peaks';
  const p = drone.pos, now = performance.now();
  if (now - drone.lowAt < 4000) return !drone.low;
  let top = Math.max(sampleH(p.x, p.z), 0);
  for (let i = 0; i < 8; i++) { const a = i / 8 * Math.PI * 2; top = Math.max(top, sampleH(p.x + Math.sin(a) * 1000, p.z - Math.cos(a) * 1000)); }
  const clear = p.y - top;
  const low = drone.low ? clear < 700 && drone.speed < 220 : clear < 400 && drone.speed < 180;
  if (low !== drone.low) { drone.low = low; drone.lowAt = now; }
  return !drone.low;
}

/* The drone. It always flies forward; A/D (or the arrows) turn, W/S climb and dive, B boosts. It
   keeps 30 m over the ground, climbing early for rising ground ahead, and turns back near the
   edge of the map. */
const DRONE = { cruise: 80, boost: 400, boostMax: 2500, climb: 45, turn: 0.7, floor: 30, ceiling: 4000 };
const drone = { pos: new THREE.Vector3(), hdg: 0, speed: 80, vy: 0, roll: 0, low: false, lowAt: 0 };
let bounds: [number, number, number, number] = [0, 0, 0, 0];
const droneInput = () => ({
  steer: (keys.d || keys.arrowright ? 1 : 0) - (keys.a || keys.arrowleft ? 1 : 0),
  climb: (keys.w || keys.arrowup ? 1 : 0) - (keys.s || keys.arrowdown ? 1 : 0),
  boost: !!keys.b
});
const flightKey = () => { const k = droneInput(); return k.steer !== 0 || k.climb !== 0; };
// B held: 0 to 1, eased. It speeds up the tours and flights too, without taking the controls.
let boost = 0;
// Take the controls from wherever the camera is, keeping its motion.
function takeOver() {
  const v = vel.lengthSq() > 4 ? vel : camera.getWorldDirection(new THREE.Vector3());
  drone.pos.copy(camera.position);
  drone.hdg = Math.atan2(v.x, -v.z);
  drone.speed = Math.min(DRONE.boostMax, Math.max(DRONE.cruise, Math.hypot(vel.x, vel.z)));
  drone.vy = Math.max(-DRONE.climb, Math.min(DRONE.climb, vel.y));
  fly.phase = 'drone';
}
// Autopilot to 200 m over the spot, arriving level and at cruise speed.
function droneTo(x: number, z: number) {
  let top = 0;
  for (let i = 0; i < 16; i++) { const a = i / 16 * Math.PI * 2; top = Math.max(top, sampleH(x + Math.sin(a) * 400, z - Math.cos(a) * 400)); }
  const end = new THREE.Vector3(x, Math.max(top, sampleH(x, z), 0) + 200, z);
  const dir = new THREE.Vector3(x - camera.position.x, 0, z - camera.position.z).normalize();
  // Look over the spot to the ground 1.5 km beyond it.
  Object.assign(fly, { cx: x + dir.x * 1500, cy: Math.max(sampleH(x + dir.x * 1500, z + dir.z * 1500), 0), cz: z + dir.z * 1500 });
  startFlight(end, dir, DRONE.cruise, 'drone');
}
function updateDrone(dt: number) {
  const k = droneInput(), d = drone, p = d.pos;
  d.hdg += k.steer * DRONE.turn * dt;
  // Near the edge, turn towards the middle of the map.
  const [x0, z0, x1, z1] = bounds, m = 1500;
  if (p.x < x0 + m || p.x > x1 - m || p.z < z0 + m || p.z > z1 - m) {
    const toMid = Math.atan2((x0 + x1) / 2 - p.x, -((z0 + z1) / 2 - p.z));
    const off = Math.atan2(Math.sin(toMid - d.hdg), Math.cos(toMid - d.hdg));
    d.hdg += Math.max(-1, Math.min(1, off)) * 0.8 * dt;
  }
  // Speed feels like speed over height, so boost scales with the height over the ground.
  const top = Math.min(DRONE.boostMax, Math.max(DRONE.boost, (p.y - Math.max(sampleH(p.x, p.z), 0)) * 1.2));
  d.speed = lerp(d.speed, lerp(DRONE.cruise, top, boost), 1 - Math.exp(-dt * 3));
  const sx = Math.sin(d.hdg), sz = -Math.cos(d.hdg);
  let ahead = 0;
  for (const f of [0, 0.5, 1, 2, 3]) ahead = Math.max(ahead, sampleH(p.x + sx * d.speed * f, p.z + sz * d.speed * f));
  const floor = Math.max(ahead, 0) + DRONE.floor;
  let vyT = k.climb * DRONE.climb * (k.boost ? 1.6 : 1);
  if (p.y < floor + 60) vyT = Math.max(vyT, (floor + 60 - p.y) * 1.2);
  d.vy = lerp(d.vy, vyT, 1 - Math.exp(-dt * 2));
  p.x += sx * d.speed * dt; p.z += sz * d.speed * dt; p.y += d.vy * dt;
  const ground = Math.max(sampleH(p.x, p.z), 0) + DRONE.floor;
  if (p.y < ground) { p.y = ground; d.vy = Math.max(d.vy, 0); }
  p.y = Math.min(p.y, DRONE.ceiling);
  d.roll = lerp(d.roll, -k.steer * 0.22, 1 - Math.exp(-dt * 3));
  const pitch = Math.atan2(d.vy, d.speed) * 0.8 - 0.1;
  const want = tmpB.set(p.x + sx * Math.cos(pitch) * 300, p.y + Math.sin(pitch) * 300, p.z + sz * Math.cos(pitch) * 300);
  aim(tmpA.copy(p), want, dt, true, d.roll);
}
export const offLoop = () => fly.phase !== 'tour';
export const flyPhase = () => fly.phase;

/** The ground (or water) under screen point (nx, ny) in -1..1, stepping along the view ray;
 *  null if the ray leaves the map without meeting it. */
export function groundAt(nx: number, ny: number): [number, number] | null {
  const ray = new THREE.Raycaster();
  ray.setFromCamera(new THREE.Vector2(nx, ny), camera);
  const o = ray.ray.origin, d = ray.ray.direction, p = new THREE.Vector3();
  let prev = 0;
  for (let t = 5; t < 60000; t += Math.max(5, t * 0.01)) {
    p.copy(o).addScaledVector(d, t);
    if (p.y < Math.max(sampleH(p.x, p.z), 0)) {
      // Halve back to the crossing.
      let a = prev, b = t;
      for (let i = 0; i < 12; i++) { const m = (a + b) / 2; p.copy(o).addScaledVector(d, m); if (p.y < Math.max(sampleH(p.x, p.z), 0)) b = m; else a = m; }
      return [p.x, p.z];
    }
    prev = t;
  }
  return null;
}

const camTarget = new THREE.Vector3(), tmpA = new THREE.Vector3(), tmpB = new THREE.Vector3(), tmpC = new THREE.Vector3();
const goal = new THREE.Vector3(), loopPos = new THREE.Vector3();
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const lookS = { yaw: 0, pitch: 0 }; // the drag offset as applied
// Where the tour camera stands and looks at loop position u.
function tourPose(u: number, pos: THREE.Vector3, want: THREE.Vector3) {
  pathAt(u, pos);
  pathAt(u + 260 / loop.len, want);
  tmpC.subVectors(want, pos).normalize();
  const yaw = Math.atan2(tmpC.x, -tmpC.z);
  const pitch = Math.asin(Math.max(-0.6, Math.min(0.4, tmpC.y))) - 0.07;
  want.set(pos.x + Math.sin(yaw) * Math.cos(pitch) * 300, pos.y + Math.sin(pitch) * 300, pos.z - Math.cos(yaw) * Math.cos(pitch) * 300);
}
// The drag eases back to straight ahead when let go.
export function updateFly(dt: number) {
  prevPos.copy(camera.position);
  boost = lerp(boost, keys.b ? 1 : 0, 1 - Math.exp(-dt * (keys.b ? 4 : 2)));
  if (state.mode === 'peaks' && fly.phase !== 'drone' && flightKey()) takeOver();
  if (fly.phase === 'drone') updateDrone(dt);
  else if (fly.phase === 'flight') {
    fly.t = Math.min(1, fly.t + dt * (1 + boost) / fly.dur);
    const u = fly.t, u2 = u * u, u3 = u2 * u;
    const f = (u3 - 2 * u2 + u) * fly.m0 + (-2 * u3 + 3 * u2) + (u3 - u2) * fly.m1; // cubic Hermite
    flightAt(f, tmpA);
    // From the view it had, turn to the spot within about a second; back to the loop, look along
    // the flight and turn to the loop ahead over the second half.
    const ahead = flightAt(f + 0.01, tmpB).sub(tmpA).normalize();
    // At most about 25 degrees up or down, even where the flight is mostly a climb.
    const h = Math.hypot(ahead.x, ahead.z);
    if (h < 0.9) {
      if (h > 1e-3) { ahead.x *= 0.9 / h; ahead.z *= 0.9 / h; } else { ahead.x = fly.look0.x; ahead.z = fly.look0.z; }
      ahead.y = Math.sign(ahead.y) * 0.42;
      ahead.normalize();
    }
    ahead.lerp(fly.look0, 1 - smooth(0, 0.25, u)).normalize();
    if (fly.next !== 'tour') goal.set(fly.cx, fly.cy, fly.cz).sub(tmpA).normalize();
    else { tourPose(view.flyU, loopPos, goal); goal.sub(loopPos).normalize(); }
    const w = fly.next !== 'tour' ? smooth(0, Math.min(0.3, 1.2 / fly.dur), u) : smooth(0.35, 1, u);
    const want = tmpB.copy(ahead).multiplyScalar(1 - w).addScaledVector(goal, w).normalize().multiplyScalar(300).add(tmpA);
    aim(tmpA, want, dt, true);
    if (u >= 1) { if (fly.next === 'drone') takeOver(); else fly.phase = fly.next; }
  } else if (fly.phase === 'circle') {
    fly.ang += fly.dir * CIRCLE_SPEED / CIRCLE_R * dt;
    aim(circlePos(fly.ang, tmpA), tmpB.set(fly.cx, fly.cy, fly.cz), dt, true);
  } else {
    view.flyU = (view.flyU + dt * loopSpeed() * (1 + 4 * boost) / loop.len) % 1;
    tourPose(view.flyU, tmpA, tmpB);
    aim(tmpA, tmpB, dt, false);
  }
  if (dt > 0) vel.subVectors(camera.position, prevPos).divideScalar(dt);
  if (vel.length() > 400) vel.set(0, 0, 0); // a jump, not motion
}
// Off the loop the camera moves fast, so the smoothed target is carried along with it; on the
// loop it stays put in the world.
function aim(pos: THREE.Vector3, want: THREE.Vector3, dt: number, carry: boolean, roll = 0) {
  if (!look.dragging) { look.yaw *= Math.exp(-dt * 0.6); look.pitch *= Math.exp(-dt * 0.6); }
  if (carry && view.camInit) camTarget.add(tmpC.subVectors(pos, camera.position));
  camera.position.copy(pos);
  if (!view.camInit) { camTarget.copy(want); view.camInit = true; }
  camTarget.lerp(want, 1 - Math.exp(-dt * 2.5));
  camera.lookAt(camTarget);
  // Mouse moves don't arrive in step with frames; easing the drag over ~50 ms evens it out.
  const k = 1 - Math.exp(-dt * 20);
  lookS.yaw += (look.yaw - lookS.yaw) * k; lookS.pitch += (look.pitch - lookS.pitch) * k;
  camera.rotateOnWorldAxis(Y_AXIS, -lookS.yaw);
  camera.rotateX(lookS.pitch);
  if (roll) camera.rotateZ(roll);
}
