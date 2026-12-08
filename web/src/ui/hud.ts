// Modes (Flyover / Sail), the instrument readings, the motor, and the area's title and notes.
import { chaseView } from '../boat/chase';
import { pointName, sail, wind } from '../boat/sailing';
import { look } from '../core/input';
import { stage } from '../core/renderer';
import { state, view, type Mode } from '../core/state';
import { $, angDiff, compass } from '../core/util';
import { currentRoute, hasPeaks, setRoute, type Route } from '../flyover/path';
import { sampleH, type AreaMeta } from '../world/data';
import { setAttr, setText } from './dom';
import { mapMark, sailTo, updateMap } from './map';

const coarse = matchMedia('(pointer: coarse)').matches;

export function setMode(m: Mode) {
  state.mode = m;
  $('#mode-fly').setAttribute('aria-pressed', String(m === 'fly'));
  $('#mode-sail').setAttribute('aria-pressed', String(m === 'sail'));
  $('#inst').hidden = false;
  $('#bigmap-hint').textContent = m === 'sail' ? 'Scroll to zoom, drag to move, click open water to sail there.' : 'Scroll to zoom, drag to move, click to fly there; T returns to the tour.';
  $('#rudder').hidden = !(m === 'sail' && coarse);
  $('#keys').hidden = m !== 'sail'; // only sailing keys need explaining
  stage.classList.toggle('sailing', m === 'sail');
  look.yaw = 0; look.pitch = 0;
  if (m === 'sail') look.dist = chaseView.dist;
  view.camInit = false;
}
$('#mode-fly').addEventListener('click', () => setMode('fly'));
// Flyover route: along the shore, or over the peaks.
export function showRoute() {
  $('#route-field').hidden = !hasPeaks();
  document.querySelectorAll<HTMLElement>('#route button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.route === currentRoute())));
}
document.querySelectorAll<HTMLElement>('#route button').forEach(b => b.addEventListener('click', () => {
  if (state.mode !== 'fly') setMode('fly');
  setRoute(b.dataset.route as Route);
  showRoute();
}));
$('#mode-sail').addEventListener('click', () => setMode('sail'));

let starts: NonNullable<AreaMeta['starts']> = [], startButtons: HTMLButtonElement[] = [], nearStart = -1;

function buildStarts(list: NonNullable<AreaMeta['starts']>) {
  starts = list;
  startButtons = list.map(s => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = s.name;
    b.title = `Sail from ${s.name}`;
    b.addEventListener('click', () => { sailTo(s.x, s.z); sail.hdg = s.hdg; });
    return b;
  });
  $('#areas').replaceChildren(...startButtons);
  $('#areas').hidden = !list.length;
}

/** Underline the start nearest (x, z). */
export function updateStarts(x: number, z: number) {
  let best = -1, bestD = Infinity;
  starts.forEach((s, i) => { const d = (s.x - x) ** 2 + (s.z - z) ** 2; if (d < bestD) { bestD = d; best = i; } });
  if (best === nearStart) return;
  startButtons[nearStart]?.removeAttribute('aria-current');
  startButtons[best]?.setAttribute('aria-current', 'location');
  nearStart = best;
}

export function toggleMotor() {
  sail.motor = !sail.motor;
  $('#rud-m').textContent = sail.motor ? 'Motor on' : 'Motor off';
}
$('#rud-m').addEventListener('click', () => toggleMotor());

/** The minimap (around the camera in Flyover), and in Sail mode heading, speed, wind, depth and
 *  point of sail. Runs after the camera has moved. */
export function updateInstruments() {
  const [mx, mz, mh] = mapMark();
  setAttr('#mapMark', 'transform', `rotate(${mh})`);
  updateMap(mx, mz);
  if (state.mode !== 'sail') return; // the readings are hidden
  const a = Math.abs(angDiff(sail.hdg, wind.from));
  const hdg = Math.round(sail.hdg) % 360;
  setText('#r-hdg', `${String(hdg).padStart(3, '0')}° ${compass(sail.hdg)}`);
  setText('#r-spd', `${Math.max(0, sail.kn).toFixed(1)} kn`);
  setText('#r-wind', `${wind.kn} kn ${compass(wind.from)}`);
  const dep = -sampleH(sail.x, sail.z);
  setText('#r-dep', dep >= 299 ? '300+ m' : `${Math.max(0, dep).toFixed(0)} m`);
  setText('#r-pos', sail.boost ? 'Boost' : sail.motor ? 'Under power' : pointName(a));
  setAttr('#windArrow', 'transform', `rotate(${wind.from.toFixed(0)})`);
}

/** The area's title, extent and data notes in the masthead and credits. */
export function showAreaInfo(meta: AreaMeta) {
  $('#b-title').textContent = meta.title;
  const span = (meta.coord.split('·')[1] || '').trim(); // place span after the dot
  if (span) $('#b-sub').textContent = `${span} on real elevation and seafloor data`;
  $('#b-note').textContent = meta.note;
  document.title = `${meta.title}, Sunshine Coast`;
  buildStarts(meta.starts ?? []);
  showRoute();
}
