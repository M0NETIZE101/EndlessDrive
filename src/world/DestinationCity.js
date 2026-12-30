/**
 * DestinationCity.js — step 1: a fixed-layout destination town zone.
 *
 * One exit road leaves the highway at a scanned anchor (arc 1200-2400 m in
 * 100 m steps, both sides — first spot where every highway point keeps
 * ≥ 100 m from the 260 x 260 m building area centred 240 m off the
 * centreline) and leads into a flat street grid: one main street + three
 * cross streets, lined with the SAME building models the endless town uses
 * (buildings.glb shops + city_pack kitbash blocks via City.extractProto).
 *
 * Static by design (step 1): no collisions, NPCs, missions or traffic.
 * The van drives the streets at road speed because World.roadInfoAt serves
 * street distances inside the zone (contains() is checked FIRST — the
 * highway itself can still be "nearest" at 120 m inside the zone, which
 * would wrongly count as off-road), and Terrain.heightAt flattens the area
 * + exit corridor via flattenAt().
 *
 * Zone frame: u = highway direction at the anchor, v = perpendicular
 * toward the zone (right × side). Zone centre = anchor + v × offset.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { makeRng } from '../utils/noise.js';
import { clamp, smoothstep } from '../utils/math.js';

const D = CONFIG.destination;

// building roster: buildings.glb shops + city_pack blocks (no 'tree')
const PROTO_NAMES = [
  'restaurant', 'shop', 'bld_A', 'bld_B', 'bld_C', 'bld_D',
  'pizza', 'cafe', 'burger', 'cinema',
];

export class DestinationCity {
  constructor(world) {
    this.world = world;
    this.built = false;
    this.group = new THREE.Group();
    this.group.visible = false; // shown once build() succeeds
    this.anchorIndex = -1;
    this.exitLen = 0;           // centreline → gate edge (m)
    this.cityY = 0;             // flat ground level inside the area
    this.jY = 0;                // exit junction surface height (roadY - 0.02)
    this.cx = 0; this.cz = 0;   // zone centre (world)
    this.ux = 1; this.uz = 0;   // unit u axis (along the highway)
    this.vx = 0; this.vz = 1;   // unit v axis (centreline → zone)
    this.streets = [];          // flat grid segments { ax, az, bx, bz }
    this.placed = [];           // building footprints { x, z, a1x, a1z, e1, a2x, a2z, e2 } — van collision reads these
    this._exit = null;          // { ax, az, dx, dz, len2 } junction → gate
  }

  // ------------------------------------------------------------ build

  /** Scan for an anchor, lay out streets + buildings, build the meshes. */
  build() {
    if (this.built) return true;
    const road = this.world.road;
    road.ensureAhead(D.arcMax + 1000); // generate well past the scan range
    const pts = road.points;

    let anchor = null, side = 0, idx = -1;
    for (let s = D.arcMin; s <= D.arcMax && !anchor; s += D.arcStep) {
      const i = Math.round(s / CONFIG.road.step);
      if (i >= pts.length - 1) break;
      for (const sd of [1, -1]) {
        if (this._clearOfHighway(pts[i], sd, pts)) {
          anchor = pts[i];
          side = sd;
          idx = i;
          break;
        }
      }
    }
    if (!anchor) {
      console.warn('[destination] no clear anchor on the highway — zone disabled');
      return false;
    }

    // zone frame + levels
    this.anchorIndex = idx;
    this.ux = anchor.dirX; this.uz = anchor.dirZ;
    this.vx = anchor.dirZ * side; this.vz = -anchor.dirX * side;
    this.cx = anchor.x + this.vx * D.offset;
    this.cz = anchor.z + this.vz * D.offset;
    this.exitLen = D.offset - D.half; // centreline → gate edge
    this.jY = anchor.y - 0.02;        // matches the road bed surface
    // flat level: average the natural ground over five points inside the
    // area (baseHeight — no road bed, no openness at 240 m off the highway)
    const T = this.world.terrain;
    let sum = 0;
    for (const [fu, fv] of [[0, 0], [0.6, 0.6], [-0.6, 0.6], [0.6, -0.6], [-0.6, -0.6]]) {
      sum += T.baseHeight(
        this.cx + (this.ux * fu + this.vx * fv) * D.half * 0.8,
        this.cz + (this.uz * fu + this.vz * fv) * D.half * 0.8,
      );
    }
    // clamp the plateau to the road-bed level ±5 m — never a raised podium
    // or a pit the exit ramp can't reach
    this.cityY = clamp(sum / 5, this.jY - 5, this.jY + 5);

    // exit corridor: junction (on the centreline) → gate (area edge)
    const gx = this.cx - this.vx * D.half;
    const gz = this.cz - this.vz * D.half;
    this._exit = {
      ax: anchor.x, az: anchor.z,
      dx: gx - anchor.x, dz: gz - anchor.z,
      len2: 0,
    };
    this._exit.len2 = this._exit.dx ** 2 + this._exit.dz ** 2;

    // street grid: main street through the gate + three cross streets
    const bx = this.cx + this.vx * D.half; // main street back end
    const bz = this.cz + this.vz * D.half;
    this.streets = [{ ax: gx, az: gz, bx, bz }];
    for (const cv of D.crossVs) {
      this.streets.push({
        ax: this.cx - this.ux * D.crossHalf + this.vx * cv,
        az: this.cz - this.uz * D.crossHalf + this.vz * cv,
        bx: this.cx + this.ux * D.crossHalf + this.vx * cv,
        bz: this.cz + this.uz * D.crossHalf + this.vz * cv,
      });
    }

    this._buildGround();
    this._buildBuildings();

    this.group.visible = true;
    this.built = true;
    console.log(`[destination] zone at arc ${Math.round(idx * CONFIG.road.step)} m, side ${side > 0 ? 'right' : 'left'} — exit + 1 main + 3 cross streets`);
    return true;
  }

  /**
   * Does every highway point keep clearDist from the 260 x 260 m area
   * centred `offset` m to `side` of centreline point `p`?
   */
  _clearOfHighway(p, side, pts) {
    const ux = p.dirX, uz = p.dirZ;
    const vx = p.dirZ * side, vz = -p.dirX * side;
    const cx = p.x + vx * D.offset, cz = p.z + vz * D.offset;
    for (const q of pts) {
      const lu = (q.x - cx) * ux + (q.z - cz) * uz;
      const lv = (q.x - cx) * vx + (q.z - cz) * vz;
      const du = Math.max(Math.abs(lu) - D.half, 0);
      const dv = Math.max(Math.abs(lv) - D.half, 0);
      if (Math.hypot(du, dv) < D.clearDist) return false;
    }
    return true;
  }

  /** One flat asphalt mesh: subdivided exit ramp + the four grid streets. */
  _buildGround() {
    const pos = [], indices = [];
    let v = 0;
    // ground quad between segment points a→b; ya/yb = surface heights
    const quad = (ax, az, bx, bz, halfW, ya, yb) => {
      const abx = bx - ax, abz = bz - az;
      const L = Math.hypot(abx, abz) || 1;
      const px = -abz / L * halfW, pz = abx / L * halfW; // left normal
      pos.push(
        ax + px, ya, az + pz, ax - px, ya, az - pz,
        bx + px, yb, bz + pz, bx - px, yb, bz - pz,
      );
      indices.push(v, v + 2, v + 1, v + 1, v + 2, v + 3);
      v += 4;
    };
    // exit ramp: subdivided so the junction→city height change reads smooth
    const e = this._exit;
    const L = Math.sqrt(e.len2);
    const nx = e.dx / L, nz = e.dz / L;
    const N = 16;
    for (let k = 0; k < N; k++) {
      const t0 = k / N * L, t1 = (k + 1) / N * L;
      quad(
        e.ax + nx * t0, e.az + nz * t0,
        e.ax + nx * t1, e.az + nz * t1,
        D.streetHalf, this._corridorY(t0) + 0.02, this._corridorY(t1) + 0.02,
      );
    }
    // grid streets at the flat city level (+0.02 above the baked ground)
    for (const s of this.streets) quad(s.ax, s.az, s.bx, s.bz, D.streetHalf, this.cityY + 0.02, this.cityY + 0.02);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals(); // flat + up-facing
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
      color: 0x2a2d31, roughness: 0.94, metalness: 0,
      // the exit overlaps the highway ribbon at the junction — lift it out
      // of z-fighting range
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
    }));
    mesh.receiveShadow = true;
    this.group.add(mesh);
  }

  /** Place the existing building models in fixed rows along the streets. */
  _buildBuildings() {
    const city = this.world.city;
    if (!city) {
      console.warn('[destination] no city asset holder — streets stand empty');
      return;
    }
    const rng = makeRng((this.world.seed ^ 0x6b1d5eed) >>> 0);
    const placed = []; // OBBs { x, z, a1x, a1z, e1, a2x, a2z, e2 } for overlap
    const perProto = new Map(); // name -> placements [{ x, z, yaw }]
    let protoCursor = Math.floor(rng() * PROTO_NAMES.length);

    const tryPlace = (name, x, z, dirX, dirZ) => {
      const proto = city.extractProto(name);
      if (!proto) return false;
      // front facade toward the street: same yaw convention as the endless
      // town rows (City._advanceRow)
      const yaw = proto.frontAxis === 'X' ? Math.atan2(-dirZ, dirX) : Math.atan2(dirX, dirZ);
      const cy = Math.cos(yaw), sy = Math.sin(yaw);
      const box = {
        x, z,
        a1x: cy, a1z: -sy, e1: proto.frontAxis === 'X' ? proto.depth / 2 : proto.width / 2,
        a2x: sy, a2z: cy, e2: proto.frontAxis === 'X' ? proto.width / 2 : proto.depth / 2,
      };
      // tight corners can overlap rows around an intersection — SAT gate
      for (const p of placed) {
        if (this._boxesOverlap(p, box)) return false;
      }
      // nothing builds on the street grid: SAT-test the footprint against
      // each street segment's rectangle (length × streetHalf + 1 m margin)
      for (const s of this.streets) {
        const len = Math.hypot(s.bx - s.ax, s.bz - s.az);
        if (!len) continue;
        const dx = (s.bx - s.ax) / len, dz = (s.bz - s.az) / len;
        const street = {
          x: (s.ax + s.bx) / 2, z: (s.az + s.bz) / 2,
          a1x: dx, a1z: dz, e1: len / 2,
          a2x: -dz, a2z: dx, e2: D.streetHalf + 1,
        };
        if (this._boxesOverlap(street, box)) return false;
      }
      // tag the footprint with its pool name — the delivery quest reads
      // placed[] to locate the pizza shop (name) and pavement fronts (axes)
      box.name = name;
      placed.push(box);
      if (!perProto.has(name)) perProto.set(name, []);
      perProto.get(name).push({ x, z, yaw });
      return true;
    };
    // one building slot: centre offset so the FRONT sits setback from the
    // street edge, advance by facade width + a small gap
    const walkRow = (sideDirX, sideDirZ, fixedU, fixedV, dirX, dirZ, lo, hi, faceX, faceZ) => {
      let t = lo;
      while (t < hi) {
        protoCursor = (protoCursor + 1) % PROTO_NAMES.length;
        const name = PROTO_NAMES[protoCursor];
        const proto = city.extractProto(name);
        if (!proto) { t += 14; continue; }
        const cx = this.cx + this.ux * fixedU + this.vx * fixedV
          + (sideDirX * (D.streetHalf + D.setback + proto.depth / 2) + dirX * (t + proto.width / 2));
        const cz = this.cz + this.uz * fixedU + this.vz * fixedV
          + (sideDirZ * (D.streetHalf + D.setback + proto.depth / 2) + dirZ * (t + proto.width / 2));
        const ok = tryPlace(name, cx, cz, faceX, faceZ);
        t += proto.width + (ok ? 3 + rng() * 4 : 0);
      }
    };
    const nearCross = (lv) => D.crossVs.some((cv) => Math.abs(lv - cv) < D.streetHalf + 9);

    // main street: both facades, from just inside the gate to the back
    for (const sd of [-1, 1]) {
      let t = -D.half + 10;
      while (t < D.half - 10) {
        protoCursor = (protoCursor + 1) % PROTO_NAMES.length;
        const name = PROTO_NAMES[protoCursor];
        const proto = city.extractProto(name);
        if (!proto || nearCross(t + proto.width / 2)) { t += proto.width + 6; continue; }
        // facade direction = toward the street: building sits at u = sd·off,
        // street centreline at u = 0 → direction is -u·sd
        const dx = -this.ux * sd, dz = -this.uz * sd;
        const px = this.cx + this.ux * sd * (D.streetHalf + D.setback + proto.depth / 2) + this.vx * (t + proto.width / 2);
        const pz = this.cz + this.uz * sd * (D.streetHalf + D.setback + proto.depth / 2) + this.vz * (t + proto.width / 2);
        const ok = tryPlace(name, px, pz, dx, dz);
        t += proto.width + (ok ? 3 + rng() * 4 : 6);
      }
    }
    // cross streets: both facades each side of the main street; buildings
    // face the street → building→street direction is -sideDir
    for (const cv of D.crossVs) {
      for (const sd of [-1, 1]) {
        walkRow(
          this.vx * sd, this.vz * sd,      // facade offset direction (±v)
          0, cv,                            // row anchor: cross street centre
          this.ux, this.uz,                 // walk direction (along street)
          -D.crossHalf + 8, D.crossHalf - 8,
          -this.vx * sd, -this.vz * sd,     // toward the street
        );
      }
    }

    // one InstancedMesh per proto with the exact instance count (static —
    // no ring eviction needed)
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const eu = new THREE.Euler();
    const posV = new THREE.Vector3();
    const one = new THREE.Vector3(1, 1, 1);
    for (const [name, list] of perProto) {
      const proto = city.extractProto(name);
      const mesh = new THREE.InstancedMesh(
        proto.geometry, proto.material ?? proto.materials, list.length,
      );
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      list.forEach((pl, i) => {
        eu.set(0, pl.yaw, 0, 'YXZ');
        q.setFromEuler(eu);
        posV.set(pl.x, this.cityY, pl.z);
        m.compose(posV, q, one);
        mesh.setMatrixAt(i, m);
      });
      mesh.instanceMatrix.needsUpdate = true;
      this.group.add(mesh);
    }
    // publish the footprints for the van's collision probe (and keep them
    // in sync: build() runs once, so this list only changes on teardown)
    this.placed = placed;
    console.log(`[destination] ${placed.length} buildings along the grid`);
  }

  /** Release state (telemetry/tests). Footprints die with the buildings. */
  dispose() {
    this.placed.length = 0;
    this.built = false;
  }

  /** SAT overlap between two rotated footprints (same test as City rows). */
  _boxesOverlap(p, b) {
    const dx = b.x - p.x, dz = b.z - p.z;
    const axes = [
      [p.a1x, p.a1z], [p.a2x, p.a2z],
      [b.a1x, b.a1z], [b.a2x, b.a2z],
    ];
    for (const [ax, az] of axes) {
      const dist = Math.abs(dx * ax + dz * az);
      const projP = p.e1 * Math.abs(p.a1x * ax + p.a1z * az)
                  + p.e2 * Math.abs(p.a2x * ax + p.a2z * az);
      const projB = b.e1 * Math.abs(b.a1x * ax + b.a1z * az)
                  + b.e2 * Math.abs(b.a2x * ax + b.a2z * az);
      if (dist > projP + projB) return false;
    }
    return true;
  }

  // ------------------------------------------------------------ queries

  /** Inside the town area (± margin) or on the exit corridor? */
  contains(x, z, margin = 0) {
    if (!this.built) return false;
    const wx = x - this.cx, wz = z - this.cz;
    const lu = wx * this.ux + wz * this.uz;
    const lv = wx * this.vx + wz * this.vz;
    if (Math.abs(lu) <= D.half + margin && Math.abs(lv) <= D.half + margin) return true;
    const e = this._exit;
    const t = clamp(((x - e.ax) * e.dx + (z - e.az) * e.dz) / e.len2, 0, 1);
    const px = e.ax + e.dx * t, pz = e.az + e.dz * t;
    return Math.hypot(x - px, z - pz) <= D.streetHalf + 2 + margin;
  }

  /**
   * Terrain flatten query — { y, w } (target height + blend weight 0-1)
   * or null. The area blends out over D.blend metres; the exit corridor
   * ramps from the junction surface down/up to the city level.
   */
  flattenAt(x, z) {
    if (!this.built) return null;
    const wx = x - this.cx, wz = z - this.cz;
    const lu = wx * this.ux + wz * this.uz;
    const lv = wx * this.vx + wz * this.vz;
    const du = Math.max(Math.abs(lu) - D.half, 0);
    const dv = Math.max(Math.abs(lv) - D.half, 0);
    const wZone = 1 - smoothstep(0, D.blend, Math.hypot(du, dv));
    let best = null;
    if (wZone > 0.001) best = { y: this.cityY, w: wZone };
    const e = this._exit;
    const t = clamp(((x - e.ax) * e.dx + (z - e.az) * e.dz) / e.len2, 0, 1);
    const px = e.ax + e.dx * t, pz = e.az + e.dz * t;
    const wCor = 1 - smoothstep(D.streetHalf, D.streetHalf + 12, Math.hypot(x - px, z - pz));
    if (wCor > 0.001) {
      const y = this._corridorY(t * Math.sqrt(e.len2));
      if (!best || wCor > best.w) best = { y, w: wCor };
    }
    return best;
  }

  /** Exit surface height at t metres from the junction (eased ramp). */
  _corridorY(t) {
    return this.jY + (this.cityY - this.jY) * smoothstep(0, 1, clamp(t / this.exitLen, 0, 1));
  }

  /**
   * Road-like surface query inside the zone — consumed like road.nearest:
   * distance to the nearest street centreline + its surface height. Called
   * by World.roadInfoAt whenever contains() is true, so the van gets road
   * grip/speed on the exit and the grid.
   */
  surfaceInfoAt(x, z) {
    let best = null;
    const e = this._exit;
    const consider = (ax, az, bx, bz, ramp) => {
      const abx = bx - ax, abz = bz - az;
      const l2 = abx * abx + abz * abz || 1;
      const t = clamp(((x - ax) * abx + (z - az) * abz) / l2, 0, 1);
      const dist = Math.hypot(x - (ax + abx * t), z - (az + abz * t));
      const y = (ramp ? this._corridorY(t * Math.sqrt(l2)) : this.cityY) + 0.02;
      if (!best || dist < best.dist) {
        best = { dist, roadY: y, indexF: this.anchorIndex, point: null };
      }
    };
    consider(e.ax, e.az, e.ax + e.dx, e.az + e.dz, true);
    for (const s of this.streets) consider(s.ax, s.az, s.bx, s.bz, false);
    return best;
  }

  /** Spawn/reset pose: right lane of the exit, 10 m up from the junction. */
  entranceState() {
    const e = this._exit;
    const L = Math.sqrt(e.len2);
    const nx = e.dx / L, nz = e.dz / L; // junction → gate unit
    const t = 10;
    const rx = nz, rz = -nx; // right = up × forward (matches world.spawn())
    const lane = D.streetHalf * 0.45;
    const y = this._corridorY(t);
    return {
      position: new THREE.Vector3(
        e.ax + nx * t + rx * lane, y, e.az + nz * t + rz * lane,
      ),
      heading: Math.atan2(nx, nz),
      index: this.anchorIndex,
    };
  }

  attach(scene) {
    scene.add(this.group);
  }
}
