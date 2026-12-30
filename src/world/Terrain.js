/**
 * Terrain.js — chunked heightfield around the player.
 *
 * Every chunk is a displaced plane whose vertices match World.heightAt()
 * exactly (the same function the vehicle drives on), so the van always
 * sits on the visible ground. Vertex colours come from a slow biome noise
 * field + altitude (lush valley → golden foothills → rocky alpine →
 * meadow), and road-overlook chapters carve the flanking terrain down for
 * open views.
 *
 * Perf: chunk building caches all road lookups per vertex (one nearest()
 * instead of five heightAt() calls each doing their own).
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { fbm2 } from '../utils/noise.js';
import { smoothstep, clamp, lerp } from '../utils/math.js';

const T = CONFIG.terrain;
const B = CONFIG.biomes;
const C = new THREE.Color();

// biome palette set (loaded once from CONFIG)
const PALETTES = {};
for (const [name, p] of Object.entries(B.palette)) {
  PALETTES[name] = {
    grassA: new THREE.Color(p.grassA),
    grassB: new THREE.Color(p.grassB),
    rock: new THREE.Color(p.rock),
    sky: new THREE.Color(p.sky),
    horizon: new THREE.Color(p.horizon),
    fog: new THREE.Color(p.fog),
    fogNear: p.fogNear,
    fogFar: p.fogFar,
  };
}
const BIOME_ORDER = ['valley', 'golden', 'alpine', 'meadow', 'snow'];

// scratch colours (chunk building is hot — no per-vertex allocations)
const _grassA = new THREE.Color(), _grassB = new THREE.Color(), _rock = new THREE.Color();
const _dirT = new THREE.Color();

// reusable blended palette for the rare city biome (biomeAt returns it in
// place of a/b when the city field spikes — filled fresh on every call)
const _cityPal = {
  grassA: new THREE.Color(), grassB: new THREE.Color(), rock: new THREE.Color(),
  sky: new THREE.Color(), horizon: new THREE.Color(), fog: new THREE.Color(),
  fogNear: 0, fogFar: 0,
};

/** Blend one palette toward the city palette by weight w (0..1). */
function blendCity(pal, w, out) {
  const cp = PALETTES.city;
  if (!cp) return pal;
  out.grassA.copy(pal.grassA).lerp(cp.grassA, w);
  out.grassB.copy(pal.grassB).lerp(cp.grassB, w);
  out.rock.copy(pal.rock).lerp(cp.rock, w);
  out.sky.copy(pal.sky).lerp(cp.sky, w);
  out.horizon.copy(pal.horizon).lerp(cp.horizon, w);
  out.fog.copy(pal.fog).lerp(cp.fog, w);
  out.fogNear = pal.fogNear + (cp.fogNear - pal.fogNear) * w;
  out.fogFar = pal.fogFar + (cp.fogFar - pal.fogFar) * w;
  return out;
}

