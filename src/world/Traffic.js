/**
 * Traffic.js — AI traffic along the road lanes.
 *
 * Variants: muscle cars (muscle_car_low_poly.glb — the old Car1/Car2
 * cartoon cars are retired) and the player campervan's paint variants
 * (campervan.glb). Cars are GROUP-based, not InstancedMesh, because their
 * wheels articulate: every car has 4 wheel meshes spinning with speed and
 * the front pair steering into bends, plus a seated NPC driver from the
 * characters pack (visible through the transparent glass). Vans keep one
 * merged body mesh (campervan.glb has no separate wheel nodes — nothing to
 * articulate) and no driver.
 *
 * Two populations, both keyed to ROAD ARC rather than world position so
 * hairpins and self-approaching road passes can't confuse them:
 *
 *  - same-direction cruisers in the player's lane: keep a headway-based
 *    safe following distance to the car ahead (IDM-lite: ease off as the
 *    gap shrinks, brake when it's under one second). The player counts as
 *    a leader — traffic brakes for you.
 *  - oncoming traffic in the other lane: constant cruise, they just pass
 *    by (the player is responsible for staying in their own lane).
 *
 * Vehicles come from per-variant free lists (groups are built lazily up to
 * cap, recycled on despawn — never allocated per frame). Spawns land
 * inside the spawn-ahead window beyond fog range, and despawn happens
 * behind the player — nothing pops in view.
 *
 * Toggling (Settings → Traffic) despawns everything and hides the meshes
 * cleanly; prototypes and groups are kept so toggling is instant and
 * allocation-free after the first build.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { makeRng } from '../utils/noise.js';
import { extractMuscleCarParts, extractNpcGeometry, MUSCLE_VARIANTS, NPC_NAMES } from './carGeometry.js';
import { extractVanGeometry } from './carGeometry.js';
import { angleDelta, clamp } from '../utils/math.js';

const T = CONFIG.traffic;
const R = CONFIG.road;

export class Traffic {
  constructor(carsGltf, world, vansGltf = null, npcsGltf = null) {
    this.world = world;
    this._scene = null;
    this.enabled = false;     // set via setEnabled(); spawns when true
    this.protos = [];         // [{ name, kind, make, cap, free, group? }]
    this.vehicles = [];       // active logical vehicles
    this.density = CONFIG.traffic.density; // 'low' | 'medium' | 'high'
    this._rng = makeRng(world.seed ^ 0x7ea41c);
    this._ok = false;
    this._buildProtos(carsGltf, vansGltf, npcsGltf);
  }

  /**
   * Prototype builders. Cars return a group with named wheel meshes; the
   * per-vehicle clones carry { wheels, frontWheels, wheelRadius } refs.
   */
  _buildProtos(carsGltf, vansGltf, npcsGltf) {
    const bodyMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 });
    const glassMat = new THREE.MeshStandardMaterial({
      color: 0x39434a, roughness: 0.2, metalness: 0.4,
      transparent: true, opacity: 0.35, depthWrite: false,
    });

    // ---- muscle cars (articulated: wheels + driver) ----
    let carIdx = 0;
    for (const shortName of T.carVariants) {
      const nodeName = MUSCLE_VARIANTS[shortName] ?? shortName;
      const parts = carsGltf?.scene
        ? extractMuscleCarParts(carsGltf.scene, nodeName, T.length)
        : null;
      if (!parts) continue; // variant missing — logged by the extractor
      const wheels = [];
      const frontWheels = [];
      // wheel diameter = pivot-centred bbox height; radius is half of it
      const radius = parts.wheels.length
        ? Math.max(0.05, parts.wheels[0].geo.boundingBox.getSize(new THREE.Vector3()).y / 2)
        : 0.28;
      // driver character — extracted once per prototype, shared by clones
      const dGeo = npcsGltf?.scene
        ? extractNpcGeometry(npcsGltf.scene, NPC_NAMES[(10 + carIdx) % NPC_NAMES.length], 1.7)
        : null;
      const make = () => {
        const g = new THREE.Group();
        const body = new THREE.Mesh(parts.body, bodyMat);
        body.castShadow = true;
        body.receiveShadow = true;
        g.add(body);
        if (parts.window) {
          const glass = new THREE.Mesh(parts.window, glassMat);
          glass.renderOrder = 2; // after the driver inside
          g.add(glass);
        }
        const refs = [];
        for (const w of parts.wheels) {
          const wm = new THREE.Mesh(w.geo, bodyMat);
          wm.castShadow = true;
          wm.position.set(w.x, w.y, w.z);
          wm.rotation.order = 'YXZ'; // yaw (steer) then spin
          g.add(wm);
          refs.push({ mesh: wm, front: w.front });
          if (w.front) frontWheels.push(wm);
          wheels.push(wm);
        }
        // seated driver from the characters pack (legs sink below the
        // beltline; the transparent glass keeps them visible)
        if (dGeo) {
          const driver = new THREE.Mesh(dGeo, bodyMat);
          // left-hand drive: baked car space has the driver side at +x;
          // sunk + scaled so the seated pose reads through the glass
          driver.position.set(0.32, -0.12, 0.12);
          driver.rotation.y = Math.PI; // character faces -Z baked — flip forward
          driver.scale.setScalar(0.72);
          driver.castShadow = true;
          g.add(driver);
        }
        g.userData.wheelRefs = refs;
        g.userData.wheelRadius = radius;
        g.visible = false;
        return g;
      };
      this.protos.push({
        name: `car/${shortName}`, kind: 'car', make,
        cap: T.capPerVariant, free: [],
      });
      carIdx++;
    }

    // ---- campervans (merged body — no wheel nodes in the GLB) ----
    if (vansGltf?.scene) {
      for (const paint of T.vanVariants) {
        const geo = extractVanGeometry(vansGltf.scene, paint, T.vanLength);
        if (!geo) continue;
        const make = () => {
          const g = new THREE.Group();
          const mesh = new THREE.Mesh(geo, bodyMat);
          mesh.castShadow = true;
          mesh.receiveShadow = true;
          g.add(mesh);
          g.visible = false;
          return g;
        };
        this.protos.push({ name: `van/${paint.toLowerCase()}`, kind: 'van', make, cap: T.capPerVariant, free: [] });
      }
    }

    if (!this.protos.length) {
      console.warn('[traffic] no usable vehicle prototypes — traffic disabled');
      return;
    }
    console.log(`[traffic] ${this.protos.length} vehicle prototypes (muscle cars + campervans)`);
    this._ok = true;
  }

  attach(scene) {
    this._scene = scene;
    for (const p of this.protos) {
      for (const g of p.free) scene.add(g);
    }
  }

  /** Take a group from the pool (or build one); caller positions it. */
  _takeGroup(proto) {
    let g = proto.free.pop();
    if (!g) {
      if (!this._scene) return null;
      g = proto.make();
      this._scene.add(g);
    }
    g.visible = true;
    return g;
  }

  /** Return a vehicle's group to its pool and hide it. */
  _recycle(v) {
    v.group.visible = false;
    v.proto.free.push(v.group);
  }

  /** Settings toggle — despawn/respawn cleanly, keep groups pooled. */
  setEnabled(on) {
    if (on === this.enabled || !this._ok) return;
    this.enabled = on;
    if (!on) {
      for (const v of this.vehicles) this._recycle(v);
      this.vehicles.length = 0;
      this._poolCursor = 0;
    }
  }

  /** Traffic density setting (Settings → Traffic Density), applied live. */
  setDensity(level) {
    if (CONFIG.traffic.densityLevels[level]) this.density = level;
  }

  /** Current density multiplier for the target populations. */
  get _densityMult() {
    const T2 = CONFIG.traffic;
    return T2.densityLevels[this.density ?? T2.density] ?? 1;
  }

  /**
   * Spawn a vehicle: round-robin across the prototypes; if the chosen
   * proto is at cap, evict its OLDEST vehicle so the population can never
   * exceed the pooled caps.
   */
  _spawn(playerS, sameDir) {
    if (!this.protos.length) return null;
    // plain round-robin spreads vehicles across all prototypes (the old
    // instanced pools did the same); a proto at cap evicts its oldest
    // vehicle below instead of growing past its pooled groups
    const proto = this.protos[(this._poolCursor ?? 0) % this.protos.length];
    this._poolCursor = ((this._poolCursor ?? 0) + 1) % this.protos.length;
    const active = this.vehicles.filter((v) => v.proto === proto).length;
    let evicted = null;
    if (active >= proto.cap && proto.free.length === 0) {
      // oldest vehicle of this proto gives up its group
      for (let i = 0; i < this.vehicles.length; i++) {
        if (this.vehicles[i].proto === proto) { evicted = this.vehicles.splice(i, 1)[0]; break; }
      }
    }
    const group = evicted ? evicted.group : this._takeGroup(proto);
    if (!group) return null;
    const v = {
      proto,
      group,
      wheels: group.userData.wheelRefs ?? [],
      wheelRadius: group.userData.wheelRadius ?? 0.28,
      spin: 0,
      steer: 0,
      lastYaw: 0,
      s: playerS + T.spawnAheadMin + this._rng() * (T.spawnAheadMax - T.spawnAheadMin),
      speed: T.speedMin + this._rng() * (T.speedMax - T.speedMin),
      baseSpeed: 0, // cruise target — set below, read by _followSpeed
      sameDir,
      y: 0, pitch: 0, roll: 0,
      x: 0, z: 0, yaw: 0,
    };
    v.baseSpeed = v.speed;
    return v;
  }

  /**
   * Lane centre pose for a vehicle at CONTINUOUS arc s: blends the two
   * nearest centreline samples (position AND direction) so cars glide
   * instead of snapping per 4 m block.
   */
  _lanePose(s, sameDir) {
    const road = this.world.road;
    const idxF = s / R.step;
    const i0 = Math.floor(idxF);
    if (!isFinite(idxF) || i0 < 1 || i0 + 1 > road.points.length - 1) return null;
    const p0 = road.points[i0];
    const p1 = road.points[i0 + 1];
    const t = idxF - i0;
    const x0 = p0.x + (p1.x - p0.x) * t;
    const z0 = p0.z + (p1.z - p0.z) * t;
    const y0 = p0.y + (p1.y - p0.y) * t;
    // blend the DIRECTION vectors (not the yaw angle) — wrap-safe
    let dx = p0.dirX + (p1.dirX - p0.dirX) * t;
    let dz = p0.dirZ + (p1.dirZ - p0.dirZ) * t;
    const len = Math.hypot(dx, dz) || 1;
    dx /= len; dz /= len;
    // right lane for same-direction, left lane for oncoming.
    // right = up × forward = (dirZ, -dirX)
    const laneOff = R.halfWidth * T.laneOffset * (sameDir ? 1 : -1);
    const x = x0 + dz * laneOff;
    const z = z0 - dx * laneOff;
    const yaw = sameDir
      ? Math.atan2(dx, dz)
      : Math.atan2(-dx, -dz); // facing back down the road
    return { x, z, y: y0, yaw, dirX: dx, dirZ: dz };
  }

  /** Follow the car ahead (sameDir only): headway-based speed control. */
  _followSpeed(v, aheadS, aheadSpeed) {
    const gap = aheadS - v.s;
    if (gap <= 0 || gap > 200) return v.baseSpeed;
    const safe = Math.max(T.headway * v.speed, T.length + 3);
    if (gap > safe * 1.6) return v.baseSpeed;
    // IDM-lite: ease toward the leader's speed as the gap closes, hard-
    // brake under the safe distance
    if (gap < safe) return Math.min(v.baseSpeed, aheadSpeed * 0.9, v.speed - 2);
    const t = (gap - safe) / (safe * 0.6);
    return v.baseSpeed * t + aheadSpeed * (1 - t);
  }

  update(playerS, dt) {
    if (!this._ok) return;
    const road = this.world.road;

    if (this.enabled) {
      // density setting scales the target populations live (no reload)
      const mult = this._densityMult;
      const sameTarget = Math.round(T.sameDirCount * mult);
      const oncTarget = Math.round(T.oncomingCount * mult);
      // maintain populations — one spawn per frame per lane so a fresh
      // toggle fills up without a hitch
      const same = this.vehicles.filter((v) => v.sameDir);
      const onc = this.vehicles.filter((v) => !v.sameDir);
      if (same.length < sameTarget) {
        const v = this._spawn(playerS, true);
        if (v) this.vehicles.push(v);
      }
      if (onc.length < oncTarget) {
        const v = this._spawn(playerS, false);
        if (v) this.vehicles.push(v);
      }
    }

    // advance + pose every active vehicle
    for (let i = this.vehicles.length - 1; i >= 0; i--) {
      const v = this.vehicles[i];
      // despawn: behind the player, beyond the grown road, or toggled off
      const behind = v.s < playerS - T.despawnBehind;
      const tooFar = v.s > road.s - R.step * 4;
      if (!this.enabled || behind || tooFar) {
        this._recycle(v);
        this.vehicles.splice(i, 1);
        continue;
      }
      if (v.sameDir) {
        // nearest same-direction leader (another vehicle, or the player —
        // the player arc comes from road.sAt via World.update, not the
        // coarse roadIndex × step estimate)
        let leadGap = Infinity, leadSpeed = v.baseSpeed;
        for (const o of this.vehicles) {
          if (o === v || !o.sameDir) continue;
          const gap = o.s - v.s;
          if (gap > 0 && gap < leadGap) { leadGap = gap; leadSpeed = o.speed; }
        }
        const pv = this.world.van;
        if (pv) {
          // the player leads ONLY from the same lane: on the right-hand
          // (same-direction) side of the centreline. Oncoming-lane traffic
          // must cruise past instead of braking for a car that isn't there.
          const pArc = road.sAt(pv.roadIndex ?? 0);
          const cp = road.points[pv.roadIndex ?? 0];
          let sameLane = false;
          if (cp) {
            // right = up × forward = (dirZ, -dirX); lateral = dot(pos − p, right)
            const lateral = (pv.position.x - cp.x) * cp.dirZ - (pv.position.z - cp.z) * cp.dirX;
            sameLane = lateral > 0;
          }
          if (sameLane) {
            const gap = pArc - v.s;
            if (gap > 0 && gap < leadGap) { leadGap = gap; leadSpeed = Math.max(0, pv.speed); }
          }
        }
        const target = leadGap < Infinity ? this._followSpeed(v, v.s + leadGap, leadSpeed) : v.baseSpeed;
        v.speed += Math.max(-6, Math.min(3, target - v.speed)) * dt * 2;
        v.speed = Math.max(0, v.speed);
        v.s += v.speed * dt;
      } else {
        v.s -= v.speed * dt; // oncoming: drive backwards down the arc
      }

      const pose = this._lanePose(v.s, v.sameDir);
      if (!pose) { this._recycle(v); this.vehicles.splice(i, 1); continue; }
      v.x = pose.x; v.z = pose.z; v.yaw = pose.yaw;
      v.y = this.world.heightAt(pose.x, pose.z);
      // ground conforming (sample along the travel heading)
      const fx = Math.sin(pose.yaw), fz = Math.cos(pose.yaw);
      const hF = this.world.heightAt(pose.x + fx * 1.6, pose.z + fz * 1.6);
      const hB = this.world.heightAt(pose.x - fx * 1.6, pose.z - fz * 1.6);
      v.pitch = Math.atan2(hB - hF, 3.2);
      this._writeVehicle(v, dt);
    }
  }

  /** Pose the group + articulate wheels: spin with speed, steer into bends. */
  _writeVehicle(v, dt) {
    const g = v.group;
    g.position.set(v.x, v.y + 0.02, v.z);
    g.rotation.set(v.pitch, v.yaw, v.roll ?? 0, 'YXZ');
    if (v.wheels.length) {
      // wheel spin: advance angle by rolling distance (speed / radius)
      v.spin += (v.speed / v.wheelRadius) * dt;
      // steering: yaw rate → front wheel angle (damped, clamped to lock)
      const yawRate = angleDelta(v.lastYaw, v.yaw) / Math.max(dt, 1e-4);
      v.lastYaw = v.yaw;
      const target = clamp(yawRate * 0.35, -0.5, 0.5);
      v.steer += (target - v.steer) * Math.min(1, dt * 8);
      for (const w of v.wheels) {
        w.mesh.rotation.x = v.spin;
        if (w.front) w.mesh.rotation.y = v.steer;
      }
    }
  }

  /** Release vehicle groups + prototype geometries (teardown/tests). */
  dispose() {
    for (const v of this.vehicles) {
      v.group.parent?.remove(v.group);
    }
    this.vehicles = [];
    for (const p of this.protos) {
      for (const g of p.free) g.parent?.remove(g);
      p.free = [];
    }
    this.protos = [];
    this._ok = false;
  }
}
