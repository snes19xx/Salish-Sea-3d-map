import { createReadStream, cpSync, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { extname, relative, resolve, sep } from 'node:path';
import { defineConfig, type Connect, type Plugin } from 'vite';

// The app reads data that lives outside web/: the terrain and map data written by
// tools/export_pilot.py (pilot/data/<area>/) and the tree and boat models
// in blender/out/. In development they are served from where they are; a build copies them
// into dist/ under the same URLs. `--mode web` (npm run build:web, into dist-web/) is the published
// build: only the coast map, without the Float32 .bin files and the lidar tiles the app can't load yet.
const HERE = import.meta.dirname;
const ROOT = resolve(HERE, '..');
const MOUNTS: Record<string, string> = {
  '/data/': resolve(ROOT, 'pilot/data'),
  '/models/trees/': resolve(ROOT, 'blender/out/trees/models'),
  '/models/sailboat/': resolve(ROOT, 'blender/out/sailboat/models')
};
const TYPES: Record<string, string> = {
  '.json': 'application/json', '.bin': 'application/octet-stream', '.glb': 'model/gltf-binary'
};

const WEB_AREAS = ['coast'];
// The default ground textures (terrain.ts groundLook); the rest of public/textures/ are local tests.
const WEB_TEXTURES = ['lichen_rock', 'gray_rocks'];

/** Whether the web build ships a file under pilot/data (path relative to it). */
function webData(rel: string): boolean {
  const [area, sub] = rel.split(sep);
  if (!area) return true;
  if (!WEB_AREAS.includes(area)) return false;
  return sub !== 'lidar' && extname(rel) !== '.bin';
}

function projectData(mode: string): Plugin {
  let outDir = resolve(HERE, 'dist');
  const serve: Connect.NextHandleFunction = (req, res, next) => {
    const url = decodeURIComponent((req.url || '').split('?')[0]);
    for (const [prefix, dir] of Object.entries(MOUNTS)) {
      if (!url.startsWith(prefix)) continue;
      const file = resolve(dir, url.slice(prefix.length));
      if (!file.startsWith(dir + sep) || !existsSync(file) || !statSync(file).isFile()) break;
      res.setHeader('Content-Type', TYPES[extname(file)] || 'application/octet-stream');
      res.setHeader('Content-Length', statSync(file).size);
      createReadStream(file).pipe(res);
      return;
    }
    next();
  };
  return {
    name: 'project-data',
    configureServer(server) { server.middlewares.use(serve); },
    configResolved(config) { outDir = resolve(config.root, config.build.outDir); },
    closeBundle() {
      if (!existsSync(outDir)) return;
      for (const [prefix, dir] of Object.entries(MOUNTS)) {
        if (!existsSync(dir)) continue;
        const filter = mode === 'web' && prefix === '/data/' ? (src: string) => webData(relative(dir, src)) : undefined;
        cpSync(dir, resolve(outDir, prefix.slice(1)), { recursive: true, filter });
      }
      const textures = resolve(outDir, 'textures');
      if (mode === 'web' && existsSync(textures)) {
        for (const f of readdirSync(textures)) if (!WEB_TEXTURES.some(t => f.startsWith(t + '_'))) rmSync(resolve(textures, f));
      }
    }
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [projectData(mode)],
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
  preview: { host: '127.0.0.1', port: 4173, strictPort: true },
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 }
}));
