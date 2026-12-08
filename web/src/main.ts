// Sunshine Coast 3D: start-up and the frame loop.
import './world/data'; // first: starts the downloads
import './style.css';
import { loadBoat, updateBoatShadow } from './boat/boat';
import { updateChase } from './boat/chase';
import { sail, setWind, updateSail } from './boat/sailing';
import { updateWake } from './boat/wake';
import { exposeDebugHook } from './core/debug';
import { beginFrameTiming, endFrameTiming, resetDynRes } from './core/dynres';
import { toggleGui, updateGui } from './core/gui';
import { GPU, onQualityChange, quality } from './core/quality';
import { U, camera, canvas, renderMain, resize, scene } from './core/renderer';
import { state } from './core/state';
import { $, params } from './core/util';
import { buildPath, flyBack, flyTo, groundAt, treesOff, updateFly } from './flyover/path';
import { wireControls } from './ui/controls';
import { setMode, showAreaInfo, toggleMotor, updateInstruments, updateStarts } from './ui/hud';
import { BIGMAP, loadMap, toggleBigMap, updateBigMap } from './ui/map';
import { AREA, DATA, geo, loadData, loadLidar } from './world/data';
import { makeLabels, updateLabels } from './world/labels';
import { dome, updateSky } from './world/sky';
import { addLidarTerrain, buildTerrain, loadGroundTextures, terrainStandIn } from './world/terrain';
import { applyForestQuality, buildForest, hideForest, resetForest, setTreeStyle, updateForest } from './world/trees';
import { buildLakes, lakeStandIn, renderReflection, setSeabed, setSeabedLidar, water } from './world/water';

function build() {
  const meta = geo.meta!;
  const summary = buildTerrain();
  setSeabed();
  buildLakes();
  buildForest();
  setTreeStyle(params.get('trees') || 'mixed'); // bakes in the background; trees appear when ready
  makeLabels(meta.labels);
  loadMap().catch(err => console.error('Could not draw the minimap', err)); // the map stays plain water without it
  buildPath(meta);
  sail.x = meta.boat.x; sail.z = meta.boat.z; sail.hdg = meta.boat.hdg;
  setWind(meta.wind.from, meta.wind.kn);
  showAreaInfo(meta);
  updateSky(); // again, now the star rotation can use the area's latitude and longitude
  setMode(state.mode);
  console.info(`${meta.area}: ${summary}; quality ${quality.name} (GPU: ${GPU || 'unknown'})`);
}

let last = performance.now(), elapsed = 0;
function frame(now: number) {
  const dt = Math.min(0.05, (now - last) / 1000); last = now; elapsed += dt;
  U.uTime.value = elapsed;
  updateSail(dt, elapsed);
  if (state.mode !== 'sail') updateFly(dt); else updateChase(dt);
  updateStarts(camera.position.x, camera.position.z);
  camera.updateMatrixWorld();
  updateInstruments();
  hideForest(state.mode !== 'sail' && treesOff());
  updateForest(camera.position);
  dome.position.copy(camera.position);
  water.position.set(camera.position.x, 0, camera.position.z);
  updateWake(dt);
  beginFrameTiming();
  renderReflection();
  updateBoatShadow(); // after the reflection, so its clipping plane doesn't cut the shadow map
  renderMain();
  endFrameTiming(now);
  updateLabels();
  updateBigMap();
  updateGui();
  requestAnimationFrame(frame);
}

// Key actions (the keys held for steering and boost are tracked in core/input.ts).
addEventListener('keydown', e => {
  if ((e.target as HTMLElement).tagName === 'INPUT') return;
  const k = e.key.toLowerCase();
  if (k === 'e' && state.mode === 'sail') toggleMotor();
  if (k === 'm' && !e.repeat) toggleBigMap();
  if (e.key === 'Escape' && BIGMAP.open) toggleBigMap(false);
  if (k === 't' && state.mode !== 'sail') flyBack();
  if (e.key === '`' && !e.repeat) toggleGui();
});

// In the air a click on the scene (not a drag) flies there.
let press: { x: number; y: number; t: number } | null = null;
canvas.addEventListener('pointerdown', e => { press = { x: e.clientX, y: e.clientY, t: performance.now() }; });
canvas.addEventListener('pointerup', e => {
  const p = press; press = null;
  if (!p || state.mode === 'sail' || Math.hypot(e.clientX - p.x, e.clientY - p.y) > 5 || performance.now() - p.t > 400) return;
  const r = canvas.getBoundingClientRect();
  const hit = groundAt((e.clientX - r.left) / r.width * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  if (hit) flyTo(hit[0], hit[1]);
});

const applyDetail = () => { U.uDetail.value = quality.detail ? 1 : 0; };
onQualityChange(() => { resetDynRes(false); resize(); applyDetail(); applyForestQuality(); });
applyDetail();
wireControls();
resize();
updateSky();
state.mode = (['peaks', 'fly', 'sail'] as const).find(m => m === params.get('mode')) ?? 'peaks';
setMode(state.mode);
if (params.has('debug')) exposeDebugHook();
if (params.has('gui')) toggleGui();

// Compile the shaders while the data downloads: one frame of the real passes, with stand-ins for
// the terrain and lakes, under the loader.
const standIns = [terrainStandIn(), lakeStandIn()];
scene.add(...standIns);
renderReflection();
renderMain();
scene.remove(...standIns);

/** What the first frame can do without: the boat, rock textures and the lidar window. */
function loadRest() {
  loadBoat();
  loadGroundTextures();
  loadLidar().then(found => {
    if (!found) return;
    addLidarTerrain();
    setSeabedLidar();
    resetForest(); // replant on the lidar ground
  }).catch(err => console.error('Could not load the lidar window', err));
}

loadData().then(() => {
  $('#load-msg').textContent = 'Shaping the coastline…';
  requestAnimationFrame(() => setTimeout(() => {
    try {
      build();
      $('#loader').classList.add('done');
      last = performance.now();
      resetDynRes(); // start its clock now, not during loading
      requestAnimationFrame(frame);
      // after the first frame is on screen
      requestAnimationFrame(() => requestAnimationFrame(loadRest));
    } catch (err) {
      $('#load-msg').textContent = 'This browser could not start WebGL 2. Try a current Chrome, Safari or Firefox.';
      console.error(err);
    }
  }, 30));
}).catch(err => {
  $('#load-msg').textContent = `Could not load ${DATA}pilot_height.*. Run tools/export_pilot.py ${AREA} first.`;
  console.error(err);
});
