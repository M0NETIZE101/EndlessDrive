/**
 * RoadsideCars.js — parked cars along the route, from the uploaded
 * muscle_car_low_poly.glb.
 *
 * Each car variant's meshes are baked into one vertex-coloured geometry
 * (body + glass + wheels at their pivot poses — parked cars never spin
 * wheels, so the articulation is not needed here) and planted as
 * InstancedMesh pools — deterministic slots every `spacing` metres roll a
 * parked car on the grass verge, angled along the road.
 *
 * Broken-down scenes: a rolled slot may also plant an NPC character (from
 * 20_npc_characters_pack_-_lowpoly.glb) standing at the front bumper,
 * facing the car — the driver apparently inspecting the engine.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { makeRng } from '../utils/noise.js';
import { extractMuscleCarParts, extractNpcGeometry, mergeCarParts, MUSCLE_VARIANTS, NPC_NAMES } from './carGeometry.js';

const C = CONFIG.roadsideCars;
const R = CONFIG.road;

const _euler = new THREE.Euler();

/**
 * Merge geometries that already carry vertex colours, injecting a flat
 * colour for parts without one (the glass). Thin adapter over mergeCarParts.
 */
function mergeColored(parts) {
  return mergeCarParts(parts.map((p) => {
    const attr = p.geo.attributes.color;
    if (attr) return { geo: p.geo, colors: new Float32Array(attr.array) };
    return { geo: p.geo, color: new THREE.Color(p.color ?? '#ffffff') };
  }));
}

export class RoadsideCars {
  constructor(gltf, world, npcsGltf = null) {
    this.world = world;
    this._plantedSlot = -1;
    this.pools = {};
    this.npcPools = [];       // broken-down bystanders: one InstancedMesh per character
    this.disabled = false;
    this._scratch = {
      m: new THREE.Matrix4(),
      q: new THREE.Quaternion(),
      pos: new THREE.Vector3(),
      scale: new THREE.Vector3(),
      up: new THREE.Vector3(0, 1, 0),
    };
    // fail-soft: a missing config section or asset must never take down
    // the boot — the game just runs without parked cars
    if (!C) {
      console.warn('[cars] parked cars disabled — CONFIG.roadsideCars missing (stale cached config.js?)');
      this.disabled = true;
      return;
    }
    if (!gltf || !gltf.scene) {
      console.warn('[cars] parked cars disabled — car asset missing or failed to load');
      this.disabled = true;
      return;
    }
    this._buildPools(gltf, npcsGltf);
  }

