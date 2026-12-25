/**
 * Traffic.js — AI traffic along the road lanes.
 *
 * Variants come from two assets through the shared extraction in
 * carGeometry.js: the cartoon cars (Car1/Car2 in road_with_cars_cartoon_
 * style.glb) and the player campervan's paint variants (campervan.glb) —
 * the van variants are traffic members too, so the road feels populated
 * rather than "three clones". Missing subtrees log a warning and skip.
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
 * Vehicles live in small InstancedMesh pools per variant (ring-buffered
 * like every other pool in the world). Ring slots are EXPLICITLY evicted:
 * before a spawn overwrites a pool slot, any logical vehicle still holding
 * that (pool, slot) pair is removed first, so two vehicles can never fight
 * over one instance matrix.
 *
 * Pose is interpolated between road centreline samples (linear blend of
 * position + direction each frame from the continuous arc coordinate), so
 * cars glide instead of snapping block-by-block; yaw/pitch come from the
 * blended direction + ground sampling. Spawns land inside the spawn-ahead
 * window beyond fog range, and despawn happens behind the player — nothing
 * pops in view.
 *
 * Toggling (Settings → Traffic) despawns everything and hides the meshes
 * cleanly; re-enabling respawns fresh. Pools and geometries are kept so
 * toggling is instant and allocation-free after the first build.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { makeRng } from '../utils/noise.js';
import { extractCarGeometry, extractVanGeometry } from './carGeometry.js';

const T = CONFIG.traffic;
const R = CONFIG.road;

const _euler = new THREE.Euler();

export class Traffic {
  constructor(carsGltf, world, vansGltf = null) {
    this.world = world;
    this.enabled = false;     // set via setEnabled(); spawns when true
    this.pools = [];          // [{ mesh, next, cap, active, dirty }]
    this.vehicles = [];       // active logical vehicles
    this.density = CONFIG.traffic.density; // 'low' | 'medium' | 'high'
    this._rng = makeRng(world.seed ^ 0x7ea41c);
    this._scratch = {
      m: new THREE.Matrix4(),
      q: new THREE.Quaternion(),
      pos: new THREE.Vector3(),
      scale: new THREE.Vector3(1, 1, 1),
    };
    this._ok = false;
    this._buildPools(carsGltf, vansGltf);
  }

  /** Extract the variant geometries once; logs — never a silent empty system. */
  _buildPools(carsGltf, vansGltf) {
    const geos = [];
    if (carsGltf?.scene) {
      geos.push(
        ['car/red', extractCarGeometry(carsGltf.scene, 'Car1', T.length)],
        ['car/green', extractCarGeometry(carsGltf.scene, 'Car2', T.length)],
      );
    } else {
      console.warn('[traffic] no car asset — Car1/Car2 variants skipped');
    }
    if (vansGltf?.scene) {
      for (const paint of T.vanVariants) {
        geos.push([`van/${paint.toLowerCase()}`, extractVanGeometry(vansGltf.scene, paint, T.vanLength)]);
      }
    } else {
      console.warn('[traffic] no campervan asset — van variants skipped');
    }

    let built = 0;
    for (const [name, geo] of geos) {
      if (!geo) continue; // variant missing — the extractor already logged
      const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 });
      const mesh = new THREE.InstancedMesh(geo, material, T.capPerVariant);
      mesh.count = 0;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.visible = false; // until enabled
      mesh.name = `traffic-${name}`;
      this.pools.push({ mesh, next: 0, cap: T.capPerVariant, dirty: false });
      built++;
    }
    if (!built) {
      console.warn('[traffic] no usable vehicle geometries — traffic disabled');
      return;
    }
    console.log(`[traffic] ${built} variant pools (cars + campervans)`);
    this._ok = true;
  }

  attach(scene) {
    for (const p of this.pools) scene.add(p.mesh);
  }

  /** Settings toggle — despawn/respawn cleanly, keep pools allocated. */
  setEnabled(on) {
    if (on === this.enabled || !this._ok) return;
    this.enabled = on;
    if (!on) {
      // despawn: free every vehicle + instance
      this.vehicles.length = 0;
      this._poolCursor = 0;
      for (const p of this.pools) {
        p.mesh.count = 0;
        p.next = 0;
        p.active = 0;
        p.mesh.visible = false;
        p.mesh.instanceMatrix.needsUpdate = true;
      }
    } else {
      for (const p of this.pools) p.mesh.visible = true;
      // update() refills the populations ahead of the player from here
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
   * L1: claim a ring slot in `pool` that no live vehicle owns. Removals
   * zero-scale their instance, so reusing a freed slot is invisible; only
   * when EVERY slot is owned does the current owner of pool.next get
   * evicted — otherwise two vehicles would fight over one instance matrix
   * (aliasing: two cars teleporting into the same body).
   */
  _claimSlot(pool) {
    const owned = new Set();
    for (const o of this.vehicles) if (o.pool === pool) owned.add(o.slot);
    let slot = -1;
    for (let k = 0; k < pool.cap; k++) {
      const cand = (pool.next + k) % pool.cap;
      if (!owned.has(cand)) { slot = cand; break; }
    }
    if (slot < 0) {
      // all slots owned — evict pool.next's owner and take its slot
      for (let i = this.vehicles.length - 1; i >= 0; i--) {
        const o = this.vehicles[i];
        if (o.pool === pool && o.slot === pool.next) {
          this._hideInstance(o);
          this.vehicles.splice(i, 1);
          break;
        }
      }
      slot = pool.next;
    }
    pool.next = (slot + 1) % pool.cap;
    pool.mesh.count = Math.min(pool.mesh.count + 1, pool.cap);
    pool.dirty = true;
    return slot;
  }

  /**
   * Zero-scale a vehicle's instance matrix on removal — a freed ring slot
   * keeps its last matrix otherwise, leaving despawned cars visible.
   */
  _hideInstance(v) {
    this._scratch.m.makeScale(0, 0, 0);
    v.pool.mesh.setMatrixAt(v.slot, this._scratch.m);
    v.pool.dirty = true;
  }

  /**
   * Spawn a vehicle: prefer a pool whose ACTIVE instance count is under
   * cap (round-robin), else overwrite the oldest slot via _claimSlot.
   * (`pool.next < pool.cap` was almost always true because `next` wraps
   * modulo cap — free-slot detection must count live vehicles instead.)
   */
  _spawn(playerS, sameDir) {
    if (!this.pools.length) return null;
    let pool = null;
    for (let k = 0; k < this.pools.length; k++) {
      const cand = this.pools[(this._poolCursor ?? 0) % this.pools.length];
      this._poolCursor = ((this._poolCursor ?? 0) + 1) % this.pools.length;
      if ((cand.active ?? 0) < cand.cap) { pool = cand; break; }
      pool = cand; // all pools full — the slot claim will evict the old owner
    }
    const v = {
      pool,
      slot: 0,
      s: playerS + T.spawnAheadMin + this._rng() * (T.spawnAheadMax - T.spawnAheadMin),
      speed: T.speedMin + this._rng() * (T.speedMax - T.speedMin),
      baseSpeed: 0, // cruise target — set below, read by _followSpeed
      sameDir,
      y: 0, pitch: 0, roll: 0,
      x: 0, z: 0, yaw: 0,
    };
    v.baseSpeed = v.speed;
    v.slot = this._claimSlot(pool);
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

    // per-pool ACTIVE counts (free-slot detection in _spawn reads these;
    // `next` wraps modulo cap so it can't answer "how full is this pool")
    for (const p of this.pools) p.active = 0;
    for (const v of this.vehicles) v.pool.active++;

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

    // advance + write every active vehicle
    for (let i = this.vehicles.length - 1; i >= 0; i--) {
      const v = this.vehicles[i];
      // despawn: behind the player, beyond the grown road, or toggled off
      const behind = v.s < playerS - T.despawnBehind;
      const tooFar = v.s > road.s - R.step * 4;
      if (!this.enabled || behind || tooFar) {
        this._hideInstance(v);
        this.vehicles.splice(i, 1);
        continue;
      }
      if (v.sameDir) {
        // nearest same-direction leader (another vehicle, or the player —
        // L2: the player arc comes from road.sAt via World.update, not the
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
      if (!pose) { this._hideInstance(v); this.vehicles.splice(i, 1); continue; }
      v.x = pose.x; v.z = pose.z; v.yaw = pose.yaw;
      v.y = this.world.heightAt(pose.x, pose.z);
      // ground conforming (sample along the travel heading)
      const fx = Math.sin(pose.yaw), fz = Math.cos(pose.yaw);
      const hF = this.world.heightAt(pose.x + fx * 1.6, pose.z + fz * 1.6);
      const hB = this.world.heightAt(pose.x - fx * 1.6, pose.z - fz * 1.6);
      v.pitch = Math.atan2(hB - hF, 3.2);
      this._writeInstance(v);
    }

    // flush instance buffers once per frame
    for (const p of this.pools) {
      if (p.dirty) {
        p.mesh.instanceMatrix.needsUpdate = true;
        p.dirty = false;
      }
    }
  }

  _writeInstance(v) {
    const s = this._scratch;
    s.pos.set(v.x, v.y + 0.02, v.z);
    s.q.setFromEuler(_euler.set(v.pitch, v.yaw, v.roll ?? 0, 'YXZ'));
    s.m.compose(s.pos, s.q, s.scale);
    v.pool.mesh.setMatrixAt(v.slot, s.m);
    v.pool.dirty = true;
  }

  /** Release pool meshes + geometries (teardown/tests). */
  dispose() {
    for (const p of this.pools) {
      p.mesh.parent?.remove(p.mesh);
      p.mesh.geometry.dispose();
      p.mesh.material.dispose();
    }
    this.pools = [];
    this.vehicles = [];
    this._ok = false;
  }
}