export class Terrain {
  constructor(world) {
    this.world = world;
    this.chunks = new Map(); // "cx|cz" -> mesh
    this.queue = [];         // pending chunk builds, nearest first
    this.chunkRoadS = new Map(); // "cx|cz" -> road arc length when built
    this._scene = null;
    this._prewarm = true; // rush the initial fill; update() turns it off once caught up

    this.material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 1,
      metalness: 0,
    });
  }

  /**
   * Base (pre-road) terrain height, carved down near open overlooks.
   * `open` is the opennessAt() value when the caller already holds a road
   * query (chunk building caches one per vertex); omit it for the exact
   * per-call path the vehicle uses.
   */
  baseHeight(x, z, open = null) {
    const hills = (fbm2(x * T.hillFreq, z * T.hillFreq, 4, this.world.seed) - 0.5) * 2 * T.hillAmp;
    const mountains = (fbm2(x * T.mountainFreq, z * T.mountainFreq, 2, this.world.seed + 40) - 0.5) * 2 * T.mountainAmp;
    let h = hills + mountains;
    // overlook chapters: drop the flanking terrain so the view opens up
    const o = open !== null ? open : this.world.road.opennessAt(x, z);
    if (o > 0.01) h *= (1 - o * 0.8);
    return h;
  }

  /** Final ground height including the road bed cut. */
  heightAt(x, z) {
    let h = this.world.road.bedHeight(x, z, this.baseHeight(x, z));
    // town strip (City biome): where the city weight is high, flatten the
    // ground toward the road level over a ~55 m band around the centreline
    // — one continuous plaza instead of per-building pads
    const cw = this.cityWeight(x, z);
    if (cw > 0.35) {
      const n = this.world.road.nearest(x, z, 60);
      if (n) {
        h += (n.roadY - 0.02 - h) * smoothstep(0.35, 0.55, cw) * smoothstep(55, 36, n.dist);
      }
    }
    // destination city: one flat building area + exit corridor, blended
    // into the natural ground (weights + targets from DestinationCity)
    const df = this.world.destination?.flattenAt(x, z);
    if (df) h += (df.y - h) * df.w;
    return h;
  }

  /**
   * City biome weight at a position (0 = wilderness, 1 = town proper) —
   * exactly the field biomeAt() blends palettes with, factored out so
   * heightAt() can flatten the town strip without touching palettes
   * (keeps ground shape and ground colour driven by one source of truth).
   */
  cityWeight(x, z) {
    const CC = CONFIG.city;
    let cw = CC.debug ? 1 : smoothstep(
      CC.threshold, CC.threshold + 0.05,
      fbm2(x * CC.fieldScale, z * CC.fieldScale, 2, this.world.seed + 777),
    );
    const cityBias = this.world.spawnCityBias;
    if (cityBias) {
      const d = Math.hypot(x - cityBias.x, z - cityBias.z);
      cw = Math.max(cw, 1 - smoothstep(0, CC.spawnRadius, d));
    }
    return cw;
  }

  /**
   * Blended biome palette weights at a world position: returns the two
   * dominant biomes and their mix factor (used for colours + atmosphere).
   * Near the world spawn the menu's biome choice overrides the noise ring
   * (see World.setSpawnBiome), fading out over spawnBiomeRadius so the
   * drive always starts in the selected biome. `snowW` is the snow
   * biome's weight — drives snowfall + the christmas music.
   */
  biomeAt(x, z) {
    const n = fbm2(x * B.scale, z * B.scale, 2, this.world.seed + 555);
    // map noise [0,1] around the biome ring so zones wrap smoothly
    const pos = n * BIOME_ORDER.length;
    const i0 = Math.floor(pos) % BIOME_ORDER.length;
    const i1 = (i0 + 1) % BIOME_ORDER.length;
    const t = pos - Math.floor(pos);
    let a = PALETTES[BIOME_ORDER[i0]];
    let b = PALETTES[BIOME_ORDER[i1]];
    let tEff = t;
    const names = [BIOME_ORDER[i0], BIOME_ORDER[i1]];
    let snowW = (names[0] === 'snow' ? 1 - t : 0) + (names[1] === 'snow' ? t : 0);
    // golden (dry foothills) weight — Forest thins pines proportionally
    let goldenW = (names[0] === 'golden' ? 1 - t : 0) + (names[1] === 'golden' ? t : 0);

    // spawn-bias: lock the biome near the spawn point, fading out with
    // distance so the world resumes its natural ring further out
    const bias = this.world.spawnBiomeBias;
    if (bias) {
      const d = Math.hypot(x - bias.x, z - bias.z);
      const k = smoothstep(B.spawnBiomeRadius, B.spawnBiomeRadius * 0.34, d); // 0 far → 1 at spawn
      if (k > 0.001) {
        if (names[0] !== bias.name) {
          b = PALETTES[bias.name];       // blend target: the chosen biome
          tEff = t + (1 - t) * k;
          names[1] = bias.name;
        }
        const targetW = bias.name === 'snow' ? 1 : 0;
        snowW += (targetW - snowW) * k;
        goldenW *= 1 - k;                // chosen biome displaces scrub too
      }
    }
    // ---- rare demo city biome ----
    // A sparse, high-threshold field (≈900 m zones, smoothstepped at 0.90)
    // surfaces city islands on a tiny fraction of the world. ?city=1
    // forces weight 1 along the whole road for testing; the menu's
    // "Start biome → City" selection forces it near the spawn instead
    // (World.setSpawnBiome sets world.spawnCityBias, fading out over
    // CONFIG.city.spawnRadius).
    const CC = CONFIG.city;
    let cityW = CC.debug ? 1 : smoothstep(
      CC.threshold, CC.threshold + 0.05,
      fbm2(x * CC.fieldScale, z * CC.fieldScale, 2, this.world.seed + 777),
    );
    const cityBias = this.world.spawnCityBias;
    if (cityBias) {
      const d = Math.hypot(x - cityBias.x, z - cityBias.z);
      cityW = Math.max(cityW, 1 - smoothstep(0, CC.spawnRadius, d));
    }
    if (cityW > 0.001) {
      a = blendCity(a, cityW, _cityPal);
      b = _cityPal; // the city palette is uniform — both ring slots converge
      snowW *= 1 - cityW;   // no snowfall inside the city bowl
      goldenW *= 1 - cityW; // and no scrub thinning
    }

    return { a, b, t: tEff, names, snowW, goldenW, cityW };
  }

  _buildChunk(cx, cz) {
    const size = T.chunkSize;
    const segs = T.chunkSegments;
    const geo = new THREE.PlaneGeometry(size, size, segs, segs);
    geo.rotateX(-Math.PI / 2); // XZ ground plane

    const pos = geo.attributes.position;
    const colors = new Float32Array(pos.count * 3);
    const originX = cx * size + size / 2;
    const originZ = cz * size + size / 2;
    const hStep = size / segs;
    const halfRoad = CONFIG.road.halfWidth;

    // per-vertex cached road query (shared by height + slope + shoulder):
    // one nearest() instead of the 5 lookups heightAt() would do per sample
    const roadNear = new Float32Array(pos.count);   // dist or -1
    const roadY = new Float32Array(pos.count);
    const bedCut = new Float32Array(pos.count);     // bed blend factor 0..1

    // Chunk-level openness probe: 5 opennessAt() samples (centre + 4
    // corners; 140 m covers the 45 m chunk half-diagonal plus the 95 m
    // band opennessAt() can be nonzero in) decide whether ANY vertex here
    // can be inside an overlook carve. Most chunks then skip the per-
    // vertex openness search entirely.
    const road = this.world.road;
    const openPotential =
      road.opennessAt(originX, originZ, 140) > 0 ||
      road.opennessAt(cx * size, cz * size, 140) > 0 ||
      road.opennessAt(cx * size + size, cz * size, 140) > 0 ||
      road.opennessAt(cx * size, cz * size + size, 140) > 0 ||
      road.opennessAt(cx * size + size, cz * size + size, 140) > 0;
    // openness distance fade, identical to Road.opennessAt()
    const openFade = (d, o) => o * (1 - smoothstep(halfRoad + 20, halfRoad + 90, d));

    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i) + originX;
      const z = pos.getZ(i) + originZ;

      // -- one road query per vertex, results cached for slope pass --
      const near = road.nearest(x, z, CONFIG.road.halfWidth + CONFIG.road.blendWidth + 4);
      let open = 0;
      if (near) {
        roadNear[i] = near.dist;
        roadY[i] = near.roadY - 0.02;
        bedCut[i] = 1 - smoothstep(halfRoad, halfRoad + CONFIG.road.blendWidth, near.dist);
        // same closest point + refined distance the 120 m search would
        // return → identical opennessAt() value, zero extra lookups
        open = openFade(near.dist, near.point.openness ?? 0);
      } else {
        roadNear[i] = -1;
        bedCut[i] = 0;
        // far vertices only pay the 95 m search on chunks near an open
        // chapter (95 m = the whole band opennessAt() can be nonzero in)
        if (openPotential) open = road.opennessAt(x, z, 95);
      }

      const base = this.baseHeight(x, z, open);
      let h = base;
      if (roadNear[i] >= 0) {
        // same blend as Road.bedHeight, minus the redundant query
        h = roadNear[i] <= halfRoad
          ? roadY[i]
          : roadY[i] + (base - roadY[i]) * (1 - bedCut[i]);
      }
      // town strip + destination city flattens — MUST match heightAt() or
      // the baked ground sits at natural height while buildings, streets
      // and the van use the flattened level (buildings floating in the
      // air). The cached road query only searched ~27 m, so a city-flatten
      // vertex needs its own 60 m search when the cache missed.
      const cw = this.cityWeight(x, z);
      if (cw > 0.35) {
        const n = roadNear[i] >= 0 ? near : road.nearest(x, z, 60);
        if (n) h += (n.roadY - 0.02 - h) * smoothstep(0.35, 0.55, cw) * smoothstep(55, 36, n.dist);
      }
      const df = this.world.destination?.flattenAt(x, z);
      if (df) h += (df.y - h) * df.w;
      pos.setY(i, h);
    }

    // slope + colouring pass: reuse the cached grid heights via finite
    // differences on the vertex grid (indices are laid out rows × cols)
    const cols = segs + 1;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i) + originX;
      const z = pos.getZ(i) + originZ;
      const ix = i % cols, iz = Math.floor(i / cols);
      const h = pos.getY(i);
      const hL = ix > 0 ? pos.getY(i - 1) : h;
      const hR = ix < cols - 1 ? pos.getY(i + 1) : h;
      const hD = iz > 0 ? pos.getY(i - cols) : h;
      const hU = iz < cols - 1 ? pos.getY(i + cols) : h;
      const slope = Math.hypot(hR - hL, hU - hD) / (2 * hStep);

      // ---- biome colours: blend the two dominant zone palettes ----
      const bio = this.biomeAt(x, z);
      const tint = fbm2(x * 0.02, z * 0.02, 2, this.world.seed + 9);
      _grassA.copy(bio.a.grassA).lerp(bio.a.grassB, tint);
      _grassB.copy(bio.b.grassA).lerp(bio.b.grassB, tint);
      C.copy(_grassA).lerp(_grassB, bio.t);
      _rock.copy(bio.a.rock).lerp(bio.b.rock, bio.t);

      // altitude: rocky above the treeline band
      C.lerp(_rock, smoothstep(B.treeLine + B.treeLineFade, B.treeLine + B.treeLineFade + 26, h) * 0.85);

      // rocky on steep faces
      C.lerp(_rock, smoothstep(0.35, 0.9, slope));

      // dirt shoulder right next to the tarmac (uses the cached query)
      if (roadNear[i] >= 0) {
        const shoulder = 1 - smoothstep(halfRoad, halfRoad + 2.8, roadNear[i]);
        _dirT.copy(bio.a.grassA).offsetHSL(0, -0.1, -0.12);
        C.lerp(_dirT, shoulder * 0.85);
      }

      colors[i * 3] = C.r;
      colors[i * 3 + 1] = C.g;
      colors[i * 3 + 2] = C.b;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.computeVertexNormals();

    const mesh = new THREE.Mesh(geo, this.material);
    mesh.position.set(originX, 0, originZ);
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    return mesh;
  }

  /**
   * Drop every built chunk whose centre lies within `radius` of (x, z) —
   * used when the spawn-biome choice changes so the ground recolours.
   */
  invalidateRadius(x, z, radius) {
    if (!this._scene) return;
    const size = T.chunkSize;
    for (const [key, mesh] of this.chunks) {
      const [cx, cz] = key.split('|').map(Number);
      const ccx = cx * size + size / 2, ccz = cz * size + size / 2;
      if (Math.hypot(ccx - x, ccz - z) > radius) continue;
      this._scene.remove(mesh);
      mesh.geometry.dispose();
      this.chunks.delete(key);
      this.chunkRoadS.delete(key);
    }
  }

  /**
   * A road point just grew into the world at arc length `s`. Any built
   * chunk near it that predates the road (chunkRoadS < s) baked without
   * the road-bed cut and would bury the tarmac — drop it so update()
   * rebuilds it with the road data. The 140 m reach covers the bed blend
   * (~27 m) and the openness carve band (≤ 95 m).
   */
  invalidateForRoadPoint(x, z, s) {
    if (!this._scene) return;
    const size = T.chunkSize;
    const reach = 140;
    const cx0 = Math.floor((x - reach) / size), cx1 = Math.floor((x + reach) / size);
    const cz0 = Math.floor((z - reach) / size), cz1 = Math.floor((z + reach) / size);
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cz = cz0; cz <= cz1; cz++) {
        const key = `${cx}|${cz}`;
        const builtS = this.chunkRoadS.get(key);
        if (builtS === undefined || builtS >= s) continue;
        const rx = Math.max(cx * size - x, 0, x - (cx + 1) * size);
        const rz = Math.max(cz * size - z, 0, z - (cz + 1) * size);
        if (Math.hypot(rx, rz) > reach) continue;
        const mesh = this.chunks.get(key);
        if (!mesh) continue;
        this._scene.remove(mesh);
        mesh.geometry.dispose();
        this.chunks.delete(key);
        this.chunkRoadS.delete(key);
      }
    }
  }

  /** Keep chunks around the player alive; build a few per frame. */
  update(playerPos, scene) {
    this._scene = scene;
    const size = T.chunkSize;
    const pcx = Math.floor(playerPos.x / size);
    const pcz = Math.floor(playerPos.z / size);
    const r = T.radius;

    // drop far chunks
    for (const [key, mesh] of this.chunks) {
      const [cx, cz] = key.split('|').map(Number);
      if (Math.abs(cx - pcx) > r + 1 || Math.abs(cz - pcz) > r + 1) {
        scene.remove(mesh);
        mesh.geometry.dispose();
        this.chunks.delete(key);
        this.chunkRoadS.delete(key);
      }
    }

    // queue missing chunks
    for (let cx = pcx - r; cx <= pcx + r; cx++) {
      for (let cz = pcz - r; cz <= pcz + r; cz++) {
        const key = `${cx}|${cz}`;
        if (!this.chunks.has(key) && !this.queue.some((q) => q.key === key)) {
          // prevention: grow the road until it covers this cell, so the
          // bake below always sees the road-bed cut (hairpin safety net —
          // invalidateForRoadPoint is the exact self-healing guarantee)
          this.world.road.ensureAround(cx * size + size / 2, cz * size + size / 2, 190);
          this.queue.push({ key, cx, cz, d2: (cx - pcx) ** 2 + (cz - pcz) ** 2 });
        }
      }
    }
    this.queue.sort((a, b) => b.d2 - a.d2); // pop nearest from the end

    let builds = this._prewarm ? 64 : T.buildsPerFrame; // build everything on first load
    while (builds-- > 0 && this.queue.length) {
      const q = this.queue.pop();
      if (!this.chunks.has(q.key)) {
        const mesh = this._buildChunk(q.cx, q.cz);
        this.chunks.set(q.key, mesh);
        this.chunkRoadS.set(q.key, this.world.road.s);
        scene.add(mesh);
      }
    }
    // only a running prewarm can switch itself off — a fresh queue later
    // must NOT re-trigger the 64-builds/frame rush (the freeze bug)
    if (this._prewarm) this._prewarm = this.queue.length > 0;
  }

  /** Block until all chunks in radius exist (used at startup). */
  ready() {
    return this.queue.length === 0;
  }
}
