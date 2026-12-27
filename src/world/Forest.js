/**
 * Forest.js — the endless forest around the road.
 *
 * forest.glb is a merged low-poly diorama (trees are welded into wide
 * canopy clumps), which looks broken when scattered as whole clumps.
 * So the forest is a hybrid:
 *
 *  - Procedural low-poly pines (trunk + stacked cones, vertex-coloured)
 *    form the backbone — they always read as trees and match the terrain.
 *  - Small compact components extracted from forest.glb (bushes / under-
 *    growth, 1–3 m) are scattered among the pines, so the user's asset
 *    still populates the world.
 *
 * Everything is drawn through a handful of InstancedMesh pools whose
 * instances are written round-robin as chunk-aligned batches stream in.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { makeRng, fbm2 } from '../utils/noise.js';
import { smoothstep } from '../utils/math.js';

const F = CONFIG.forest;

const TRUNK_COLOR = new THREE.Color('#6d4c33');
const FROST_TRUNK = new THREE.Color('#5d5148');
const CANOPY_COLORS = ['#2e5c2e', '#3a6b35', '#47682f', '#2a5033'];
// snow biome pines: canopy washed toward frosty blue-white
const FROST_COLORS = ['#7fa08f', '#9ab5a5', '#8aa898', '#a9c0b4'];

export class Forest {
  constructor(forestGltf, world) {
    this.world = world;
    this.chunks = new Map();
    this.pools = [];    // [{ mesh, next, capacity, isBush }]
    this.bushes = [];
    this.snowArchetypes = []; // pool indices usable only in the snow biome

    this.pines = this._makePines();
    this.frostedPines = this._makePines('frost'); // snow-biome variants
    this.bushes = forestGltf ? this._extractBushes(forestGltf) : [];
    this.snowTrees = []; // filled by attachSnowTrees()
    this.archetypes = [...this.pines, ...this.frostedPines, ...this.bushes];
    this._buildInstancePools();
  }

  /** Snow-dusted trees from the extracted snow_trees.glb — snow biome only. */
  attachSnowTrees(gltf) {
    if (!gltf || !this.pools.length) return;
    const found = [];
    gltf.scene.updateMatrixWorld(true);
    gltf.scene.traverse((o) => {
      if (o.isMesh && o.geometry?.attributes?.position && o.geometry.attributes.color) {
        const geo = o.geometry;
        // corrupt-index guard: snow_trees.glb has meshes whose index values
        // point past the position buffer — they would render garbage (or
        // throw on some drivers), so skip those meshes entirely
        if (geo.index) {
          const ia = geo.index.array;
          const limit = geo.attributes.position.count;
          for (let i = 0; i < ia.length; i++) {
            if (ia[i] >= limit) {
              console.warn(`[forest] skipped corrupt-index snow-tree mesh: ${o.name} (index ${ia[i]} >= ${limit} vertices)`);
              return;
            }
          }
        }
        // bounding box guard: compute if missing, skip broken geometries
        // instead of throwing (a missing bbox would kill world boot)
        if (!geo.boundingBox) geo.computeBoundingBox();
        if (geo.boundingBox && isFinite(geo.boundingBox.max.y)) found.push(geo);
        else console.warn('[forest] skipped a snow-tree mesh with no measurable bounds:', o.name);
      }
    });
    // trees arrive height-normalised and grounded from the extractor; keep
    // the ones inside the world's tree height band
    const before = this.archetypes.length;
    for (const geo of found) {
      const h = geo.boundingBox.max.y - geo.boundingBox.min.y;
      if (h < F.minHeight || h > F.maxHeight) continue;
      this.snowTrees.push(geo);
    }
    this.archetypes.push(...this.snowTrees);
    this._disposePools();
    this._buildInstancePools();
    // re-attach: the fresh meshes don't live in the scene yet
    if (this.scene) this.attach(this.scene);
    // pool identity changed → chunk bookkeeping is stale. Clearing makes
    // update() re-plant every chunk in range on the next frames, so frost
    // trees appear in already-planted chunks too (not just fresh ones).
    this.chunks.clear();
    this.snowArchetypes = [];
    // frosted pines (right after the regular pines) + snow trees (at the end)
    for (let i = this.pines.length; i < this.pines.length + this.frostedPines.length; i++) {
      this.snowArchetypes.push(i);
    }
    for (let i = before; i < this.archetypes.length; i++) this.snowArchetypes.push(i);
    console.log(`[forest] snow archetypes: ${this.frostedPines.length} frosted pines + ${this.snowTrees.length} snow trees`);
  }

  // ------------------------------------------------------------ pines

  /** One pine = merged trunk + stacked cones, as vertex-coloured geometry. */
  _makePine({ height, cones, color, trunkRatio, trunkColor }) {
    const parts = [];
    const trunkH = height * trunkRatio;
    const trunk = new THREE.CylinderGeometry(0.16, 0.26, trunkH, 5);
    trunk.translate(0, trunkH / 2, 0);
    parts.push({ geo: trunk, color: trunkColor || TRUNK_COLOR });

    const canopyH = height - trunkH * 0.5;
    const coneH = canopyH / cones;
    for (let i = 0; i < cones; i++) {
      const t = i / cones;                       // 0 bottom → 1 top
      const r = (height * 0.24) * (1 - t * 0.55); // taper
      const cone = new THREE.ConeGeometry(r, coneH * 1.25, 6);
      cone.translate(0, trunkH * 0.55 + coneH * (i + 0.5), 0);
      parts.push({ geo: cone, color: new THREE.Color(color) });
    }
    return this._mergeParts(parts);
  }

  _makePines(mode) {
    const rng = makeRng(this.world.seed + 999 + (mode === 'frost' ? 77 : 0));
    const pines = [];
    for (let i = 0; i < F.pineVariants; i++) {
      const height = 5.5 + i * 1.3 + rng() * 1.2;      // 5.5 … ~13 m
      const cones = 2 + Math.floor(rng() * 2.4);        // 2–3 cones
      const color = mode === 'frost'
        ? FROST_COLORS[i % FROST_COLORS.length]
        : CANOPY_COLORS[i % CANOPY_COLORS.length];
      const geo = this._makePine({
        height, cones, color, trunkRatio: 0.3,
        trunkColor: mode === 'frost' ? FROST_TRUNK : undefined,
      });
      pines.push(geo);
    }
    return pines;
  }

  /** Merge geometries with baked-in vertex colours (indexed or not). */
  _mergeParts(parts) {
    let vertCount = 0, idxCount = 0;
    for (const p of parts) {
      vertCount += p.geo.attributes.position.count;
      // non-indexed parts contribute one index per vertex
      idxCount += p.geo.index ? p.geo.index.count : p.geo.attributes.position.count;
    }
    const pos = new Float32Array(vertCount * 3);
    const nrm = new Float32Array(vertCount * 3);
    const col = new Float32Array(vertCount * 3);
    const idx = new Uint32Array(idxCount);
    let vOff = 0, iOff = 0;
    for (const p of parts) {
      const pa = p.geo.attributes.position.array;
      // L3: missing-normal guard — compute before reading .array
      // (mirrors carGeometry.js / RoadsideCars handling)
      if (!p.geo.attributes.normal) p.geo.computeVertexNormals();
      const na = p.geo.attributes.normal.array;
      const n = p.geo.attributes.position.count;
      pos.set(pa, vOff * 3);
      nrm.set(na, vOff * 3);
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
        // non-indexed: emit a sequential index run for this part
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
    return { geometry: geo, bbox: geo.boundingBox, isBush: false };
  }

  // ------------------------------------------------------------ bushes (from forest.glb)

  _extractBushes(gltf) {
    // forest.glb is already Y-up — no rotation bake needed
    const root = gltf.scene;
    root.updateMatrixWorld(true);

    const geometries = [];
    root.traverse((o) => {
      if (o.isMesh && o.geometry?.attributes?.position) {
        const geo = o.geometry.clone();
        geo.applyMatrix4(o.matrixWorld);
        geometries.push({ geo, material: o.material });
      }
    });

    const found = [];
    for (const { geo, material } of geometries) {
      const pos = geo.attributes.position;
      const index = geo.index?.array;
      const triCount = (index ? index.length : pos.count) / 3;

      // union-find over vertices: connected triangles form one component
      const parent = new Int32Array(pos.count);
      for (let i = 0; i < parent.length; i++) parent[i] = i;
      const find = (a) => {
        while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; }
        return a;
      };
      for (let t = 0; t < triCount; t++) {
        const a = index ? index[t * 3] : t * 3;
        const r1 = find(a), r2 = find(index ? index[t * 3 + 1] : t * 3 + 1), r3 = find(index ? index[t * 3 + 2] : t * 3 + 2);
        if (r1 !== r2) parent[r2] = r1;
        if (r1 !== r3) parent[r3] = r1;
      }

      const buckets = new Map();
      for (let t = 0; t < triCount; t++) {
        const r = find(index ? index[t * 3] : t * 3);
        if (!buckets.has(r)) buckets.set(r, []);
        buckets.get(r).push(t);
      }

      for (const tris of buckets.values()) {
        if (tris.length < 20) continue;
        const part = this._buildSubGeometry(geo, index, tris, material);
        const h = part.bbox.max.y - part.bbox.min.y;
        const w = Math.max(part.bbox.max.x - part.bbox.min.x, part.bbox.max.z - part.bbox.min.z);
        // bush-shaped: low, compact, not too tiny
        if (h >= 1.1 && h <= 3.4 && w >= 0.9 && w <= 4.2 && h <= w * 1.35) {
          part.isBush = true;
          found.push(part);
        }
      }
    }

    // widest variety first, cap the count
    found.sort((a, b) => (b.bbox.max.y - b.bbox.min.y) - (a.bbox.max.y - a.bbox.min.y));
    const chosen = found.slice(0, F.bushVariants);
    console.log(`[forest] extracted ${found.length} bush components from forest.glb, using ${chosen.length}`);
    return chosen;
  }

  _buildSubGeometry(geo, index, tris, material = null) {
    const src = geo.attributes;
    const remap = new Map();
    const outIndex = new Uint32Array(tris.length * 3);
    let nextVert = 0;
    const positions = [], normals = [], uvs = [];

    const pushVert = (vi, t, c) => {
      let mapped = remap.get(vi);
      if (mapped === undefined) {
        mapped = nextVert++;
        remap.set(vi, mapped);
        positions.push(src.position.getX(vi), src.position.getY(vi), src.position.getZ(vi));
        if (src.normal) normals.push(src.normal.getX(vi), src.normal.getY(vi), src.normal.getZ(vi));
        if (src.uv) uvs.push(src.uv.getX(vi), src.uv.getY(vi));
      }
      outIndex[t * 3 + c] = mapped;
    };
    for (let t = 0; t < tris.length; t++) {
      for (let c = 0; c < 3; c++) {
        pushVert(index ? index[tris[t] * 3 + c] : tris[t] * 3 + c, t, c);
      }
    }

    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    if (normals.length) out.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    if (uvs.length) out.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    out.setIndex(new THREE.BufferAttribute(outIndex, 1));
    out.computeVertexNormals();
    out.computeBoundingBox();

    // ground + centre
    const bb = out.boundingBox;
    const cx = (bb.min.x + bb.max.x) / 2, cz = (bb.min.z + bb.max.z) / 2;
    out.translate(-cx, -bb.min.y, -cz);
    out.computeBoundingBox();
    // keep the source mesh's material so extracted bushes render with
    // their own GLB colours/texture (the pool falls back to a plain green
    // only when the source had none)
    return { geometry: out, material: material ?? geo.material ?? null, bbox: out.boundingBox };
  }

  // ------------------------------------------------------------ instancing

  _buildInstancePools() {
    this.pools = this.archetypes.map((t) => {
      const material = t.isBush
        ? (t.material ?? new THREE.MeshStandardMaterial({ color: 0x3f6a33, roughness: 1 }))
        : new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 });
      const mesh = new THREE.InstancedMesh(t.geometry, material, F.instancesPerArchetype);
      mesh.count = 0;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      return { mesh, next: 0, capacity: F.instancesPerArchetype, isBush: t.isBush };
    });
  }

  /**
   * Dispose the current InstancedMesh pools (geometries are kept — they are
   * the archetypes — but meshes, materials and GPU instance buffers are
   * released). Called before a pool rebuild so attachSnowTrees can't leak a
   * whole stale pool set per call.
   */
  _disposePools() {
    for (const p of this.pools) {
      p.mesh.removeFromParent();
      p.mesh.dispose(); // frees the instanceMatrix InstancedBufferAttribute
      // vertex-coloured pools get a private material; bush pools may share
      // the archetype's material — only dispose what we created
      if (!p.isBush) p.mesh.material.dispose();
    }
    this.pools = [];
  }

  /**
   * Replant from scratch: zero every pool instance (scale 0 — a freed slot
   * keeps its last matrix otherwise), reset counts/next indices, and clear
   * the planted-chunk record so update() re-plants every chunk in range.
   * Called by World.setSpawnBiome on a real biome change, so the spawn
   * area repopulates with the new biome's trees (mirrors city.reset()).
   */
  reset() {
    const zero = new THREE.Matrix4().makeScale(0, 0, 0);
    for (const p of this.pools) {
      for (let i = 0; i < p.capacity; i++) p.mesh.setMatrixAt(i, zero);
      p.mesh.count = 0;
      p.next = 0;
      p.dirty = true;
      p.mesh.instanceMatrix.needsUpdate = true;
    }
    this.chunks.clear();
  }

  attach(scene) {
    this.scene = scene;
    for (const p of this.pools) scene.add(p.mesh);
  }

  _writeInstance(poolIdx, matrix) {
    const p = this.pools[poolIdx];
    p.mesh.setMatrixAt(p.next, matrix);
    p.next = (p.next + 1) % p.capacity;
    p.mesh.count = Math.min(p.mesh.count + 1, p.capacity);
    p.dirty = true; // flushed once per update() — never per instance
  }

  // ------------------------------------------------------------ streaming

  update(playerPos) {
    const size = CONFIG.terrain.chunkSize;
    const r = CONFIG.terrain.radius - 1;
    const pcx = Math.floor(playerPos.x / size);
    const pcz = Math.floor(playerPos.z / size);

    for (const key of this.chunks.keys()) {
      const [cx, cz] = key.split('|').map(Number);
      if (Math.abs(cx - pcx) > r + 1 || Math.abs(cz - pcz) > r + 1) this.chunks.delete(key);
    }

    for (let cx = pcx - r; cx <= pcx + r; cx++) {
      for (let cz = pcz - r; cz <= pcz + r; cz++) {
        const key = `${cx}|${cz}`;
        if (this.chunks.has(key)) continue;
        this.chunks.set(key, true);
        this._plantChunk(cx, cz, size);
      }
    }

    // batch: one upload per pool per frame at most
    for (const p of this.pools) {
      if (p.dirty) {
        p.mesh.instanceMatrix.needsUpdate = true;
        p.dirty = false;
      }
    }
  }

  _plantChunk(cx, cz, size) {
    // grow the road until it covers this chunk before planting: candidates
    // below query road.nearest/opennessAt, and a chunk planted before the
    // road reached it would leave trees standing on the tarmac forever
    // (instances are ring-buffered — they can't be removed retroactively)
    this.world.road.ensureAround(cx * size + size / 2, cz * size + size / 2, 190);
    const rng = makeRng((cx * 73856093) ^ (cz * 19349663) ^ this.world.seed);
    const area = size * size;
    const target = Math.round(area * F.density / 100);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    const scaleV = new THREE.Vector3();
    const posV = new THREE.Vector3();
    const half = CONFIG.road.halfWidth;
    const pineCount = this.pines.length;
    const total = this.archetypes.length;

    for (let i = 0; i < target * 2 && total; i++) {
      const x = (cx + rng()) * size;
      const z = (cz + rng()) * size;

      // destination city: the fixed town site + exit corridor stay clear
      if (this.world.destination?.contains(x, z, 8)) continue;

      // biome noise: dense forest patches vs open meadows
      const biome = fbm2(x * F.clumpScale, z * F.clumpScale, 2, this.world.seed + 300);
      if (biome < F.clumpThreshold) continue;

      const near = this.world.road.nearest(x, z, half + F.keepOffRoad + 2);
      if (near && near.dist < half + F.keepOffRoad) continue;

      const h = this.world.terrain.heightAt(x, z);
      const hSide = this.world.terrain.heightAt(x + 2, z + 2);
      if (Math.abs(hSide - h) > F.maxSlope * 2.8) continue;

      // treeline: trees thin out and shrink toward the alpine cutoff so
      // the road regularly breaks out onto open viewpoints
      const B = CONFIG.biomes;
      if (h > B.treeLine - B.treeLineFade) {
        // deterministic fade probability from position (not the rng stream,
        // so rejected candidates don't shift the rest of the chunk)
        const fade = smoothstep(B.treeLine - B.treeLineFade, B.treeLine + B.treeLineFade, h);
        if (fbm2(x * 0.05, z * 0.05, 1, this.world.seed + 808) < fade) continue;
      }
      // overlook chapters keep their views clear: skip most trees near
      // open road sections
      const open = this.world.road.opennessAt(x, z);
      if (open > 0.05 && fbm2(x * 0.03, z * 0.03, 1, this.world.seed + 909) < open) continue;

      // golden (dry foothill) zones thin the pines — sparse scrub reads
      // drier than dense dark-green forest
      const goldenW = this.world.terrain.biomeAt(x, z).goldenW;
      if (goldenW > 0.1 && fbm2(x * 0.04, z * 0.04, 1, this.world.seed + 717) < goldenW * 0.55) continue;

      // city zones are built-up ground: trees give way to buildings
      const cityW = this.world.cityWeightAt(x, z);
      if (cityW > 0.5) continue; // town proper — no forest trees at all
      if (cityW > 0.05 && fbm2(x * 0.05, z * 0.05, 1, this.world.seed + 616) < cityW * 0.92) continue;

      // snow zones: frosted pines + extracted snow trees instead of the
      // summer greenery
      const snowW = this.world.terrain.biomeAt(x, z).snowW;
      const bush = snowW <= 0.45 && rng() < 0.18 && this.bushes.length > 0;
      let arch;
      if (!bush && snowW > 0.45 && this.snowArchetypes.length) {
        arch = this.snowArchetypes[Math.floor(rng() * this.snowArchetypes.length)];
      } else {
        arch = bush
          ? this.pines.length + this.frostedPines.length + Math.floor(rng() * this.bushes.length)
          : Math.floor(rng() * this.pines.length);
      }

      const s = F.scaleMin + rng() * (F.scaleMax - F.scaleMin);
      const bushScale = bush ? 0.9 + rng() * 0.8 : 1;
      posV.set(x, h - 0.15, z);
      q.setFromAxisAngle(up, rng() * Math.PI * 2);
      scaleV.set(s, s * (0.9 + rng() * 0.25), s).multiplyScalar(bushScale);
      m.compose(posV, q, scaleV);
      this._writeInstance(arch, m);
    }
  }
}
