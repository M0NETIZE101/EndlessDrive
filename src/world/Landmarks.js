/**
 * Landmarks.js — memorable beats along the route.
 *
 * Lightweight instanced roadside anchors planted from the road's own
 * curvature data as it streams in:
 *
 *  - Chevron posts on sharp bends (outside of the curve, facing the driver)
 *  - Guardrail runs on the outside of sustained bends
 *  - Boulder clusters at deterministic spots near the shoulder
 *  - Km marker posts every CONFIG.landmarks.kmMarkerEvery metres
 *
 * Four InstancedMesh pools with round-robin ring buffers (same pattern as
 * Forest) — instances behind the player are silently overwritten by new
 * ones, so the whole system costs 4 draw calls.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { makeRng } from '../utils/noise.js';
import { clamp } from '../utils/math.js';

const L = CONFIG.landmarks;
const R = CONFIG.road;

const WHITE = new THREE.Color('#e8e8e2');
const CHEVRON_YELLOW = new THREE.Color('#e6b93c');
const RAIL_METAL = new THREE.Color('#9aa0a6');
const POST_COLOR = new THREE.Color('#7d8288');
const BOULDER = new THREE.Color('#8d867c');
const MARKER_WHITE = new THREE.Color('#f0efe9');

/** Merge simple parts into one vertex-coloured geometry (see Forest._mergeParts). */
function mergeParts(parts) {
  let vertCount = 0, idxCount = 0;
  for (const p of parts) {
    vertCount += p.geo.attributes.position.count;
    idxCount += p.geo.index.count;
  }
  const pos = new Float32Array(vertCount * 3);
  const nrm = new Float32Array(vertCount * 3);
  const col = new Float32Array(vertCount * 3);
  const idx = new Uint32Array(idxCount);
  let vOff = 0, iOff = 0;
  for (const p of parts) {
    const n = p.geo.attributes.position.count;
    pos.set(p.geo.attributes.position.array, vOff * 3);
    nrm.set(p.geo.attributes.normal.array, vOff * 3);
    for (let i = 0; i < n; i++) {
      col[(vOff + i) * 3] = p.color.r;
      col[(vOff + i) * 3 + 1] = p.color.g;
      col[(vOff + i) * 3 + 2] = p.color.b;
    }
    const ia = p.geo.index.array;
    for (let i = 0; i < ia.length; i++) idx[iOff + i] = ia[i] + vOff;
    vOff += n;
    iOff += ia.length;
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

export class Landmarks {
  constructor(world) {
    this.world = world;
    this._plantedUpTo = 12; // skip the spawn straight
    this.pools = {};
    this._scratch = {
      m: new THREE.Matrix4(),
      q: new THREE.Quaternion(),
      pos: new THREE.Vector3(),
      scale: new THREE.Vector3(),
      up: new THREE.Vector3(0, 1, 0),
      dir: new THREE.Vector3(),
    };
    this._buildPools();
  }

  // ------------------------------------------------------------ geometries

  _chevronGeo() {
    // post + angled plate with a chevron stripe (two coloured slabs)
    const parts = [];
    const post = new THREE.BoxGeometry(0.08, 1.0, 0.08);
    post.translate(0, 0.5, 0);
    parts.push({ geo: post, color: WHITE });
    const plate = new THREE.BoxGeometry(0.5, 0.34, 0.04);
    plate.translate(0, 0.95, 0.02);
    parts.push({ geo: plate, color: CHEVRON_YELLOW });
    // the chevron arrow itself: a thin dark slab tilted like a "»"
    const stripe = new THREE.BoxGeometry(0.36, 0.09, 0.05);
    stripe.rotateZ(Math.PI / 5);
    stripe.translate(0, 0.95, 0.045);
    parts.push({ geo: stripe, color: new THREE.Color('#2a2a2a') });
    return mergeParts(parts);
  }

  _railGeo() {
    // one 4 m W-beam panel on a post (instances tile along the road)
    const parts = [];
    const rail = new THREE.BoxGeometry(R.step, 0.3, 0.08);
    rail.translate(0, 0.65, 0);
    parts.push({ geo: rail, color: RAIL_METAL });
    const post = new THREE.BoxGeometry(0.1, 0.75, 0.1);
    post.translate(0, 0.375, 0);
    parts.push({ geo: post, color: POST_COLOR });
    return mergeParts(parts);
  }

  _boulderGeo() {
    const geo = new THREE.IcosahedronGeometry(1, 0);
    // squash + roughen into a plausible rock
    const pos = geo.attributes.position;
    const rng = makeRng(1234);
    for (let i = 0; i < pos.count; i++) {
      pos.setY(i, pos.getY(i) * 0.65 * (0.8 + rng() * 0.4));
      pos.setX(i, pos.getX(i) * (0.9 + rng() * 0.25));
      pos.setZ(i, pos.getZ(i) * (0.9 + rng() * 0.25));
    }
    geo.computeVertexNormals();
    const n = pos.count;
    const col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      col[i * 3] = BOULDER.r; col[i * 3 + 1] = BOULDER.g; col[i * 3 + 2] = BOULDER.b;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.computeBoundingBox();
    // ground it
    geo.translate(0, -geo.boundingBox.min.y * 0.85, 0);
    geo.computeBoundingBox();
    return geo;
  }

  _markerGeo() {
    const parts = [];
    const post = new THREE.BoxGeometry(0.1, 1.1, 0.1);
    post.translate(0, 0.55, 0);
    parts.push({ geo: post, color: MARKER_WHITE });
    const plate = new THREE.BoxGeometry(0.34, 0.26, 0.05);
    plate.translate(0, 1.05, 0.03);
    parts.push({ geo: plate, color: new THREE.Color('#3a6ea5') });
    return mergeParts(parts);
  }

  _buildPools() {
    const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9 });
    const defs = [
      ['chevron', this._chevronGeo(), 128],
      ['rail', this._railGeo(), 288],
      ['boulder', this._boulderGeo(), 96],
      ['marker', this._markerGeo(), 8],
    ];
    for (const [name, geo, cap] of defs) {
      const mesh = new THREE.InstancedMesh(geo, material, cap);
      mesh.count = 0;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.pools[name] = { mesh, next: 0, cap };
    }
  }

  attach(scene) {
    for (const p of Object.values(this.pools)) scene.add(p.mesh);
  }

  _place(poolName, x, y, z, yaw, sx, sy, sz) {
    const p = this.pools[poolName];
    const s = this._scratch;
    s.pos.set(x, y, z);
    s.q.setFromAxisAngle(s.up, yaw);
    s.scale.set(sx, sy, sz);
    s.m.compose(s.pos, s.q, s.scale);
    p.mesh.setMatrixAt(p.next, s.m);
    p.next = (p.next + 1) % p.cap;
    p.mesh.count = Math.min(p.mesh.count + 1, p.cap);
    p.dirty = true;
  }

  // ------------------------------------------------------------ planting

  /** Process newly grown centreline points: bend runs, boulders, markers. */
  update(playerPos, playerIndex) {
    const road = this.world.road;
    const points = road.points;
    // leave a lookahead margin so bend runs can be scanned to their end
    const upto = points.length - 30;
    let i = this._plantedUpTo;
    if (upto <= i) return;

    while (i < upto) {
      const p = points[i];
      const s = road.sAt(i);
      const curv = p.curv ?? 0;

      // ---- km markers ----
      const step = L.kmMarkerEvery;
      if (Math.floor(s / step) > Math.floor(road.sAt(i - 1) / step)) {
        const yaw = Math.atan2(p.dirX, p.dirZ);
        const rx = p.dirZ, rz = -p.dirX; // right of the road
        const off = R.halfWidth + 1.4;
        this._place('marker', p.x + rx * off, p.y, p.z + rz * off, yaw, 1, 1, 1);
      }

      // ---- boulder clusters (deterministic per 100 m slot) ----
      const slot = Math.floor(s / 100);
      const rng = makeRng((slot * 83492791) ^ this.world.seed);
      if (rng() < L.boulderChance) {
        const side = rng() < 0.5 ? -1 : 1;
        const off = R.halfWidth + 3 + rng() * 6;
        const j = Math.min(i + Math.floor(rng() * 8), upto - 1);
        const bp = points[j];
        const bx = bp.x + bp.dirZ * off * side;
        const bz = bp.z - bp.dirX * off * side;
        const by = this.world.terrain.heightAt(bx, bz);
        if (isFinite(by)) {
          const sc = 0.7 + rng() * 1.6;
          this._place('boulder', bx, by - 0.25, bz, rng() * Math.PI * 2, sc, sc * (0.7 + rng() * 0.5), sc);
          // 1–2 smaller companions
          for (let k = 0; k < 2 && rng() < 0.6; k++) {
            const cx2 = bx + (rng() - 0.5) * 5, cz2 = bz + (rng() - 0.5) * 5;
            const cy2 = this.world.terrain.heightAt(cx2, cz2);
            if (isFinite(cy2)) {
              const sc2 = sc * (0.35 + rng() * 0.4);
              this._place('boulder', cx2, cy2 - 0.15, cz2, rng() * Math.PI * 2, sc2, sc2, sc2);
            }
          }
        }
      }

      // ---- bend runs: chevrons + guardrails on the outside ----
      if (Math.abs(curv) > L.chevronCurvature) {
        // scan to the end of this run
        let end = i;
        let maxAbs = Math.abs(curv);
        while (end + 1 < upto + 24 &&
               Math.abs(points[end + 1].curv ?? 0) > L.chevronCurvature * 0.7) {
          end++;
          maxAbs = Math.max(maxAbs, Math.abs(points[end].curv ?? 0));
        }
        const side = curv > 0 ? -1 : 1; // outside of the bend
        const yaw = Math.atan2(p.dirX, p.dirZ);
        const runLen = (end - i + 1) * R.step;

        // guardrails on sustained sharp bends
        if (maxAbs > L.guardrailCurvature && runLen >= 40) {
          for (let j = i; j <= end; j++) {
            const gp = points[j];
            const off = R.halfWidth + 0.7;
            const bx = gp.x + gp.dirZ * off * side;
            const bz = gp.z - gp.dirX * off * side;
            this._place('rail', bx, gp.y - 0.02, bz, Math.atan2(gp.dirX, gp.dirZ), 1, 1, 1);
          }
        }

        // chevron posts spaced along the run
        const spacing = Math.max(2, Math.round(L.chevronSpacing / R.step));
        for (let j = i; j <= end; j += spacing) {
          const cp = points[j];
          const off = R.halfWidth + 1.2;
          const bx = cp.x + cp.dirZ * off * side;
          const bz = cp.z - cp.dirX * off * side;
          // face the oncoming driver: plate normal points back along the road
          this._place('chevron', bx, cp.y, bz, Math.atan2(cp.dirX, cp.dirZ), 1, 1, 1);
        }

        i = end + 1;
        continue;
      }

      i++;
    }

    this._plantedUpTo = upto;

    // batch upload (once per pool per frame)
    for (const p of Object.values(this.pools)) {
      if (p.dirty) {
        p.mesh.instanceMatrix.needsUpdate = true;
        p.dirty = false;
      }
    }
  }
}
