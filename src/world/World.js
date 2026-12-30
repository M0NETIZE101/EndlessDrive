/**
 * World.js — owns road + terrain + forest + landmarks + traffic + city
 * and exposes shared queries.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { Road } from './Road.js';
import { Terrain } from './Terrain.js';
import { Forest } from './Forest.js';
import { Landmarks } from './Landmarks.js';
import { RoadsideCars } from './RoadsideCars.js';
import { Traffic } from './Traffic.js';
import { City } from './City.js';
import { DestinationCity } from './DestinationCity.js';

export class World {
  constructor(seed, scene) {
    this.seed = seed;
    this.scene = scene;

    this.road = new Road(seed);
    this.road.attach(scene);
    this.terrain = new Terrain(this);
    // road growth can arrive after a chunk baked (hairpins: euclidean
    // chunk range vs arc-based road growth) — let terrain drop stale chunks
    this.road.onPointGrown = (p, s) => this.terrain.invalidateForRoadPoint(p.x, p.z, s);
    this.landmarks = new Landmarks(this);
    this.landmarks.attach(scene);
  }

  attachForest(forestGltf, snowTreesGltf) {
    this.forest = new Forest(forestGltf, this);
    this.forest.attachSnowTrees(snowTreesGltf); // rebuilds pools — before attach()
    this.forest.attach(this.scene);
  }

  /**
   * Parked cars + moving traffic, all from muscle_car_low_poly.glb (plus
   * campervan paint variants + NPC drivers from the characters pack).
   */
  attachCars(muscleGltf, vansGltf = null, npcsGltf = null) {
    this.roadsideCars = new RoadsideCars(muscleGltf, this, npcsGltf);
    this.roadsideCars.attach(this.scene);
    // moving traffic: muscle cars (articulated wheels + drivers) +
    // campervan paint variants — extraction logs if either asset is missing
    this.traffic = new Traffic(muscleGltf, this, vansGltf, npcsGltf);
    this.traffic.attach(this.scene);
  }

  /**
   * Demo city biome (buildings.glb + optional city_pack.glb kitbash
   * buildings + streetlights/NPCs). Assets are optional; City logs and
   * degrades per-missing-piece.
   */
  attachCity(buildingsGltf, carsGltf, cityPackGltf, npcsGltf = null) {
    this.city = new City(buildingsGltf, carsGltf, cityPackGltf, this, npcsGltf);
    this.city.attach(this.scene);
  }

  /**
   * Fixed-layout destination city (exit road + street grid off the
   * highway). Built AFTER attachCity so it can reuse City's extracted
   * building prototypes; the anchor scan grows the road past the scan
   * range, so the highway exists that far before the first drive.
   */
  attachDestination() {
    this.destination = new DestinationCity(this);
    if (this.destination.build()) this.destination.attach(this.scene);
    else this.destination = null;
  }

  /**
   * City biome weight at a position: 0 = normal wilderness, 1 = inside a
   * city zone. Single source of truth is Terrain.biomeAt — it owns the
   * sparse field, the ?city=1 debug override AND the spawn-bias the menu's
   * "Start biome → City" selection sets, so palette and prop placement can
   * never disagree.
   */
  cityWeightAt(x, z) {
    return this.terrain.biomeAt(x, z).cityW;
  }

  /**
   * Lock the biome around the spawn point to the menu's choice (fades out
   * over spawnBiomeRadius). Chunks already baked near the spawn rebuild so
   * the ground recolours with the chosen palette. 'city' is special: it is
   * not in the biome ring — instead a spawn-city bias forces city weight
   * near the spawn (fading out over CONFIG.city.spawnRadius).
   */
  setSpawnBiome(name) {
    // only a real biome change does anything — re-applying the same choice
    // must not re-invalidate chunks or wipe the already-planted streets
    if (name === this._spawnBiomeName) return;
    this._spawnBiomeName = name;
    if (name === 'city') {
      const s = this.spawn();
      this.spawnCityBias = { x: s.position.x, z: s.position.z };
      this.spawnBiomeBias = undefined;
      this.terrain.invalidateRadius(s.position.x, s.position.z, CONFIG.city.spawnRadius);
      this.city?.reset();
      this.forest?.reset();
      return;
    }
    this.spawnCityBias = undefined;
    if (!CONFIG.biomes.palette[name]) return;
    const s = this.spawn();
    this.spawnBiomeBias = { x: s.position.x, z: s.position.z, name };
    this.terrain.invalidateRadius(s.position.x, s.position.z, CONFIG.biomes.spawnBiomeRadius);
    this.city?.reset();
    this.forest?.reset();
  }

  heightAt(x, z) {
    return this.terrain.heightAt(x, z);
  }

  /** Road context for a position (used by vehicle + autopilot). */
  roadInfoAt(x, z) {
    // destination zone FIRST: the highway can still be the nearest
    // "road" inside the town (the exit is only ~240 m off it), which
    // would wrongly count the streets as off-road
    if (this.destination?.contains(x, z)) {
      return this.destination.surfaceInfoAt(x, z);
    }
    return this.road.nearest(x, z, 120);
  }

  /** Spawn state: a point on the starting straight, in the right lane. */
  spawn() {
    const i = 8;
    const p = this.road.points[i];
    // right = up × forward, for road direction (dirX, 0, dirZ)
    const rx = p.dirZ, rz = -p.dirX;
    const lane = CONFIG.road.halfWidth * 0.45; // middle of the right lane
    return {
      position: new THREE.Vector3(p.x + rx * lane, p.y, p.z + rz * lane),
      heading: Math.atan2(p.dirX, p.dirZ),
      index: i,
    };
  }

  /** L8: real frame dt flows through — traffic no longer assumes 60 fps. */
  update(playerPos, playerIndex, dt = 1 / 60) {
    this.road.update(playerPos, playerIndex);
    this.terrain.update(playerPos, this.scene);
    this.forest?.update(playerPos);
    this.landmarks.update(playerPos, playerIndex);
    this.roadsideCars?.update();
    this.traffic?.update(this.road.sAt(playerIndex ?? 8), dt);
    this.city?.update(playerPos, playerIndex, dt);
  }
}