  _buildPools(gltf, npcsGltf) {
    const scene = gltf.scene;
    const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 });
    // muscle car variants: body + glass (tinted, reads as windows) + the
    // four wheels baked at their pivot poses into ONE static geometry
    for (const shortName of C.variants) {
      const nodeName = MUSCLE_VARIANTS[shortName] ?? shortName;
      const parts = extractMuscleCarParts(scene, nodeName, C.length);
      if (!parts) continue; // variant missing from the file — logged by the extractor
      const merged = [{ geo: parts.body }];
      if (parts.window) merged.push({ geo: parts.window, color: new THREE.Color('#39434a') });
      for (const w of parts.wheels) {
        merged.push({ geo: w.geo.translate(w.x, w.y, w.z) });
      }
      const geo = merged.length === 1
        ? merged[0].geo
        : mergeColored(merged);
      const mesh = new THREE.InstancedMesh(geo, material, C.poolPerVariant);
      mesh.count = 0;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.pools[shortName] = { mesh, next: 0, cap: C.poolPerVariant, dirty: false };
    }
    // broken-down bystanders: ONE InstancedMesh per pack character — each
    // planted bystander picks a single character via rng (merging every
    // character into one geometry would stack them all at one origin)
    if (npcsGltf?.scene && C.brokenChance > 0) {
      for (let i = 0; i < C.brokenNpcs; i++) {
        const g = extractNpcGeometry(npcsGltf.scene, NPC_NAMES[i % NPC_NAMES.length], 1.75);
        if (!g) continue; // character missing from the pack — logged by the extractor
        const mesh = new THREE.InstancedMesh(g, material, 8);
        mesh.count = 0;
        mesh.castShadow = true;
        mesh.frustumCulled = false;
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        mesh.visible = false; // armed when the first bystander of this character plants
        this.npcPools.push({ mesh, cap: 8, next: 0, dirty: false });
      }
    }
  }

  attach(scene) {
    if (this.disabled) return;
    for (const p of Object.values(this.pools)) scene.add(p.mesh);
    for (const p of this.npcPools) scene.add(p.mesh);
  }

  _place(poolName, x, y, z, yaw, pitch, roll) {
    const p = this.pools[poolName];
    const s = this._scratch;
    s.pos.set(x, y, z);
    s.q.setFromEuler(_euler.set(pitch, yaw, roll, 'YXZ'));
    s.scale.set(1, 1, 1);
    s.m.compose(s.pos, s.q, s.scale);
    p.mesh.setMatrixAt(p.next, s.m);
    p.next = (p.next + 1) % p.cap;
    p.mesh.count = Math.min(p.mesh.count + 1, p.cap);
    p.dirty = true;
  }

  /** One NPC bystander at the car's front bumper, facing the bonnet. */
  _placeNpc(x, z, y, carYaw, rng) {
    if (!this.npcPools.length) return;
    const s = this._scratch;
    // stand 1.4 m ahead of the nose, slightly to the driver's side
    const fx = Math.sin(carYaw), fz = Math.cos(carYaw);
    const nx = x + fx * 2.9 + fz * 0.9;
    const nz = z + fz * 2.9 - fx * 0.9;
    const ny = this.world.heightAt(nx, nz);
    if (!isFinite(ny)) return;
    s.pos.set(nx, ny, nz);
    s.q.setFromEuler(_euler.set(0, Math.atan2(-fx, -fz), 0, 'YXZ')); // face the car
    s.scale.set(1, 1, 1);
    s.m.compose(s.pos, s.q, s.scale);
    // one character per scene, picked by the slot's rng
    const p = this.npcPools[Math.floor(rng() * this.npcPools.length)];
    p.mesh.setMatrixAt(p.next % p.cap, s.m);
    p.next++;
    p.mesh.count = Math.min(p.mesh.count + 1, p.cap);
    p.mesh.visible = true;
    p.dirty = true;
  }

  /**
   * Deterministic parked-car slots: every C.spacing metres of arc, roll a
   * seeded RNG — chance decides if a car appears, which variant, which
   * verge, and its park angle. Same slot scheme as Landmarks' boulders.
   */
  update() {
    if (this.disabled || !this.pools) return;
    const road = this.world.road;
    const s = road.s;
    // 80 m lag behind the growth cap: `s` is the arc length of the newest
    // centreline point, but slots were derived straight from it — the rng
    // then picks a point "a few ahead" inside the fresh slot, beyond what
    // has actually grown, so early slots land in mid-air on unbuilt
    // terrain. Deriving the slot from s − 80 keeps the planted point
    // inside the already-grown stretch.
    const slot = Math.floor((s - 80) / C.spacing);
    while (this._plantedSlot < slot) {
      this._plantedSlot++;
      const rng = makeRng((this._plantedSlot * 91762317) ^ this.world.seed);
      if (rng() >= C.chance) continue;
      const variant = C.variants[Math.floor(rng() * C.variants.length)];
      if (!this.pools[variant]) continue;
      const side = rng() < 0.5 ? -1 : 1;
      const off = R.halfWidth + C.offsetMin + rng() * (C.offsetMax - C.offsetMin);
      // a point somewhere inside the slot (a few points ahead keeps it off
      // the exact slot seam). Safe indexing: clamp into the live road buffer
      // and skip slots whose stretch hasn't been grown yet — the point list
      // only ever grows, but a slot ahead of the growth cap would plant a
      // car in mid-air on the unbuilt terrain.
      const i = Math.round(this._plantedSlot * C.spacing / R.step) + Math.floor(rng() * 10);
      if (i < 1 || i > road.points.length - 1) continue;
      const p = road.points[i];
      const x = p.x + p.dirZ * off * side;
      const z = p.z - p.dirX * off * side;
      // conform to the ground like the van does: pitch/roll from terrain
      // samples along the park heading, so the car doesn't sink one end
      // into a slope. Reject spots too steep for a parked car.
      const yaw = Math.atan2(p.dirX, p.dirZ) + (rng() - 0.5) * 0.5;
      const fx = Math.sin(yaw), fz = Math.cos(yaw);
      const rxv = -fz, rzv = fx;
      const hF = this.world.terrain.heightAt(x + fx * 1.6, z + fz * 1.6);
      const hB = this.world.terrain.heightAt(x - fx * 1.6, z - fz * 1.6);
      const hR = this.world.terrain.heightAt(x + rxv * 0.85, z + rzv * 0.85);
      const hL = this.world.terrain.heightAt(x - rxv * 0.85, z - rzv * 0.85);
      if (![hF, hB, hR, hL].every(isFinite)) continue;
      const pitch = Math.atan2(hB - hF, 3.2);
      const roll = Math.atan2(hR - hL, 1.7);
      // a car on a side slope looks broken no matter how well it conforms —
      // only plant on genuinely flat verges (overlook carve zones fall away
      // steeply and are automatically skipped by this)
      if (Math.abs(pitch) > 0.1 || Math.abs(roll) > 0.12) continue;
      // +4 cm so grass tufts don't swallow the wheel bottoms
      const y = (hF + hB + hR + hL) / 4 + 0.04;
      this._place(variant, x, y, z, yaw, pitch, roll);
      // broken-down look: an NPC inspecting the front of the car
      if (rng() < C.brokenChance) this._placeNpc(x, z, y, yaw, rng);
    }
    for (const p of Object.values(this.pools)) {
      if (p.dirty) {
        p.mesh.instanceMatrix.needsUpdate = true;
        p.dirty = false;
      }
    }
    for (const p of this.npcPools) {
      if (p.dirty) {
        p.mesh.instanceMatrix.needsUpdate = true;
        p.dirty = false;
      }
    }
  }
}
