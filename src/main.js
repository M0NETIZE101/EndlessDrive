/**
 * main.js — Endless Drive entry point.
 *
 * Boots the engine, loads the GLB assets, builds the procedural world
 * and runs the game loop. The main menu overlays the live world — a demo
 * autopilot drive plays behind it as the "background art".
 *
 * Overlays: Esc menu/pause, R radio wheel (slow-mo, no pause), Garage
 * from the menu (live vehicle preview via the orbit camera).
 * URL params: ?seed=<n> &paint=<blue|green|orange|red> &city=1 (debug)
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { CONFIG } from './config.js';
import { Engine } from './core/Engine.js';
import { Input } from './core/Input.js';
import { Music } from './core/Music.js';
import { World } from './world/World.js';
import { Snowfall } from './world/Snowfall.js';
import { DeliveryQuest } from './world/DeliveryQuest.js';
import { Campervan } from './vehicle/Campervan.js';
import { CameraRig } from './vehicle/CameraRig.js';
import { HUD } from './ui/HUD.js';
import { Menu } from './ui/Menu.js';
import { RadioWheel } from './ui/RadioWheel.js';
import { Garage } from './ui/Garage.js';

const engine = new Engine();
const hud = new HUD();
const input = new Input();
const music = new Music();
const snowfall = new Snowfall(engine.scene);

// ---- asset loading ----
const manager = new THREE.LoadingManager();
const loader = new GLTFLoader(manager);
loader.setMeshoptDecoder(MeshoptDecoder); // city_pack.glb is meshopt-compressed
hud.setLoadProgress(0.02, `world seed ${CONFIG.seed} — loading models…`);

const [vanGltf, forestGltf, carsGltf, snowTreesGltf, buildingsGltf, cityPackGltf, muscleGltf, npcsGltf] = await Promise.all([
  loader.loadAsync('assets/models/campervan.glb'),
  loader.loadAsync('assets/models/forest.glb'),
  loader.loadAsync('assets/models/road_with_cars_cartoon_style.glb'),
  loader.loadAsync('assets/models/snow_trees.glb'),
  // demo city biome — optional assets: a missing file here must not break
  // the boot, so each loads separately with its own catch
  loader.loadAsync('assets/models/buildings.glb').catch((e) => {
    console.warn('[city] buildings.glb failed to load — city biome disabled:', e);
    return null;
  }),
  // meshopt-compressed kitbash pack (bld_A-D + tree, original scale)
  loader.loadAsync('assets/models/city_pack.glb').catch((e) => {
    console.warn('[city] city_pack.glb failed to load — pack buildings/trees disabled:', e);
    return null;
  }),
  // vehicles: muscle cars (traffic + parked + garage). carsGltf above now
  // only feeds City's streetlights/street strips.
  loader.loadAsync('assets/models/muscle_car_low_poly.glb').catch((e) => {
    console.warn('[cars] muscle_car_low_poly.glb failed to load — traffic/parked cars disabled:', e);
    return null;
  }),
  // NPC characters pack (walkers, drivers, roadside bystanders, quest cast)
  loader.loadAsync('assets/models/20_npc_characters_pack_-_lowpoly.glb').catch((e) => {
    console.warn('[npc] characters pack failed to load — procedural NPCs stay:', e);
    return null;
  }),
]);

hud.setLoadProgress(0.35, 'growing the forest…');

// ---- world & vehicle ----
const world = new World(CONFIG.seed, engine.scene);
world.attachForest(forestGltf, snowTreesGltf);
world.attachCars(muscleGltf, vanGltf, npcsGltf);
if (buildingsGltf) world.attachCity(buildingsGltf, carsGltf, cityPackGltf, npcsGltf);
world.attachDestination(); // fixed-layout destination city (exit + street grid)
// pizza delivery: 3 standing NPCs on the destination's pavements (chef + 2
// customers) — talk to the chef for a run, talk to the target to deliver
const quest = new DeliveryQuest(world);

hud.setLoadProgress(0.75, 'laying the road…');

// garage assets for live vehicle swaps (van paints + muscle car paints —
// the `carsGltf` slot now carries the muscle car GLB)
const garageAssets = { vanGltf, carsGltf: muscleGltf };

const van = new Campervan(vanGltf, world, CONFIG.paint);
engine.scene.add(van.group);
world.van = van; // traffic reads the player as a same-lane leader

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
// last graphics values actually pushed to the engine — applySettings skips
// redundant engine calls when the menu re-applies unchanged settings
const appliedGfx = { graphics: null, shadows: null };

// overlay state — any open overlay mutes mouse-look + releases pointer lock
const uiState = { garage: false, radio: false };
function uiOpen() {
  return menu.isOpen || uiState.garage || uiState.radio;
}
function syncUiFlags() {
  input.uiOpen = uiOpen();
  if (uiOpen()) input.releasePointer();
}

function applySettings(s) {
  if (s.graphics !== appliedGfx.graphics) {
    appliedGfx.graphics = s.graphics;
    if (s.graphics !== 'auto') {
      // AUTO keeps the last resolved choice; explicit levels re-apply now
      fpsAcc.done = false;
      engine.setQuality(s.graphics);
    }
  }
  if (s.shadows !== appliedGfx.shadows) {
    appliedGfx.shadows = s.shadows;
    engine.setShadows(s.shadows);
  }
  music.setVolume(s.volume / 100);
  // traffic toggle — despawns/respawns cleanly (pools stay allocated)
  world.traffic?.setEnabled(!!s.traffic);
  // traffic density — scales the target populations live (no reload)
  world.traffic?.setDensity(s.density);
  // inverted steering — flips manual polarity once, inside the van
  van.invertSteer = !!s.invertSteer;
}

const menu = new Menu({
  onDrive(biome) {
    world.setSpawnBiome(biome); // re-lock the spawn area biome (recolors chunks)
    // the demo drove away from the spawn — reset to the start line in the
    // selected vehicle (garage choice, rebuilt cleanly + grounded)
    van.setVehicle(menu.settings.vehicle, garageAssets);
    if (menu.settings.startAt === 'city' && world.destination?.built) {
      // start at the destination city's exit junction. The road is already
      // generated past the anchor (attachDestination grew it), so place +
      // track from there — resetToRoad() would snap back onto the HIGHWAY,
      // which is wrong at a city start, so it is skipped here
      const st = world.destination.entranceState();
      van.place(st);
      van.roadIndex = st.index; // road bookkeeping anchored at the junction
      world.update(van.position, van.roadIndex, 1 / 60); // pre-bake the zone
    } else {
      const spawn = world.spawn();
      van.place(spawn);
      van.roadIndex = spawn.index; // restart road tracking at the start line
      van.resetToRoad();
    }
    music.start(); // user gesture — unlock audio
    // restore the persisted station (OFF by default — christmas audio
    // plays ONLY when Winter FM is selected on the radio wheel)
    music.setStation(menu.settings.radioStation);
    mode = 'play';
    autopilot = false;
    fpsAcc.done = false; // fresh fps sample for AUTO quality
    hud.toggleHelp(false);
  },
  onResume() {
    mode = 'play';
    syncUiFlags(); // menu just closed — clear the ui-open mouse-look mute
  },
  onSettings(s) {
    applySettings(s);
    if (mode === 'menu' && s.biome !== undefined) {
      // live demo recolours the spawn area with the picked biome
      world.setSpawnBiome(s.biome);
    }
  },
  onOpenGarage() {
    menu.close();
    garage.open(menu.settings.vehicle);
    // live preview: orbit camera around the van (seeded behind the vehicle)
    cameraRig.mode = 1;
    cameraRig._seedOrbit();
    cameraRig._first = true;
  },
});

// ---- radio wheel (R) ----
const radio = new RadioWheel({
  onSelect(stationId) {
    music.setStation(stationId); // christmas audio ONLY via this path
    menu.setRadioStation(stationId);
  },
  onOpenChange(open) {
    uiState.radio = open;
    syncUiFlags();
  },
});
// preselect the saved station on the wheel (index 0 = RADIO OFF default)
radio._current = menu.settings.radioStation;
// ---- garage (vehicle selector) ----
const garage = new Garage({
  onPreview(id) {
    van.setVehicle(id, garageAssets); // live turntable preview
  },
  onSelect(id) {
    menu.setVehicle(id);
    van.setVehicle(id, garageAssets);
  },
  onOpenChange(open) {
    uiState.garage = open;
    // closing the Garage must always land back on a menu, never nowhere
    if (!open) menu.open(mode === 'pause' ? 'pause' : 'main');
    syncUiFlags(); // after menu.open so the flags see the reopened menu
  },
});

// startup settings (also applied via onSettings by the menu constructor)
applySettings(menu.settings);
world.setSpawnBiome(menu.settings.biome);
van.setVehicle(menu.settings.vehicle, garageAssets);

// pre-build the initial chunks before the first frame shows
world.update(van.position, van.roadIndex ?? 8, 1 / 60);
hud.setLoadProgress(1, 'starting engine…');
hud.start();
menu.open('main');

document.addEventListener('visibilitychange', () => { paused = document.hidden; });

// reset to road: inside the destination city the highway snap makes no
// sense — go to the city entrance instead and drop autopilot (it steers
// back toward the highway centreline). Outside the zone: unchanged.
function resetVanToRoad() {
  if (world.destination?.contains(van.position.x, van.position.z)) {
    van.place(world.destination.entranceState());
    autopilot = false;
    return;
  }
  van.resetToRoad();
}

// ---- touch quick buttons (same actions as their keyboard shortcuts) ----
const bindQuick = (id, fn) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('click', (e) => { e.preventDefault(); fn(); });
};
bindQuick('t-ap', () => { autopilot = !autopilot; if (autopilot) van.engageAutopilot(); });
bindQuick('t-cam', () => cameraRig.toggle());
bindQuick('t-radio', () => { if (mode === 'play') (radio.isOpen ? radio.confirm() : radio.open()); });
bindQuick('t-reset', () => resetVanToRoad());
bindQuick('t-menu', () => {
  if (uiState.radio) { radio.close(false); return; }
  if (mode === 'play') { mode = 'pause'; menu.open('pause'); }
  else if (mode === 'pause') { menu.close(); mode = 'play'; }
});

addEventListener('keydown', (e) => {
  if (e.code === 'Escape') {
    if (uiState.radio) { radio.close(false); return; }
    if (uiState.garage) { garage.close(); return; }
    if (mode === 'play') { mode = 'pause'; menu.open('pause'); syncUiFlags(); }
    else if (mode === 'pause') { menu.close(); mode = 'play'; syncUiFlags(); }
    return;
  }
  if (mode !== 'play') return;
  // R opens the radio wheel (plain R); Shift+R / Backspace reset to road
  if (e.code === 'KeyR' && !e.shiftKey && !e.repeat && !radio.isOpen) {
    radio.open();
    return;
  }
  if ((e.code === 'KeyR' && e.shiftKey) || e.code === 'Backspace') {
    e.preventDefault();
    resetVanToRoad();
    return;
  }
  if (e.code === 'KeyT') { autopilot = !autopilot; if (autopilot) van.engageAutopilot(); }
  if (e.code === 'KeyC') cameraRig.toggle();
  if (e.code === 'KeyH') hud.toggleHelp();
});
// releasing R confirms the wheel selection (GTA-style)
addEventListener('keyup', (e) => {
  if (e.code === 'KeyR' && radio.isOpen) radio.confirm();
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
// inputs while the radio wheel is up: coast straight (no look, no steer)
const radioInput = { steer: 0, throttle: 0.2, brake: 0, pressed: () => false };

engine.start((dt) => {
  if (paused || window.__DEBUG_PAUSE__) return;

  // radio open = gentle slow-mo (drive continues, no pause), look muted
  const simDt = radio.isOpen ? dt * CONFIG.radio.slowMo : dt;

  if (mode === 'menu') {
    // demo drive behind the menu = the menu's "background art"
    van.update(simDt, demoInput, true);
  } else if (mode === 'play') {
    // autopilot only knows the highway: drop it once the van is inside the
    // destination zone AND off the tarmac — the driver takes over there
    if (autopilot
        && world.destination?.contains(van.position.x, van.position.z)
        && (world.road.nearest(van.position.x, van.position.z, 20)?.dist ?? 99) > 8) {
      autopilot = false;
    }
    van.update(simDt, radio.isOpen ? radioInput : input, autopilot);
  } // 'pause': frozen, world + render still run

  // 'pause': dt 0 — the world (traffic, city, streaming) freezes but still
  // renders; the van itself doesn't step at all in this mode
  world.update(van.position, van.roadIndex ?? 8, mode === 'pause' ? 0 : simDt);
  cameraRig.update(dt, van, mode === 'play' ? input : null, uiOpen());
  engine.followFocus(van.position);
  hud.update(van, autopilot || mode === 'menu');
  // quest HUD/talk prompt only while playing (never behind the menu demo)
  if (mode === 'play') quest.update(van, input);

  // zone atmosphere: blend the biome palettes at the player position
  const bio = world.terrain.biomeAt(van.position.x, van.position.z);
  atmoTarget.fog.copy(bio.a.fog).lerp(bio.b.fog, bio.t);
  atmoTarget.sky.copy(bio.a.sky).lerp(bio.b.sky, bio.t);
  atmoTarget.horizon.copy(bio.a.horizon).lerp(bio.b.horizon, bio.t);
  atmoTarget.fogNear = bio.a.fogNear + (bio.b.fogNear - bio.a.fogNear) * bio.t;
  atmoTarget.fogFar = bio.a.fogFar + (bio.b.fogFar - bio.a.fogFar) * bio.t;
  engine.updateAtmosphere(atmoTarget, simDt);

  // snowfall still follows the biome — but NO auto music: the christmas
  // track plays strictly when Winter FM is tuned on the radio wheel
  snowfall.update(simDt, van.position, bio.snowW);
  music.update(dt, mode === 'play' && !paused);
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
window.__game = {
  van, world, engine, cameraRig, menu, music, snowfall, radio, garage,
  garageAssets, quest,
  autopilot: () => autopilot, mode: () => mode, uiOpen,
};
