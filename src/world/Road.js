/**
 * Road.js — the infinite road.
 *
 * A centreline is grown procedurally ahead of the player: heading changes
 * and elevation both come from seeded value-noise, so the same seed always
 * produces the same road. Points live in a spatial hash so terrain, forest
 * scattering and the vehicle can all ask "how far is the road from here".
 *
 * The visible ribbon is built as fixed-length segments (strips) that are
 * added ahead of the player and dropped behind them.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { fbm1, fbm2, makeRng } from '../utils/noise.js';
import { clamp, smoothstep } from '../utils/math.js';

const R = CONFIG.road;
const RG = CONFIG.regimes;
const CELL = 16; // spatial hash cell size (m)

// Regime table: each chapter of the road picks one, crossfaded at the seams.
//  curvAmp  — multiplier on base curvature
//  elevBias — sustained grade target (climb / crest / descent chapters)
//  openness — how much flanking terrain drops away (0 = normal, 1 = overlook)
const REGIME_TYPES = [
  { name: 'valley',   curvAmp: 0.35, elevBias: 0,     openness: 0 },
  { name: 'sweeper',  curvAmp: 0.8,  elevBias: 0,     openness: 0 },
  { name: 'switchback', curvAmp: 1.6, elevBias: 0,    openness: 0 },
  { name: 'climb',    curvAmp: 0.6,  elevBias: RG.climbBias, openness: 0.1 },
  { name: 'crest',    curvAmp: 0.45, elevBias: -RG.climbBias, openness: 0.55 },
  { name: 'overlook', curvAmp: 0.5,  elevBias: 0,     openness: RG.overlookOpenness },
];

export class Road {
  constructor(seed) {
    this.seed = seed;
    this.points = [];          // {x, y, z, dirX, dirZ, curv, regime}
    this.hash = new Map();    // "cx|cz" -> [point indices]
    this.segments = new Map(); // segIndex -> Mesh
    this.cursor = 0;          // furthest generated point count

    // regime chapter layout: deterministic from seed via a hash counter
    this._chapters = [];       // [{start, end, type, phase}]
    this._chapterRng = makeRng(seed ^ 0x5f3759df);

    // generation state
    this.px = 0;
    this.pz = 0;
    this.py = 0;
    this.heading = 0;
    this.s = 0; // arc length
    this.playerS = 36; // player arc, set each update() — anchors ensureAround's
                       // growth cap (spawn is at point 8 ≈ 32 m)
    this._switchPhase = 0;    // alternates S-bend direction in switchbacks

    // build a little starting straight so the van spawns on tarmac
    for (let i = 0; i < 12; i++) this._grow();

    this.material = new THREE.MeshStandardMaterial({
      map: this._makeRoadTexture(),
      roughnessMap: R.textureVariation ? this._makeRoughnessTexture() : null,
      roughness: 0.96,
      metalness: 0,
      // decal bias: the ribbon sits 0.09 m above the flattened bed, but on
      // steep overlook carve slopes distant terrain quads can still win the
      // depth test and asphalt patches/markings bleed onto hillsides
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
  }

  // ------------------------------------------------------------ regimes

  /** Deterministic chapter list keyed by arc length, grown lazily. */
  _ensureChapters(uptoS) {
    let last = this._chapters[this._chapters.length - 1];
    while (!last || last.end < uptoS + RG.crossfade) {
      const rng = this._chapterRng;
      const start = last ? last.end : 0;
      const len = RG.length[0] + rng() * (RG.length[1] - RG.length[0]);
      // climb chapters are always followed by a crest, then often an overlook
      let name;
      if (last && last.type.name === 'climb') name = 'crest';
      else if (last && last.type.name === 'crest' && rng() < 0.6) name = 'overlook';
      else {
        const pool = ['valley', 'sweeper', 'switchback', 'climb', 'overlook'];
        name = pool[Math.floor(rng() * pool.length)];
      }
      this._chapters.push({
        start, end: start + len,
        type: REGIME_TYPES.find((t) => t.name === name),
        // per-chapter noise phase so no two chapters curve identically
        phase: rng() * 1000,
        sign: rng() < 0.5 ? -1 : 1, // switchback initial direction
      });
      last = this._chapters[this._chapters.length - 1];
    }
  }

  /**
   * Smoothly blended regime parameters at arc length s: a single crossfade
   * into each chapter over RG.crossfade metres (curvAmp, elevBias, openness).
   * Only the fade-IN is blended — fading out at a chapter's end too would
   * cross the seam twice (out toward the next chapter, then back toward
   * the previous one), which pops the blend by the full chapter delta.
   */
  regimeAt(s) {
    this._ensureChapters(s);
    // find the chapter containing s (contiguous and sorted)
    let ai = 0;
    while (ai + 1 < this._chapters.length && this._chapters[ai + 1].start <= s) ai++;
    const a = this._chapters[ai];
    const prev = this._chapters[Math.max(0, ai - 1)];
    const tIn = smoothstep(a.start, a.start + RG.crossfade, s);
    const mix = (key) => prev.type[key] + (a.type[key] - prev.type[key]) * tIn;
    return {
      curvAmp: mix('curvAmp'),
      elevBias: mix('elevBias'),
      openness: mix('openness'),
      chapter: a,
    };
  }

  // ------------------------------------------------------------ generation

  _grow() {
    const reg = this.regimeAt(this.s);
    const isSwitch = reg.chapter.type.name === 'switchback' &&
      // only flip the S-bend phase inside the chapter core (not the fades)
      this.s > reg.chapter.start + RG.crossfade && this.s < reg.chapter.end - RG.crossfade;

    // switchbacks: alternate sign each ~90 m inside the chapter so the S-
    // bends feel intentional; other regimes use seeded noise steering
    let curvature;
    if (isSwitch) {
      const halfLen = (reg.chapter.end - reg.chapter.start - 2 * RG.crossfade);
      const local = (this.s - reg.chapter.start - RG.crossfade) % 180;
      const leg = Math.floor((this.s - reg.chapter.start - RG.crossfade) / 180);
      this._switchPhase = (leg % 2 === 0 ? 1 : -1) * reg.chapter.sign;
      const envelope = Math.sin(Math.PI * clamp(local / 180, 0, 1)); // ease each leg
      curvature = this._switchPhase * R.curvature * 1.5 * (0.4 + 0.6 * envelope);
    } else {
      const curvy = 0.25 + 0.75 * smoothstep(0.35, 0.75, fbm1(this.s * 0.00035 + reg.chapter.phase, 2, this.seed + 77));
      curvature = (fbm1(this.s * 0.0021 + reg.chapter.phase, 3, this.seed) - 0.5) * 2 * R.curvature * reg.curvAmp * curvy;
    }
    // mean-reverting heading: the road winds but never curls back onto
    // itself (which would break nearest-road queries and terrain cutting)
    this.heading += (curvature - this.heading * 0.011) * R.step;

    // elevation: undulation chases a noise target, and the chapter's grade
    // bias is applied INCREMENTALLY (m per step) — never scaled by total
    // arc length, which would explode the target on long drives
    const noiseTarget = (fbm1(this.s * 0.0011 + 31.7, 3, this.seed + 5) - 0.5) * 2 * R.elevationAmp;
    const gradeBias = (reg.elevBias / 100) * R.step; // m per step at the biased grade
    const maxDy = R.maxSlope * R.step;
    this.py += clamp((noiseTarget - this.py) * 0.12 + gradeBias, -maxDy, maxDy);

    this.px += Math.sin(this.heading) * R.step;
    this.pz += Math.cos(this.heading) * R.step;
    this.s += R.step;

    const i = this.points.length;
    this.points.push({
      x: this.px, y: this.py, z: this.pz,
      dirX: Math.sin(this.heading), dirZ: Math.cos(this.heading),
      curv: curvature,
      openness: reg.openness,
    });
    this._hashInsert(i);
    if (this.onPointGrown) this.onPointGrown(this.points[i], this.s);
    return i;
  }

  /**
   * Grow the centreline until a point lies within `radius` of (x, z), or
   * the road has grown `extraArc` beyond the player's ahead-window —
   * whichever comes first. Chunk streaming is euclidean while
   * ensureAhead() only guarantees ARC ahead: on a hairpin a chunk enters
   * range before the road does, and used to bake without the road-bed
   * cut, burying the tarmac under terrain. The cap is anchored to the
   * PLAYER's arc (this.playerS, set each update) and is absolute, so
   * chunks in directions the road never approaches can't inflate the
   * road length frame after frame.
   */
  ensureAround(x, z, radius, extraArc = 700) {
    const cap = this.playerS + R.segAhead + extraArc;
    while (this.s < cap && this.nearest(x, z, radius) === null) {
      for (let k = 0; k < 8 && this.s < cap; k++) this._grow(); // test every 8 points (32 m)
    }
  }

  _hashInsert(i) {
    const p = this.points[i];
    const key = `${Math.floor(p.x / CELL)}|${Math.floor(p.z / CELL)}`;
    let arr = this.hash.get(key);
    if (!arr) this.hash.set(key, (arr = []));
    arr.push(i);
  }

  /** Grow the centreline until `dist` metres of arc exist beyond the player. */
  ensureAhead(playerS) {
    const need = playerS + R.segAhead;
    while (this.s < need) this._grow();
  }

  /**
   * Arc length at a point index. ALIGNED with nearest()/segment building
   * (which use i * step): sAt(i) == i * step, so sAt(playerIndex) matches
   * nearest().indexF units — fixes the 1-step (4 m) off-by-one where
   * traffic/city arc coordinates sat one centreline sample ahead of the
   * road-segment coordinates.
   */
  sAt(i) {
    return i * R.step;
  }

  // ------------------------------------------------------------ queries

  /**
   * Nearest point on the centreline to (x, z), refined against the two
   * segments around it. Returns null beyond `maxDist`.
   */
  nearest(x, z, maxDist = 80) {
    const cells = Math.ceil(maxDist / CELL);
    const cx = Math.floor(x / CELL), cz = Math.floor(z / CELL);
    let best = -1, bestD2 = maxDist * maxDist;
    for (let ix = cx - cells; ix <= cx + cells; ix++) {
      for (let iz = cz - cells; iz <= cz + cells; iz++) {
        const arr = this.hash.get(`${ix}|${iz}`);
        if (!arr) continue;
        for (const i of arr) {
          const p = this.points[i];
          const dx = p.x - x, dz = p.z - z;
          const d2 = dx * dx + dz * dz;
          if (d2 < bestD2) { bestD2 = d2; best = i; }
        }
      }
    }
    if (best < 0) return null;

    // distance to the two segments touching the best point (much better
    // accuracy on curves than point distance alone)
    const p = this.points[best];
    let roadY = p.y, dist = Math.sqrt(bestD2), t = 0;
    const segDist = (a, b, ta, tb) => {
      const abx = b.x - a.x, abz = b.z - a.z;
      const l2 = abx * abx + abz * abz || 1;
      let t2 = ((x - a.x) * abx + (z - a.z) * abz) / l2;
      t2 = clamp(t2, 0, 1);
      const qx = a.x + abx * t2, qz = a.z + abz * t2;
      const dx = qx - x, dz = qz - z;
      const d2 = dx * dx + dz * dz;
      if (d2 < dist * dist) {
        dist = Math.sqrt(d2);
        roadY = a.y + (b.y - a.y) * t2;
        t = (ta + (tb - ta) * t2) / R.step; // fractional index
      }
    };
    if (best > 0) segDist(this.points[best - 1], p, (best - 1) * R.step, best * R.step);
    if (best < this.points.length - 1) segDist(p, this.points[best + 1], best * R.step, (best + 1) * R.step);

    return { index: best, indexF: best + t, dist, roadY, point: p };
  }

  /**
   * Nearest point index to (x, z) searched only within ±window of `fromIndex`
   * — used for continuous tracking when the road passes near itself.
   */
  nearestAlong(fromIndex, x, z) {
    // (named `span` — `window` shadowed the global in module scope)
    const span = 140;
    const lo = Math.max(0, fromIndex - span);
    const hi = Math.min(this.points.length - 1, fromIndex + span);
    let best = -1, bestD2 = Infinity;
    for (let i = lo; i <= hi; i++) {
      const p = this.points[i];
      const d2 = (p.x - x) ** 2 + (p.z - z) ** 2;
      if (d2 < bestD2) { bestD2 = d2; best = i; }
    }
    return best >= 0 ? best : null;
  }

  /** Ground height at (x,z) if the road bed flattening applies, else null. */
  bedHeight(x, z, baseHeight) {
    const n = this.nearest(x, z, R.halfWidth + R.blendWidth + 4);
    if (!n) return baseHeight;
    if (n.dist <= R.halfWidth) return n.roadY - 0.02;
    const t = smoothstep(R.halfWidth, R.halfWidth + R.blendWidth, n.dist);
    return n.roadY - 0.02 + (baseHeight - (n.roadY - 0.02)) * t;
  }

  /**
   * Terrain openness near a road point (0 = normal valley walls, 1 = wide
   * open overlook). Sampled from the nearest centreline point's regime so
   * high passes genuinely open up the view.
   */
  opennessAt(x, z, maxDist = 120) {
    const n = this.nearest(x, z, maxDist);
    if (!n) return 0;
    const p = this.points[n.index];
    if (p.openness === undefined) return 0;
    // openness applies near the road itself, fading to normal far away
    const near = 1 - smoothstep(R.halfWidth + 20, R.halfWidth + 90, n.dist);
    return p.openness * near;
  }

  // ------------------------------------------------------------ ribbon mesh

  update(playerPos, playerIndex) {
    this.playerS = this.sAt(playerIndex);
    this.ensureAhead(this.playerS);

    const segLen = R.segPoints * R.step;
    const firstSeg = Math.max(0, Math.floor((this.sAt(playerIndex) - R.segBehind) / segLen));
    const lastSeg = Math.floor((this.s - R.step) / segLen);

    // drop segments that fell behind
    for (const [idx, mesh] of this.segments) {
      if (idx < firstSeg) {
        this.scene.remove(mesh);
        mesh.geometry.dispose();
        this.segments.delete(idx);
      }
    }
    // add missing segments ahead
    for (let idx = firstSeg; idx <= lastSeg; idx++) {
      if (!this.segments.has(idx)) this._buildSegment(idx);
    }
  }

  _buildSegment(idx) {
    const from = idx * R.segPoints;
    const to = Math.min(from + R.segPoints, this.points.length - 1);
    // partial segments would be baked into the cache forever — wait for the
    // full span of points so no gaps are locked in
    if (from + R.segPoints > this.points.length - 1) return;

    const verts = [], uvs = [], indices = [];
    let v = 0;
    for (let i = from; i <= to; i++) {
      const p = this.points[i];
      // left-hand normal of the direction vector
      const nx = -p.dirZ, nz = p.dirX;
      const lift = 0.09; // sit above the flattened terrain bed
      verts.push(
        p.x + nx * R.halfWidth, p.y + lift, p.z + nz * R.halfWidth,
        p.x - nx * R.halfWidth, p.y + lift, p.z - nz * R.halfWidth
      );
      const vCoord = this.sAt(i) / 8; // texture tile every 8 m
      uvs.push(0, vCoord, 1, vCoord);
      if (i < to) {
        // CCW seen from above: (L_i, L_i+1, R_i) and (R_i, R_i+1, L_i+1)
        indices.push(v, v + 2, v + 1, v + 1, v + 2, v + 3);
      }
      v += 2;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    geo.computeVertexNormals();

    const mesh = new THREE.Mesh(geo, this.material);
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    this.segments.set(idx, mesh);
    this.scene.add(mesh);
  }

  /** Procedural asphalt: base + edge lines + dashes + patches, wear, fade. */
  _makeRoadTexture() {
    const S = 512;
    const c = document.createElement('canvas');
    c.width = S; c.height = S;
    const g = c.getContext('2d');

    g.fillStyle = '#4c4e52';
    g.fillRect(0, 0, S, S);
    // asphalt grain
    for (let i = 0; i < 9000; i++) {
      const shade = 68 + Math.random() * 26;
      g.fillStyle = `rgba(${shade},${shade},${shade + 3},0.5)`;
      g.fillRect(Math.random() * S, Math.random() * S, 2, 2);
    }
    // tar patches: irregular darker snakes (repairs)
    for (let i = 0; i < 5; i++) {
      let px = Math.random() * S, py = Math.random() * S;
      g.strokeStyle = `rgba(28,28,32,${0.35 + Math.random() * 0.25})`;
      g.lineWidth = 6 + Math.random() * 14;
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(px, py);
      for (let k = 0; k < 5; k++) {
        px += (Math.random() - 0.5) * 90;
        py += (Math.random() - 0.5) * 120;
        g.lineTo(px, py);
      }
      g.stroke();
    }
    // subtle darker wheel tracks
    g.fillStyle = 'rgba(30,30,34,0.16)';
    g.fillRect(S * 0.20, 0, S * 0.10, S);
    g.fillRect(S * 0.70, 0, S * 0.10, S);
    // edge lines, slightly faded and worn
    g.fillStyle = 'rgba(232,228,216,0.85)';
    g.fillRect(S * 0.045, 0, S * 0.022, S);
    g.fillRect(S * 0.933, 0, S * 0.022, S);
    // wear chips in the edge lines
    for (let i = 0; i < 40; i++) {
      g.fillStyle = 'rgba(76,78,82,0.8)';
      g.fillRect(S * (Math.random() < 0.5 ? 0.045 : 0.933), Math.random() * S, 3, 2 + Math.random() * 4);
    }
    // dashed centre line: tile is 8 m → 4 m dash / 4 m gap, weathered
    g.fillStyle = 'rgba(232,228,216,0.8)';
    g.fillRect(S * 0.492, 0, S * 0.018, S * 0.5);
    for (let i = 0; i < 30; i++) {
      g.fillStyle = 'rgba(76,78,82,0.7)';
      g.fillRect(S * 0.492, Math.random() * S * 0.5, S * 0.018, 2 + Math.random() * 5);
    }
    // shoulder wear: gritty lighter dust toward both edges
    const gradL = g.createLinearGradient(0, 0, S * 0.18, 0);
    gradL.addColorStop(0, 'rgba(150,140,120,0.22)');
    gradL.addColorStop(1, 'rgba(150,140,120,0)');
    g.fillStyle = gradL;
    g.fillRect(0, 0, S * 0.18, S);
    const gradR = g.createLinearGradient(S, 0, S * 0.82, 0);
    gradR.addColorStop(0, 'rgba(150,140,120,0.22)');
    gradR.addColorStop(1, 'rgba(150,140,120,0)');
    g.fillStyle = gradR;
    g.fillRect(S * 0.82, 0, S * 0.18, S);

    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }

  /** Roughness variation: patches are glossier, shoulders rougher. */
  _makeRoughnessTexture() {
    const S = 256;
    const c = document.createElement('canvas');
    c.width = S; c.height = S;
    const g = c.getContext('2d');
    g.fillStyle = '#f2f2f2'; // base: rough (roughness=0.95 via material)
    g.fillRect(0, 0, S, S);
    // glossy tar patches
    for (let i = 0; i < 6; i++) {
      let px = Math.random() * S, py = Math.random() * S;
      g.strokeStyle = `rgba(120,120,120,${0.4 + Math.random() * 0.3})`;
      g.lineWidth = 8 + Math.random() * 16;
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(px, py);
      for (let k = 0; k < 4; k++) {
        px += (Math.random() - 0.5) * 100;
        py += (Math.random() - 0.5) * 120;
        g.lineTo(px, py);
      }
      g.stroke();
    }
    // gritty shoulders
    g.fillStyle = 'rgba(255,255,255,0.5)';
    g.fillRect(0, 0, S * 0.12, S);
    g.fillRect(S * 0.88, 0, S * 0.12, S);
    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = 4;
    return tex;
  }

  attach(scene) {
    this.scene = scene;
  }

  /** Release the ribbon meshes, material and textures (teardown/tests). */
  dispose() {
    for (const [, mesh] of this.segments) {
      this.scene?.remove(mesh);
      mesh.geometry.dispose();
    }
    this.segments.clear();
    if (this.material) {
      this.material.map?.dispose();
      this.material.roughnessMap?.dispose();
      this.material.dispose();
    }
  }
}
