/**
 * RoadsideCars.js — parked cars along the route, from the uploaded
 * road_with_cars_cartoon_style.glb.
 *
 * The GLB is a Sketchfab diorama; only its two complete car subtrees
 * (Car1 = red, Car2 = green) are used. Each car's meshes are baked into
 * one vertex-coloured geometry (same merge style as Landmarks, so the
 * flat cartoon materials survive as per-vertex colours) and planted as
 * two InstancedMesh pools — deterministic slots every `spacing` metres
 * roll a parked car on the grass verge, angled along the road.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { makeRng } from '../utils/noise.js';

const C = CONFIG.roadsideCars;
const R = CONFIG.road;

const _euler = new THREE.Euler();

// fallbacks for odd/missing materials (glass renders as pale opaque —
// the low-poly style doesn't need real transparency)
const FALLBACK = new THREE.Color('#b9b9b9');

/** Merge parts [{geo, color}] into one vertex-coloured geometry. */
function mergeParts(parts) {
  let vertCount = 0, idxCount = 0;
  for (const p of parts) {
    vertCount += p.geo.attributes.position.count;
    idxCount += (p.geo.index ? p.geo.index.count : p.geo.attributes.position.count);
  }
  const pos = new Float32Array(vertCount * 3);
  const nrm = new Float32Array(vertCount * 3);
  const col = new Float32Array(vertCount * 3);
  const idx = new Uint32Array(idxCount);
  let vOff = 0, iOff = 0;
  for (const p of parts) {
    const n = p.geo.attributes.position.count;
    pos.set(p.geo.attributes.position.array, vOff * 3);
    if (p.geo.attributes.normal) nrm.set(p.geo.attributes.normal.array, vOff * 3);
    for (let i = 0; i < n; i++) {
      col[(vOff + i) * 3] = p.color.r;
      col[(vOff + i) * 3 + 1] = p.color.g;
      col[(vOff + i) * 3 + 2] = p.color.b;
    }
    if (p.geo.index) {
      const ia = p.geo.index.array;
      for (let i = 0; i < ia.length; i++) idx[iOff + i] = ia[i] + vOff;
      iOff += ia.length;
    } else {
      for (let i = 0; i < n; i++) idx[iOff + i] = vOff + i;
      iOff += n;
    }
    vOff += n;
    p.geo.dispose();
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.computeBoundingBox();
  return geo;
}

export class RoadsideCars {
  constructor(gltf, world) {
    this.world = world;
    this._plantedSlot = -1;
    this.pools = {};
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
    this._buildPools(gltf);
  }

  /**
   * One car variant → merged, normalised geometry (length C.length, level,
   * wheels on y=0, centred on x/z).
   */
  _extractCar(scene, nodeName) {
    scene.updateMatrixWorld(true);
    let root = null;
    scene.traverse((o) => {
      if (!root && o.name && o.name.startsWith(nodeName)) root = o;
    });
    if (!root) return null;
    const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
    const parts = [];
    root.traverse((o) => {
      if (!o.isMesh || !o.geometry.attributes.position) return;
      const geo = o.geometry.clone();
      geo.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld));
      if (!geo.attributes.normal) geo.computeVertexNormals();
      const mat = Array.isArray(o.material) ? o.material[0] : o.material;
      const color = (mat && mat.color) ? mat.color.clone() : FALLBACK.clone();
      // the GLB's tyres are near-black (0.01) — on shaded grass they read
      // as holes. Lift the floor so dark parts stay legible.
      const lum = Math.max(color.r, color.g, color.b);
      if (lum < 0.06) color.setScalar(0.13);
      parts.push({ geo, color });
    });
    if (!parts.length) return null;
    const geo = mergeParts(parts);

    // align the car to the van's conventions so the terrain-conforming
    // pitch/roll below rotate the right axes: long axis on Z, nose at +Z
    let size = geo.boundingBox.getSize(new THREE.Vector3());
    if (size.x > size.z) {
      geo.rotateY(Math.PI / 2);
      geo.computeBoundingBox();
      size = geo.boundingBox.getSize(new THREE.Vector3());
    }
      // nose detection: the taillight material is pure red (RearFar in the
      // GLB) — its vertex centroid marks the rear; flip if it ends up +Z
      const col = geo.attributes.color;
      if (col) {
        const pos = geo.attributes.position;
        let zSum = 0, zN = 0;
        for (let i = 0; i < col.count; i++) {
          if (col.getX(i) > 0.7 && col.getY(i) < 0.2 && col.getZ(i) < 0.2) {
            zSum += pos.getZ(i); zN++;
          }
        }
        if (zN > 4 && zSum / zN > 0) geo.rotateY(Math.PI);
      }

    // normalise: scale longest horizontal axis to C.length, ground, centre
    geo.computeBoundingBox();
    size = geo.boundingBox.getSize(new THREE.Vector3());
    // normalise: scale longest horizontal axis to C.length, ground, centre
    const length = Math.max(size.x, size.z);
    const scale = C.length / length;
    geo.scale(scale, scale, scale);
    geo.computeBoundingBox();
    const c = geo.boundingBox.getCenter(new THREE.Vector3());
    geo.translate(-c.x, -geo.boundingBox.min.y, -c.z);
    geo.computeBoundingBox();
    return geo;
  }

  _buildPools(gltf) {
    const scene = gltf.scene;
    const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 });
    const defs = [
      ['red', this._extractCar(scene, 'Car1')],
      ['green', this._extractCar(scene, 'Car2')],
    ];
    for (const [name, geo] of defs) {
      if (!geo) continue; // variant missing from the file — skip quietly
      const mesh = new THREE.InstancedMesh(geo, material, C.poolPerVariant);
      mesh.count = 0;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.pools[name] = { mesh, next: 0, cap: C.poolPerVariant };
    }
  }

  attach(scene) {
    if (this.disabled) return;
    for (const p of Object.values(this.pools)) scene.add(p.mesh);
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

  /**
   * Deterministic parked-car slots: every C.spacing metres of arc, roll a
   * seeded RNG — chance decides if a car appears, which variant, which
   * verge, and its park angle. Same slot scheme as Landmarks' boulders.
   */
  update() {
    if (this.disabled || !this.pools) return;
    const road = this.world.road;
    const s = road.s;
    const slot = Math.floor(s / C.spacing);
    while (this._plantedSlot < slot) {
      this._plantedSlot++;
      const rng = makeRng((this._plantedSlot * 91762317) ^ this.world.seed);
      if (rng() >= C.chance) continue;
      const variant = rng() < 0.5 ? 'red' : 'green';
      if (!this.pools[variant]) continue;
      const side = rng() < 0.5 ? -1 : 1;
      const off = R.halfWidth + C.offsetMin + rng() * (C.offsetMax - C.offsetMin);
      // a point somewhere inside the slot (a few points ahead keeps it off
      // the exact slot seam)
      const i = Math.min(
        Math.round(this._plantedSlot * C.spacing / CONFIG.road.step) + Math.floor(rng() * 10),
        road.points.length - 1
      );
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
    }
    for (const p of Object.values(this.pools)) {
      if (p.dirty) {
        p.mesh.instanceMatrix.needsUpdate = true;
        p.dirty = false;
      }
    }
  }
}
