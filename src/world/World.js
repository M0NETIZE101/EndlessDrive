/**
 * World.js — owns road + terrain + forest + landmarks and exposes shared queries.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { Road } from './Road.js';
import { Terrain } from './Terrain.js';
import { Forest } from './Forest.js';
import { Landmarks } from './Landmarks.js';
import { RoadsideCars } from './RoadsideCars.js';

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

  /** Parked cars from road_with_cars_cartoon_style.glb (optional asset). */
  attachCars(carsGltf) {
    this.roadsideCars = new RoadsideCars(carsGltf, this);
    this.roadsideCars.attach(this.scene);
  }

  /**
   * Lock the biome around the spawn point to the menu's choice (fades out
   * over spawnBiomeRadius). Chunks already baked near the spawn rebuild so
   * the ground recolours with the chosen palette.
   */
  setSpawnBiome(name) {
    if (!CONFIG.biomes.palette[name]) return;
    const s = this.spawn();
    this.spawnBiomeBias = { x: s.position.x, z: s.position.z, name };
    this.terrain.invalidateRadius(s.position.x, s.position.z, CONFIG.biomes.spawnBiomeRadius);
  }

  heightAt(x, z) {
    return this.terrain.heightAt(x, z);
  }

  /** Road context for a position (used by vehicle + autopilot). */
  roadInfoAt(x, z) {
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

  update(playerPos, playerIndex) {
    this.road.update(playerPos, playerIndex);
    this.terrain.update(playerPos, this.scene);
    this.forest?.update(playerPos);
    this.landmarks.update(playerPos, playerIndex);
    this.roadsideCars?.update();
  }
}
