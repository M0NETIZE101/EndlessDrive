/**
 * main.js — Endless Drive entry point.
 *
 * Boots the engine, loads the GLB assets, builds the procedural world
 * and runs the game loop. The main menu (styled after menudesign.webp)
 * overlays the live world — a demo autopilot drive plays behind it as
 * the "background art". URL params: ?seed=<n> &paint=<blue|green|orange|red>
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { CONFIG } from './config.js';
import { Engine } from './core/Engine.js';
import { Input } from './core/Input.js';
import { Music } from './core/Music.js';
import { World } from './world/World.js';
import { Snowfall } from './world/Snowfall.js';
import { Campervan } from './vehicle/Campervan.js';
import { CameraRig } from './vehicle/CameraRig.js';
import { HUD } from './ui/HUD.js';
import { Menu } from './ui/Menu.js';

const engine = new Engine();
const hud = new HUD();
const input = new Input();
const music = new Music();
const snowfall = new Snowfall(engine.scene);

// ---- asset loading ----
const manager = new THREE.LoadingManager();
const loader = new GLTFLoader(manager);
hud.setLoadProgress(0.02, `world seed ${CONFIG.seed} — loading models…`);

const [vanGltf, forestGltf, carsGltf, snowTreesGltf, buildingsGltf] = await Promise.all([
  loader.loadAsync('assets/models/campervan.glb'),
  loader.loadAsync('assets/models/forest.glb'),
  loader.loadAsync('assets/models/road_with_cars_cartoon_style.glb'),
  loader.loadAsync('assets/models/snow_trees.glb'),
  // demo city biome — optional asset: a missing file here must not break
  // the boot, so it loads separately with its own catch
  loader.loadAsync('assets/models/buildings.glb').catch((e) => {
    console.warn('[city] buildings.glb failed to load — city biome disabled:', e);
    return null;
  }),
]);

hud.setLoadProgress(0.35, 'growing the forest…');

// ---- world & vehicle ----
const world = new World(CONFIG.seed, engine.scene);
world.attachForest(forestGltf, snowTreesGltf);
world.attachCars(carsGltf, vanGltf);
if (buildingsGltf) world.attachCity(buildingsGltf, carsGltf);

hud.setLoadProgress(0.75, 'laying the road…');

const van = new Campervan(vanGltf, world, CONFIG.paint);
engine.scene.add(van.group);

const spawn = world.spawn();
van.place(spawn);

const cameraRig = new CameraRig(engine.camera, world);
cameraRig.update(0.016, van);

// ---- menu & settings ----
// mode: 'menu' (demo drive behind the menu) | 'play' | 'pause'
let mode = 'menu';
let autopilot = false;
let paused = false;
const fpsAcc = { frames: 0, t: 0, done: false };

function applySettings(s) {
  if (s.graphics !== 'auto') {
    // AUTO keeps the last resolved choice; explicit levels re-apply now
    fpsAcc.done = false;
    engine.setQuality(s.graphics);
  }
  engine.setShadows(s.shadows);
  music.setVolume(s.volume / 100);
  // traffic toggle — despawns/respawns cleanly (pools stay allocated)
  world.traffic?.setEnabled(!!s.traffic);
  // inverted steering — flips manual polarity once, inside the van
  van.invertSteer = !!s.invertSteer;
}

const menu = new Menu({
  onDrive(biome) {
    world.setSpawnBiome(biome); // re-lock the spawn area biome (recolors chunks)
    // the demo drove away from the spawn — reset to the start line
    van.place(world.spawn());
    van.resetToRoad();
    music.start(); // user gesture — unlock audio
    mode = 'play';
    autopilot = false;
    fpsAcc.done = false; // fresh fps sample for AUTO quality
    hud.toggleHelp(false);
  },
  onResume() {
    mode = 'play';
  },
  onSettings(s) {
    if (s.graphics === 'auto' && !fpsAcc.done) { /* wait for the sample */ }
    applySettings(s);
    if (mode === 'menu' && s.biome !== undefined) {
      // live demo recolours the spawn area with the picked biome
      world.setSpawnBiome(s.biome);
    }
  },
});

// startup settings (also applied via onSettings by the menu constructor)
applySettings(menu.settings);
world.setSpawnBiome(menu.settings.biome);

// pre-build the initial chunks before the first frame shows
world.update(van.position, van.roadIndex ?? 8);
hud.setLoadProgress(1, 'starting engine…');
hud.start();
menu.open('main');

document.addEventListener('visibilitychange', () => { paused = document.hidden; });

addEventListener('keydown', (e) => {
  if (e.code === 'Escape') {
    if (mode === 'play') { mode = 'pause'; menu.open('pause'); }
    else if (mode === 'pause') { menu.close(); mode = 'play'; }
  }
  if (mode !== 'play') return;
  if (e.code === 'KeyT') autopilot = !autopilot;
  if (e.code === 'KeyC') cameraRig.toggle();
  if (e.code === 'KeyR') van.resetToRoad();
  if (e.code === 'KeyH') hud.toggleHelp();
});

// ---- main loop ----
// atmosphere scratch: blended biome palette at the player (reused each frame)
const atmoTarget = {
  fog: new THREE.Color(),
  sky: new THREE.Color(),
  horizon: new THREE.Color(),
  fogNear: 0,
  fogFar: 0,
};
const demoInput = { steer: 0, throttle: 0, brake: 0, pressed: () => false };

engine.start((dt) => {
  if (paused || window.__DEBUG_PAUSE__) return;

  if (mode === 'menu') {
    // demo drive behind the menu = the menu's "background art"
    van.update(dt, demoInput, true);
  } else if (mode === 'play') {
    van.update(dt, input, autopilot);
  } // 'pause': frozen, world + render still run

  world.update(van.position, van.roadIndex ?? 8, dt);
  cameraRig.update(dt, van);
  engine.followFocus(van.position);
  hud.update(van, autopilot || mode === 'menu');

  // zone atmosphere: blend the biome palettes at the player position
  const bio = world.terrain.biomeAt(van.position.x, van.position.z);
  atmoTarget.fog.copy(bio.a.fog).lerp(bio.b.fog, bio.t);
  atmoTarget.sky.copy(bio.a.sky).lerp(bio.b.sky, bio.t);
  atmoTarget.horizon.copy(bio.a.horizon).lerp(bio.b.horizon, bio.t);
  atmoTarget.fogNear = bio.a.fogNear + (bio.b.fogNear - bio.a.fogNear) * bio.t;
  atmoTarget.fogFar = bio.a.fogFar + (bio.b.fogFar - bio.a.fogFar) * bio.t;
  engine.updateAtmosphere(atmoTarget, dt);

  // snow biome ambience: flakes + christmas music follow the snow weight.
  // L9: music only while actually playing — the menu demo drive stays
  // silent, and pause keeps fading whatever was on out.
  snowfall.update(dt, van.position, bio.snowW);
  music.update(bio.snowW, mode === 'play');
  hud.setSnow(bio.snowW);

  // AUTO graphics: resolve once from ~3 s of measured fps
  if (menu.settings.graphics === 'auto' && !fpsAcc.done && mode === 'play') {
    const level = engine.sampleFps(dt, fpsAcc);
    if (level) {
      engine.setQuality(level);
      console.log(`[settings] auto graphics → ${level} (${fpsAcc.fps.toFixed(0)} fps)`);
    }
  }

  engine.renderer.render(engine.scene, engine.camera);
});

// dev/debug hook (used by tests, harmless in production)
window.__game = { van, world, engine, cameraRig, menu, music, snowfall, autopilot: () => autopilot, mode: () => mode };
