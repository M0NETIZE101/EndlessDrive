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
    this._lastBoulderSlot = -1; // roll boulders once per 100 m slot
    this._bendRunEnd = -1; // last index of the planted bend run (anti-dupe)
    this.railRuns = new Map(); // runStartIndex -> { mesh, arc } — continuous ribbons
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

  /**
   * Continuous guardrail ribbon for one bend run: one merged geometry that
   * follows the road curve point by point (no chord gaps), hugs the VERGE
   * ground height per sample (no floating over side slopes), two W-beam
   * bands with real thickness + post ticks. Non-indexed quads keep the
   * bookkeeping trivial (runs are short — dozens of points).
   */
  _buildRailRun(from, to, side) {
    const pts = this.world.road.points;
    const pos = [], col = [];
    const BEAM = [RAIL_METAL.r, RAIL_METAL.g, RAIL_METAL.b];
    const POST = [POST_COLOR.r, POST_COLOR.g, POST_COLOR.b];
    const TOP = 0.72, MID = 0.42, LOW = 0.16, T = 0.035;
    const postEvery = 3; // a post tick every ~3 road points (~12 m)

    const pushQuad = (a, b, c, d, cArr) => {
      pos.push(...a, ...b, ...c, ...a, ...c, ...d);
      for (let k = 0; k < 6; k++) col.push(...cArr);
    };

    let prev = null;
    for (let j = from; j <= to; j++) {
      const p = pts[j];
      const rx = p.dirZ * side, rz = -p.dirX * side; // outward normal
      const off = R.halfWidth + 0.7;
      const bx = p.x + rx * off, bz = p.z + rz * off;
      // ground-hugging: sample the actual verge height, not the road bed
      const gy = this.world.terrain.heightAt(bx, bz);
      if (!isFinite(gy)) { prev = null; continue; }
      const pl = (y, tt) => [bx - rx * tt, gy + y, bz - rz * tt]; // left edge
      const pr = (y, tt) => [bx + rx * tt, gy + y, bz + rz * tt]; // right edge

      if (prev) {
        // four band faces (left + right of a real-thickness W-beam profile)
        pushQuad(prev.pl(TOP, T), pl(TOP, T), pl(MID, T), prev.pl(MID, T), BEAM);
        pushQuad(prev.pr(TOP, T), pr(TOP, T), pr(MID, T), prev.pr(MID, T), BEAM);
        pushQuad(prev.pl(MID, T), pl(MID, T), pl(LOW, T), prev.pl(LOW, T), BEAM);
        pushQuad(prev.pr(MID, T), pr(MID, T), pr(LOW, T), prev.pr(LOW, T), BEAM);
        // top cap closes the profile
        pushQuad(prev.pl(TOP, T), prev.pr(TOP, T), pr(TOP, T), pl(TOP, T), BEAM);
      }
      if ((j - from) % postEvery === 0 || j === to) {
        const tp = T * 2.2;
        pushQuad(pl(TOP + 0.05, tp), pr(TOP + 0.05, tp), pr(-0.25, tp), pl(-0.25, tp), POST);
      }
      prev = { pl, pr };
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.computeVertexNormals();
    return geo;
  }

  /** Plant a continuous rail run + register it for later disposal. */
  _addRailRun(from, to, side, arc) {
    // same start index replanted (e.g. after a chunk re-bake): drop the old
    // ribbon first or the stale mesh leaks and doubles up
    if (this.railRuns.has(from)) {
      const old = this.railRuns.get(from);
      this.world.scene?.remove(old.mesh);
      old.mesh.geometry.dispose();
      this.railRuns.delete(from);
    }
    const geo = this._buildRailRun(from, to, side);
    if (!geo || !geo.getAttribute('position').count) return;
    if (!this._railMat) {
      this._railMat = new THREE.MeshStandardMaterial({
        vertexColors: true, roughness: 0.7, metalness: 0.4,
        side: THREE.DoubleSide, // rail bands are seen from both sides
      });
    }
    const mesh = new THREE.Mesh(geo, this._railMat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    this.world.scene?.add(mesh);
    this.railRuns.set(from, { mesh, arc });
  }

  /** Release every rail ribbon + shared material + pools (teardown/tests). */
  dispose() {
    for (const [, run] of this.railRuns) {
      this.world.scene?.remove(run.mesh);
      run.mesh.geometry.dispose();
    }
    this.railRuns.clear();
    if (this._railMat) {
      this._railMat.dispose();
      this._railMat = null;
    }
    for (const p of Object.values(this.pools)) {
      this.world.scene?.remove(p.mesh);
      p.mesh.geometry.dispose();
      p.mesh.material.dispose();
    }
    this.pools = {};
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
      // a slot spans ~25 road points — roll it exactly once, on the first
      // point we see of it, or every point in the stretch would spawn a
      // cluster and instantly churn the instance ring buffer
      const slot = Math.floor(s / 100);
      if (slot > this._lastBoulderSlot) {
        this._lastBoulderSlot = slot;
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
      }

      // ---- bend runs: chevrons + guardrails on the outside ----
      // plant each run exactly once, at its FIRST point (i > _bendRunEnd).
      // Mid-run points — including resumes after the growth window advances
      // past a run scanned to its end — fall through to i++, so every point
      // still gets its km-marker/boulder checks. The old `i = end + 1` jump
      // skipped markers inside the run and re-scanned the run start on the
      // next update, duplicating chevrons.
      if (Math.abs(curv) > L.chevronCurvature && i > this._bendRunEnd) {
        // scan to the end of this run
        let end = i;
        let maxAbs = Math.abs(curv);
        while (end + 1 < upto + 24 &&
               Math.abs(points[end + 1].curv ?? 0) > L.chevronCurvature * 0.7) {
          end++;
          maxAbs = Math.max(maxAbs, Math.abs(points[end].curv ?? 0));
        }
        this._bendRunEnd = end; // where the planted run ends
        const side = curv > 0 ? -1 : 1; // outside of the bend
        const yaw = Math.atan2(p.dirX, p.dirZ);
        const runLen = (end - i + 1) * R.step;

        // guardrails on sustained sharp bends — continuous ribbons, one
        // merged mesh per run (replaces the old per-point box instances)
        if (maxAbs > L.guardrailCurvature && runLen >= 40) {
          this._addRailRun(i, end, side, road.sAt(i));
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
      }

      i++;
    }

    this._plantedUpTo = upto;

    // cull rail runs that fell well behind the player
    const playerS = road.sAt(Math.min(playerIndex ?? 0, points.length - 1));
    for (const [key, run] of this.railRuns) {
      if (run.arc < playerS - 300) {
        this.world.scene?.remove(run.mesh);
        run.mesh.geometry.dispose();
        this.railRuns.delete(key);
      }
    }

    // batch upload (once per pool per frame)
    for (const p of Object.values(this.pools)) {
      if (p.dirty) {
        p.mesh.instanceMatrix.needsUpdate = true;
        p.dirty = false;
      }
    }
  }
}
