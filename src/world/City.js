/**
 * City.js — the rare demo "city" biome (experimental).
 *
 * Surfaces only where the sparse city noise field spikes (see CONFIG.city;
 * World.cityWeightAt / Terrain.biomeAt own the field — ?city=1 forces it
 * on along the whole road for testing). Inside a city stretch the road
 * gains:
 *
 *  - buildings extracted from assets/models/buildings.glb (restaurant /
 *    shop / pizza / cafe / burger / cinema; the mall is retired) AND from
 *    the meshopt-compressed city_pack.glb (bld_A-D + street trees, ORIGINAL
 *    scale, per-material textures kept) — arranged as two continuous
 *    main-street rows along the road: fronts face the road 13 m from the
 *    centreline with 2-6 m gaps, in a fixed order, and each plot flattens
 *    the terrain beneath it
 *  - streetlights extracted from road_with_cars_cartoon_style.glb
 *    (Cylinder_* / post_* subtrees, Stold fixture + FrontFara lens) with
 *    an emissive lamp-head glow dot per light
 *  - city street strips (the Road_63 street surface) as plazas
 *  - NPC pedestrians — simple low-poly placeholders, CITY ONLY (never
 *    planted in wilderness biomes) — that shuffle along the sidewalks
 *
 * Everything is fail-soft: a missing GLB, subtree, or material logs a
 * warning and that element is simply absent; the game never breaks.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { makeRng } from '../utils/noise.js';
import { clamp } from '../utils/math.js';
import { extractNpcGeometry, NPC_NAMES } from './carGeometry.js';

const C = CONFIG.city;
const R = CONFIG.road;

// building subtree names in buildings.glb (Pizza's tables/light/board are
// siblings of the shell node, so the pizza pool merges all four) + the
// verified front axis in baked space (top-view analysis: restaurant/shop/
// pizza/cafe/cinema modelled facing +X, burger facing +Z). The
// ShoppingCenter (mall) is retired — it doesn't fit the main-street row.
const BUILDING_DEFS = [
  ['restaurant', ['RestaurantBuilding'], 'X'],
  ['shop', ['ShopBuilding'], 'X'],
  ['pizza', ['PizzaBuilding', 'PizzaTables', 'PizzaLight', 'PizzaBoard'], 'X'],
  ['burger', ['BurgerBuilding'], 'Z'],
  ['cafe', ['CafeBuilding'], 'X'],
  ['cinema', ['Cinema'], 'X'],
];

// city_pack.glb root nodes — kitbash buildings kept at ORIGINAL scale (the
// node transforms carry the real-world size; fronts verified facing +Z)
const PACK_DEFS = ['bld_A', 'bld_B', 'bld_C', 'bld_D', 'tree'];

// main-street order along the road (cyclic). Every entry is distinct, so
// a building can never repeat twice in a row — even across the wrap.
const ROW_ORDER = [
  'restaurant', 'shop', 'bld_A', 'bld_B', 'bld_C', 'bld_D',
  'pizza', 'cafe', 'burger', 'cinema',
];

const NPC_SHIRTS = ['#c94f4f', '#4f7ec9', '#d8a13c'];
const SKIN = new THREE.Color('#e0b08c');
const PANTS = new THREE.Color('#3a3f4a');

export class City {
  constructor(buildingsGltf, carsGltf, cityPackGltf, world, npcsGltf = null) {
    this.world = world;
    this._buildingsScene = buildingsGltf?.scene ?? null; // extractProto source
    this._packScene = cityPackGltf?.scene ?? null;       // extractProto source
    this._npcsScene = npcsGltf?.scene ?? null;           // NPC characters pack
    this._npcGeos = new Map();                           // npcGeometry cache
    this._protos = new Map();  // extractProto cache — destination city reuses
    this.pools = {};       // name -> { mesh, next, cap, dirty, width, depth }
    this.glowPools = [];   // emissive lamp-head dots (paired with lights)
    this.npcs = [];        // tracked, animated pedestrians
    this._placed = [];     // planted row footprints — bend-overlap gate
    this._plantedUpTo = 10;
    this._rowL = { s: null, idx: 0, skips: 0 }; // left-side main-street row
    this._rowR = { s: null, idx: 0, skips: 0 }; // right-side main-street row
    this._lastCityS = -Infinity; // arc of the last in-city point (stretch detect)
    this._lastLightS = -Infinity;
    this._lastNpcS = -Infinity;
    this._lastStreetS = -Infinity;
    this._lightSide = 1;
    this._scratch = {
      m: new THREE.Matrix4(), q: new THREE.Quaternion(), pos: new THREE.Vector3(),
      scale: new THREE.Vector3(), zero: new THREE.Vector3(0, 0, 0),
    };
    this._ok = false;
    this._buildPools(buildingsGltf, carsGltf, cityPackGltf);
  }

  // ------------------------------------------------------------ extraction

  /**
   * Merge a subtree's meshes keeping uv (textured pipeline), skipping
   * Collider_* physics nodes. Returns { geometry, material } or null.
   */
  _extractTextured(scene, nodeNames, opt = {}) {
    const roots = [];
    scene.updateMatrixWorld(true);
    scene.traverse((o) => {
      if (o.name && nodeNames.includes(o.name)) roots.push(o);
    });
    if (!roots.length) {
      console.warn(`[city] buildings.glb has none of: ${nodeNames.join(', ')} — skipped`);
      return null;
    }
    const geos = [];
    let material = null;
    for (const root of roots) {
      const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
      root.traverse((o) => {
        if (!o.isMesh || !o.geometry?.attributes?.position) return;
        if (/^Collider/i.test(o.name)) return; // physics helper, not visual
        const g = o.geometry.clone();
        g.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld));
        if (!g.attributes.normal) g.computeVertexNormals();
        if (g.attributes.uv) geos.push(g);
        const m = Array.isArray(o.material) ? o.material[0] : o.material;
        if (m?.map && !material) material = m;
      });
    }
    if (!geos.length) {
      console.warn(`[city] "${nodeNames[0]}" has no usable textured meshes — skipped`);
      return null;
    }
    const geometry = this._mergeGeos(geos);
    // normalise: longest dimension → ~16 m, ground, centre
    geometry.computeBoundingBox();
    const size = geometry.boundingBox.getSize(new THREE.Vector3());
    const scale = clamp((opt.targetSize ?? 16) / Math.max(size.x, size.y, size.z, 0.01), 0.4, 3);
    geometry.scale(scale, scale, scale);
    geometry.computeBoundingBox();
    const bb = geometry.boundingBox;
    geometry.translate(
      -(bb.min.x + bb.max.x) / 2, -bb.min.y, -(bb.min.z + bb.max.z) / 2,
    );
    geometry.computeBoundingBox();
    return {
      geometry,
      material: material
        ? material.clone()
        : new THREE.MeshStandardMaterial({ color: 0x9aa0a6, roughness: 0.9 }),
    };
  }

  /**
   * city_pack.glb node extraction: bake the FULL world transform (pack
   * nodes carry their real scale, and bld_B a Blender Z-up rotation) into
   * the vertices, keep EVERY material + texture (per-material merge runs
   * become draw groups on one geometry), centre on X/Z, drop min Y to 0,
   * and KEEP the original scale — no normalisation. Returns
   * { geometry, materials, width, depth } or null.
   */
  _extractPackNode(scene, nodeName) {
    const roots = [];
    scene.updateMatrixWorld(true);
    scene.traverse((o) => { if (o.name === nodeName) roots.push(o); });
    if (!roots.length) {
      console.warn(`[city] city_pack.glb has no node "${nodeName}" — skipped`);
      return null;
    }
    const parts = [];
    for (const root of roots) {
      root.traverse((o) => {
        if (!o.isMesh || !o.geometry?.attributes?.position) return;
        if (/^Collider/i.test(o.name)) return;
        // city_pack.glb uses quantized, INTERLEAVED attributes — applyMatrix4
        // (and the plain .array merges below) need standard float buffers, so
        // rebuild position/normal/uv via the typed getters first
        const g = o.geometry.clone();
        const srcPos = g.attributes.position;
        const n = srcPos.count;
        const fPos = new Float32Array(n * 3);
        for (let k = 0; k < n; k++) {
          fPos[k * 3] = srcPos.getX(k);
          fPos[k * 3 + 1] = srcPos.getY(k);
          fPos[k * 3 + 2] = srcPos.getZ(k);
        }
        g.setAttribute('position', new THREE.BufferAttribute(fPos, 3));
        if (g.attributes.normal) {
          const srcNrm = g.attributes.normal;
          const fNrm = new Float32Array(n * 3);
          for (let k = 0; k < n; k++) {
            fNrm[k * 3] = srcNrm.getX(k);
            fNrm[k * 3 + 1] = srcNrm.getY(k);
            fNrm[k * 3 + 2] = srcNrm.getZ(k);
          }
          g.setAttribute('normal', new THREE.BufferAttribute(fNrm, 3));
        } else {
          g.computeVertexNormals();
        }
        if (g.attributes.uv) {
          const srcUv = g.attributes.uv;
          const fUv = new Float32Array(n * 2);
          for (let k = 0; k < n; k++) {
            fUv[k * 2] = srcUv.getX(k);
            fUv[k * 2 + 1] = srcUv.getY(k);
          }
          g.setAttribute('uv', new THREE.BufferAttribute(fUv, 2));
        } else {
          return; // textured pipeline needs UVs
        }
        g.applyMatrix4(o.matrixWorld); // full world bake — size + orientation included
        const m = Array.isArray(o.material) ? o.material[0] : o.material;
        parts.push({ geo: g, material: m });
      });
    }
    if (!parts.length) {
      console.warn(`[city] "${nodeName}" has no usable textured meshes — skipped`);
      return null;
    }
    // group by material so each texture survives the merge
    const byMat = new Map();
    for (const p of parts) {
      if (!byMat.has(p.material)) byMat.set(p.material, []);
      byMat.get(p.material).push(p.geo);
    }
    let vCount = 0, iCount = 0;
    for (const geos of byMat.values()) {
      for (const g of geos) {
        vCount += g.attributes.position.count;
        iCount += g.index ? g.index.count : g.attributes.position.count;
      }
    }
    const pos = new Float32Array(vCount * 3);
    const nrm = new Float32Array(vCount * 3);
    const uv = new Float32Array(vCount * 2);
    const idx = new Uint32Array(iCount);
    const materials = [];
    const groups = [];
    let vOff = 0, iOff = 0;
    for (const [mat, geos] of byMat) {
      const gStart = iOff;
      for (const g of geos) {
        const n = g.attributes.position.count;
        pos.set(g.attributes.position.array, vOff * 3);
        nrm.set(g.attributes.normal.array, vOff * 3);
        uv.set(g.attributes.uv.array, vOff * 2);
        if (g.index) {
          const ia = g.index.array;
          for (let i = 0; i < ia.length; i++) idx[iOff + i] = ia[i] + vOff;
          iOff += ia.length;
        } else {
          for (let i = 0; i < n; i++) idx[iOff + i] = vOff + i;
          iOff += n;
        }
        vOff += n;
        g.dispose();
      }
      groups.push([gStart, iOff - gStart, materials.length]);
      materials.push(
        mat
          ? mat.clone()
          : new THREE.MeshStandardMaterial({ color: 0x9aa0a6, roughness: 0.9 }),
      );
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geometry.setIndex(new THREE.BufferAttribute(idx, 1));
    for (const [start, count, mi] of groups) geometry.addGroup(start, count, mi);
    // centre on X/Z, ground at min Y = 0 — original scale untouched
    geometry.computeBoundingBox();
    const bb = geometry.boundingBox;
    geometry.translate(
      -(bb.min.x + bb.max.x) / 2, -bb.min.y, -(bb.min.z + bb.max.z) / 2,
    );
    geometry.computeBoundingBox();
    const size = geometry.boundingBox.getSize(new THREE.Vector3());
    return { geometry, materials, width: size.x, depth: size.z };
  }

  /** Merge buffers keeping position/normal/uv (indexed or not). */
  _mergeGeos(geos) {
    let vCount = 0, iCount = 0;
    for (const g of geos) {
      vCount += g.attributes.position.count;
      iCount += g.index ? g.index.count : g.attributes.position.count;
    }
    const pos = new Float32Array(vCount * 3);
    const nrm = new Float32Array(vCount * 3);
    const uv = new Float32Array(vCount * 2);
    const idx = new Uint32Array(iCount);
    let vOff = 0, iOff = 0;
    for (const g of geos) {
      const n = g.attributes.position.count;
      pos.set(g.attributes.position.array, vOff * 3);
      nrm.set(g.attributes.normal.array, vOff * 3);
      if (g.attributes.uv) uv.set(g.attributes.uv.array, vOff * 2);
      if (g.index) {
        const ia = g.index.array;
        for (let i = 0; i < ia.length; i++) idx[iOff + i] = ia[i] + vOff;
        iOff += ia.length;
      } else {
        for (let i = 0; i < n; i++) idx[iOff + i] = vOff + i;
        iOff += n;
      }
      vOff += n;
      g.dispose();
    }
    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    out.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    out.setIndex(new THREE.BufferAttribute(idx, 1));
    out.computeBoundingBox();
    return out;
  }

  /**
   * Vertex-coloured prop extraction (streetlights, street strips) from the
   * traffic GLB — same conventions as carGeometry.extractCarGeometry but
   * without vehicle-specific flips. Returns { geometry, lampOffsets } where
   * lampOffsets is an array of bright-lens head centroids (streetlights) or null.
   */
  _extractProp(scene, prefix, height) {
    if (!scene) return null;
    scene.updateMatrixWorld(true);
    let root = null;
    // names are exported like "Cylinder_719" / "post.001_726" — match the
    // prefix followed by a separator (dot/underscore) or end of string
    const re = new RegExp(`^${prefix}(?:[._]|$)`);
    scene.traverse((o) => {
      if (!root && o.name && re.test(o.name)) root = o;
    });
    if (!root) return null;
    const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
    const FALLBACK = new THREE.Color('#8a8f94');
    const parts = [];
    root.traverse((o) => {
      if (!o.isMesh || !o.geometry?.attributes?.position) return;
      const g = o.geometry.clone();
      g.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld));
      if (!g.attributes.normal) g.computeVertexNormals();
      const m = Array.isArray(o.material) ? o.material[0] : o.material;
      const color = (m && m.color) ? m.color.clone() : FALLBACK.clone();
      const lum = Math.max(color.r, color.g, color.b);
      if (lum < 0.06) color.setScalar(0.13);
      parts.push({ geo: g, color });
    });
    if (!parts.length) return null;
    // merge with vertex colours (indexed or not)
    let vCount = 0, iCount = 0;
    for (const p of parts) {
      vCount += p.geo.attributes.position.count;
      iCount += p.geo.index ? p.geo.index.count : p.geo.attributes.position.count;
    }
    const pos = new Float32Array(vCount * 3);
    const nrm = new Float32Array(vCount * 3);
    const col = new Float32Array(vCount * 3);
    const idx = new Uint32Array(iCount);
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

    // bright-lens centroids = lamp head positions (for the glow dots). The
    // lamp has TWO heads, so gather the bright vertices per side (x < 0 and
    // x > 0) separately — a single blended centroid across both heads lands
    // in the middle of the arm, NaN-free placement needs one dot per head.
    // y tracks each head's LOWEST bright vertex (the lens underside), so the
    // dot sits at the lamp head, not below it.
    let lampOffsets = null;
    const pa = geo.attributes.position, ca = geo.attributes.color;
    const maxY = geo.boundingBox.max.y;
    const acc = {
      neg: { x: 0, y: Infinity, z: 0, n: 0 },
      pos: { x: 0, y: Infinity, z: 0, n: 0 },
    };
    for (let i = 0; i < ca.count; i++) {
      const lum = Math.max(ca.getX(i), ca.getY(i), ca.getZ(i));
      if (lum > 0.55 && pa.getY(i) > maxY - 0.25 * (maxY - geo.boundingBox.min.y)) {
        const a = pa.getX(i) < 0 ? acc.neg : acc.pos;
        a.x += pa.getX(i);
        a.y = Math.min(a.y, pa.getY(i));
        a.z += pa.getZ(i);
        a.n++;
      }
    }
    const heads = [acc.neg, acc.pos].filter((a) => a.n > 2)
      .map((a) => new THREE.Vector3(a.x / a.n, a.y, a.z / a.n));
    if (heads.length) lampOffsets = heads;

    // normalise height, ground, centre
    const size = geo.boundingBox.getSize(new THREE.Vector3());
    const scale = height / Math.max(size.y, 0.01);
    geo.scale(scale, scale, scale);
    geo.computeBoundingBox();
    // clone BEFORE geo.translate: the final computeBoundingBox() below
    // overwrites this same Box3 in place, so a live reference would lose
    // the pre-translate values the lamp-head offsets need
    const bb = geo.boundingBox.clone();
    geo.translate(
      -(bb.min.x + bb.max.x) / 2, -bb.min.y, -(bb.min.z + bb.max.z) / 2,
    );
    geo.computeBoundingBox();
    // the glow dots must follow the geometry through the exact same
    // normalise/centre transform — multiplyScalar for the uniform scale,
    // then the identical translation (bb = the pre-translate box)
    if (lampOffsets) {
      for (const off of lampOffsets) {
        off.multiplyScalar(scale);
        off.x -= (bb.min.x + bb.max.x) / 2;
        off.y -= bb.min.y;
        off.z -= (bb.min.z + bb.max.z) / 2;
      }
    }
    return { geometry: geo, lampOffsets };
  }

  /**
   * One character geometry from the NPC pack (cached) — shared by the
   * city pools AND the delivery quest cast. Falls back to the procedural
   * placeholder in _makeNPC when the pack asset didn't load.
   */
  npcGeometry(index, fallbackShirt = '#c94f4f') {
    if (this._npcGeos.has(index)) return this._npcGeos.get(index);
    let geo = null;
    if (this._npcsScene) {
      geo = extractNpcGeometry(this._npcsScene, NPC_NAMES[index % NPC_NAMES.length], 1.75);
    }
    if (!geo) {
      geo = this._makeNPC(fallbackShirt, makeRng(0xC1700 ^ (index * 7919)));
    }
    this._npcGeos.set(index, geo);
    return geo;
  }

  /** Procedural low-poly pedestrian (~1.75 m), vertex-coloured. */
  _makeNPC(shirtHex, rng) {
    const parts = [];
    const push = (geo, color) => {
      const n = geo.attributes.position.count;
      const col = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        col[i * 3] = color.r; col[i * 3 + 1] = color.g; col[i * 3 + 2] = color.b;
      }
      geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      parts.push(geo);
    };
    // legs
    const legL = new THREE.BoxGeometry(0.09, 0.8, 0.11); legL.translate(-0.07, 0.4, 0);
    const legR = new THREE.BoxGeometry(0.09, 0.8, 0.11); legR.translate(0.07, 0.4, 0);
    push(legL, PANTS); push(legR, PANTS);
    // torso
    const torso = new THREE.BoxGeometry(0.3, 0.55, 0.18); torso.translate(0, 1.08, 0);
    push(torso, new THREE.Color(shirtHex));
    // arms
    const armL = new THREE.BoxGeometry(0.06, 0.5, 0.09); armL.translate(-0.19, 1.05, 0);
    const armR = new THREE.BoxGeometry(0.06, 0.5, 0.09); armR.translate(0.19, 1.05, 0);
    push(armL, new THREE.Color(shirtHex).offsetHSL(0, 0, -0.08));
    push(armR, new THREE.Color(shirtHex).offsetHSL(0, 0, -0.08));
    // head
    const head = new THREE.SphereGeometry(0.11, 6, 5); head.translate(0, 1.5, 0);
    push(head, SKIN);
    // merge (indexed parts, all share the layout)
    let vCount = 0, iCount = 0;
    for (const g of parts) {
      vCount += g.attributes.position.count;
      iCount += g.index ? g.index.count : g.attributes.position.count;
    }
    const pos = new Float32Array(vCount * 3), nrm = new Float32Array(vCount * 3);
    const col = new Float32Array(vCount * 3), idx = new Uint32Array(iCount);
    let vOff = 0, iOff = 0;
    for (const g of parts) {
      const n = g.attributes.position.count;
      pos.set(g.attributes.position.array, vOff * 3);
      nrm.set(g.attributes.normal.array, vOff * 3);
      col.set(g.attributes.color.array, vOff * 3);
      if (g.index) {
        const ia = g.index.array;
        for (let i = 0; i < ia.length; i++) idx[iOff + i] = ia[i] + vOff;
        iOff += ia.length;
      } else {
        for (let i = 0; i < n; i++) idx[iOff + i] = vOff + i;
        iOff += n;
      }
      vOff += n;
      g.dispose();
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeBoundingBox();
    void rng;
    return geo;
  }

  // ------------------------------------------------------------ pools

  /**
   * Extract + cache one building prototype by pool name — buildings.glb
   * shops or city_pack kitbash blocks (not 'tree'). The destination city
   * plants fixed rows from the same models. Returns
   * { geometry, material?, materials?, width, depth, frontAxis } or null.
   */
  extractProto(name) {
    if (this._protos.has(name)) return this._protos.get(name);
    let proto = null;
    const def = BUILDING_DEFS.find((d) => d[0] === name);
    if (def && this._buildingsScene) {
      const ext = this._extractTextured(this._buildingsScene, def[1]);
      if (ext) {
        const sz = ext.geometry.boundingBox.getSize(new THREE.Vector3());
        // width = facade length (along the front), depth = front-to-back —
        // same convention as _buildPools
        const width = def[2] === 'X' ? sz.z : sz.x;
        const depth = def[2] === 'X' ? sz.x : sz.z;
        proto = { geometry: ext.geometry, material: ext.material, width, depth, frontAxis: def[2] };
      }
    } else if (name !== 'tree' && PACK_DEFS.includes(name) && this._packScene) {
      const ext = this._extractPackNode(this._packScene, name);
      if (ext) {
        proto = { geometry: ext.geometry, materials: ext.materials, width: ext.width, depth: ext.depth, frontAxis: 'Z' };
      }
    }
    this._protos.set(name, proto);
    return proto;
  }

  _buildPools(buildingsGltf, carsGltf, cityPackGltf) {
    let built = 0;
    const BUILDING_CAP = 24; // row slots per type — ring-evicts far behind

    // ---- buildings (textured, one pool per type) ----
    if (buildingsGltf?.scene) {
      for (const [name, nodeNames, frontAxis] of BUILDING_DEFS) {
        const ext = this._extractTextured(buildingsGltf.scene, nodeNames);
        if (!ext) continue;
        const sz = ext.geometry.boundingBox.getSize(new THREE.Vector3());
        // width = facade length (along the front), depth = front-to-back —
        // for +X-front models the facade runs along Z
        const width = frontAxis === 'X' ? sz.z : sz.x;
        const depth = frontAxis === 'X' ? sz.x : sz.z;
        this._makePool(name, ext.geometry, ext.material, BUILDING_CAP, false, width, depth, frontAxis);
        built++;
      }
    } else {
      console.warn('[city] no buildings asset — city buildings disabled');
    }

    // ---- city_pack kitbash buildings + street trees (original scale) ----
    if (cityPackGltf?.scene) {
      for (const nodeName of PACK_DEFS) {
        const ext = this._extractPackNode(cityPackGltf.scene, nodeName);
        if (!ext) continue;
        const isTree = nodeName === 'tree';
        this._makePool(nodeName, ext.geometry, ext.materials, isTree ? 48 : BUILDING_CAP,
          false, ext.width, ext.depth, 'Z');
        built++;
      }
    } else {
      console.warn('[city] no city_pack asset — pack buildings/street trees disabled');
    }

    // ---- streetlights + street strips (from the traffic GLB) ----
    if (carsGltf?.scene) {
      const lightVariants = [];
      // NOTE: only Cylinder_* — "post_*" is a mailbox, not a streetlight
      for (const prefix of ['Cylinder']) {
        const ext = this._extractProp(carsGltf.scene, prefix, C.lightHeight);
        if (ext) lightVariants.push(ext);
      }
      if (lightVariants.length) {
        const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.3 });
        for (let i = 0; i < lightVariants.length; i++) {
          const name = `light${i}`;
          const LIGHT_CAP = 24;
          this._makePool(name, lightVariants[i].geometry, mat, LIGHT_CAP, true);
          // emissive lamp-head glow dots (unlit — read as "on" at any hour).
          // TWO heads per lamp → two dots per light slot: glow slots 2i/2i+1
          // pair with light slot i, so a skipped/partial placement can never
          // desync pairing — unused slots stay at scale 0 and render nothing
          const GLOW_CAP = LIGHT_CAP * 2;
          const glow = new THREE.InstancedMesh(
            new THREE.SphereGeometry(0.16, 6, 5),
            new THREE.MeshBasicMaterial({ color: 0xffdf9e }),
            GLOW_CAP,
          );
          glow.count = GLOW_CAP;
          glow.frustumCulled = false;
          glow.visible = false; // invisible until the first lamp arms its dots
          const zeroM = new THREE.Matrix4().makeScale(0, 0, 0);
          for (let gi = 0; gi < GLOW_CAP; gi++) glow.setMatrixAt(gi, zeroM);
          glow.instanceMatrix.needsUpdate = true;
          this.glowPools.push({ mesh: glow, next: 0, cap: GLOW_CAP, dirty: false, paired: name, lamps: lightVariants[i].lampOffsets });
          built++;
        }
        console.log(`[city] ${lightVariants.length} streetlight variants extracted`);
      } else {
        console.warn('[city] no streetlight subtrees (Cylinder_*/post_*) in the traffic GLB — streetlights skipped');
      }

      const street = this._extractProp(carsGltf.scene, 'Road_63', 0.2);
      if (street) {
        this._makePool('street', street.geometry, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 }), 8, false);
        built++;
      } else {
        console.warn('[city] no Road_63 street subtree in the traffic GLB — street strips skipped');
      }
    } else {
      console.warn('[city] no traffic asset — streetlights/streets disabled');
    }

    // ---- NPCs (characters pack; falls back to the procedural
    //      placeholders when the pack asset is missing) ----
    // Pack allocation: indices 2-4 walk the city biome (0-1 belong to the
    // roadside broken-down bystanders, 5-7 to the delivery quest cast,
    // 10+ to traffic drivers).
    if (C.npcCount > 0) {
      for (let i = 0; i < NPC_SHIRTS.length; i++) {
        const geo = this.npcGeometry(i + 2, NPC_SHIRTS[i]);
        this._makePool(`npc${i}`, geo,
          new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 }),
          C.npcCount, true);
        built++;
      }
    }

    if (built > 0) {
      this._ok = true;
      console.log(`[city] ${built} pools ready (buildings / lights / streets / NPCs)`);
    } else {
      console.warn('[city] nothing could be extracted — city biome disabled');
    }
  }

  _makePool(name, geo, material, cap, dynamic, width = 0, depth = 0, frontAxis = 'Z') {
    const mesh = new THREE.InstancedMesh(geo, material, cap);
    mesh.count = cap;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    if (dynamic) mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    // start fully hidden: zero-scale every slot until planted, and keep the
    // whole mesh invisible until _place claims the first instance
    mesh.visible = false;
    const z = new THREE.Matrix4().makeScale(0, 0, 0);
    for (let i = 0; i < cap; i++) mesh.setMatrixAt(i, z);
    mesh.instanceMatrix.needsUpdate = true;
    // width/depth = the footprint the row layout spaces buildings with;
    // frontAxis = the baked-space direction the front facade faces
    this.pools[name] = { mesh, next: 0, cap, dirty: false, width, depth, frontAxis };
  }

  attach(scene) {
    for (const p of Object.values(this.pools)) scene.add(p.mesh);
    for (const g of this.glowPools) scene.add(g.mesh);
  }

  /**
   * Wipe all plantings back to the freshly-attached state (spawn biome
   * actually changed): replant progress, npcs, and every pool/glow slot
   * back to hidden zero-scale so the new biome starts clean.
   */
  reset() {
    this._plantedUpTo = 10;
    this._rowL = { s: null, idx: 0, skips: 0 };
    this._rowR = { s: null, idx: 0, skips: 0 };
    this._lastCityS = -Infinity;
    this._lastLightS = -Infinity;
    this._lastNpcS = -Infinity;
    this._lastStreetS = -Infinity;
    this._lightSide = 1;
    this.npcs.length = 0;
    this._placed.length = 0; // footprints of planted rows — replant starts clean
    const z = new THREE.Matrix4().makeScale(0, 0, 0);
    for (const p of Object.values(this.pools)) {
      for (let i = 0; i < p.cap; i++) p.mesh.setMatrixAt(i, z);
      p.mesh.instanceMatrix.needsUpdate = true;
      p.mesh.visible = false; // replant shows it again on the first _place
      p.next = 0;
      p.dirty = false;
    }
    for (const g of this.glowPools) {
      for (let i = 0; i < g.cap; i++) g.mesh.setMatrixAt(i, z);
      g.mesh.instanceMatrix.needsUpdate = true;
      g.mesh.visible = false;
      g.next = 0;
      g.dirty = false;
    }
  }

  _place(name, x, y, z, yaw, s = 1, pitch = 0, roll = 0) {
    const p = this.pools[name];
    if (!p) return;
    const sc = this._scratch;
    sc.pos.set(x, y, z);
    sc.q.setFromEuler(new THREE.Euler(pitch, yaw, roll, 'YXZ'));
    sc.scale.set(s, s, s);
    sc.m.compose(sc.pos, sc.q, sc.scale);
    p.mesh.setMatrixAt(p.next, sc.m);
    p.mesh.visible = true; // first placement unhides the whole pool
    p.next = (p.next + 1) % p.cap;
    p.dirty = true;
    return p; // caller can use the claimed slot (for paired glow dots)
  }

  // ------------------------------------------------------------ planting

  update(playerPos, playerIndex, dt = 1 / 60) {
    if (!this._ok) return;
    const road = this.world.road;
    const points = road.points;
    const upto = points.length - 6;
    const playerS = road.sAt(Math.min(playerIndex ?? 8, points.length - 1));
    // NOTE: no distance-based pruning of _placed — boxes leave the list only
    // when their pool slot is ring-evicted (see _advanceRow), so the list
    // always matches the visible buildings exactly
    let i = Math.max(this._plantedUpTo, 10);
    if (upto > i) {
      let inCity = false;
      while (i < upto) {
        const p = points[i];
        const s = road.sAt(i);
        const cw = this.world.cityWeightAt(p.x, p.z);
        inCity = cw > 0.5;
        if (!inCity) { i++; continue; }

        // ---- main-street building rows ----
        if (s - this._lastCityS > 120) {
          // a new town stretch (or the very first) — restart both rows a
          // little way in so nothing plants at the town boundary
          this._rowL = { s: s + 16, idx: 0, skips: 0 };
          this._rowR = { s: s + 16, idx: 0, skips: 0 };
        }
        this._lastCityS = s;
        this._updateRows(s);
        // ---- streetlights ----
        if (s - this._lastLightS >= C.lightSpacing) {
          this._lastLightS = s;
          this._plantLight(p, s);
        }
        // ---- NPCs ----
        if (s - this._lastNpcS >= C.npcSpacing) {
          this._lastNpcS = s;
          this._plantNPC(i, s);
        }
        // ---- street strips / plazas ----
        if (s - this._lastStreetS >= C.streetEvery) {
          this._lastStreetS = s;
          this._plantStreet(p, s);
        }
        i++;
      }
      this._plantedUpTo = upto;
    }

    this._animateNPCs(playerS, dt);
    this._flush();
  }

  // ------------------------------------------------------------ main street

  /**
   * Both road sides grow a continuous row of buildings: fronts face the
   * road 13 m from the centreline (CONFIG.city.rowFrontOffset), separated
   * by 2-6 m gaps, sized by each building's REAL footprint. The sequence
   * follows ROW_ORDER (restaurant, shop → bld_A-D → pizza, cafe, burger →
   * cinema) — all distinct, so nothing repeats twice in a row.
   */
  _updateRows(s) {
    this._advanceRow(this._rowL, -1, s);
    this._advanceRow(this._rowR, 1, s);
  }

  _advanceRow(row, side, s) {
    const road = this.world.road;
    while (row.s <= s) {
      // interpolate the centreline at the cursor's arc (the row is anchored
      // to arc length, not to update() points, so spacing stays exact)
      const idxF = row.s / R.step;
      const i0 = Math.floor(idxF);
      if (i0 + 1 > road.points.length - 1) break; // not grown yet — resume later
      const i1 = i0 + 1;
      const t = idxF - i0;
      const p0 = road.points[i0], p1 = road.points[i1];
      const px = p0.x + (p1.x - p0.x) * t;
      const pz = p0.z + (p1.z - p0.z) * t;
      let dx = p0.dirX + (p1.dirX - p0.dirX) * t;
      let dz = p0.dirZ + (p1.dirZ - p0.dirZ) * t;
      const len = Math.hypot(dx, dz) || 1;
      dx /= len; dz /= len;

      const name = ROW_ORDER[row.idx];
      const pool = this.pools[name];
      if (!pool) {
        // missing asset — skip the type, keep the order intact
        row.idx = (row.idx + 1) % ROW_ORDER.length;
        row.s += 14 + C.rowGapMin;
        continue;
      }
      const rng = makeRng((Math.floor(row.s * 7) * 2654435761) ^ this.world.seed);
      const gap = C.rowGapMin + rng() * (C.rowGapMax - C.rowGapMin);
      const width = pool.width || 12, depth = pool.depth || 8;

      // centre the footprint so its FRONT sits rowFrontOffset from the
      // centreline; the front axis is per-pool (city_pack +Z — verified —
      // buildings.glb mostly +X) and turns toward the road centre
      const off = C.rowFrontOffset + depth / 2;
      const bx = px + dz * off * side;
      const bz = pz - dx * off * side;
      const ux = px - bx, uz = pz - bz; // building → road
      const yaw = pool.frontAxis === 'X'
        ? Math.atan2(-uz, ux) // +X front: (cos yaw, −sin yaw) = (ux, uz)
        : Math.atan2(ux, uz); // +Z front: (sin yaw, cos yaw) = (ux, uz)

      // overlap gate: on tight bends the arc cursor can wrap around the
      // curve and land a footprint on an already-placed building — SAT
      // test the rotated rectangle against every planted row footprint
      // before this slot claims anything
      const cy = Math.cos(yaw), sy = Math.sin(yaw);
      const box = {
        x: bx, z: bz, s: row.s,
        a1x: cy, a1z: -sy, e1: (pool.frontAxis === 'X' ? depth : width) / 2, // facade axis (building-local +X)
        a2x: sy, a2z: cy, e2: (pool.frontAxis === 'X' ? width : depth) / 2,  // front-to-back axis (local +Z)
      };
      if (this._placed.some((p) => this._boxesOverlap(p, box))) {
        row.s += gap;
        if (++row.skips >= 4) { row.skips = 0; row.idx = (row.idx + 1) % ROW_ORDER.length; }
        continue;
      }

      // ground level on the flattened town strip — Terrain.heightAt blends
      // the ground to road level wherever the city weight is high, so the
      // shoulder just off the tarmac is the plaza the row sits on
      const shX = px + dz * (R.halfWidth + 2) * side;
      const shZ = pz - dx * (R.halfWidth + 2) * side;
      const y = this.world.heightAt(shX, shZ);
      // steep ground can't host a town block — retry the slot further on
      const hw2 = width / 2 + 1.5, hd2 = depth / 2 + 1.5;
      const hs = [
        this.world.heightAt(bx + dx * hw2 + dz * hd2, bz + dz * hw2 - dx * hd2),
        this.world.heightAt(bx - dx * hw2 + dz * hd2, bz - dz * hw2 - dx * hd2),
        this.world.heightAt(bx + dx * hw2 - dz * hd2, bz + dz * hw2 + dx * hd2),
        this.world.heightAt(bx - dx * hw2 - dz * hd2, bz - dz * hw2 + dx * hd2),
      ];
      if (!isFinite(y) || !hs.every(isFinite) ||
          Math.max(...hs.map((h) => Math.abs(h - y))) > 4) {
        row.s += gap;
        if (++row.skips >= 4) { row.skips = 0; row.idx = (row.idx + 1) % ROW_ORDER.length; }
        continue;
      }
      row.skips = 0;

      // slot-synced footprint: _place ring-evicts slot p.next, so the box
      // whose building lives there must leave the list at the same time —
      // otherwise a recycled slot would collide against a vanished building
      const slotP = this.pools[name];
      const slot = slotP ? slotP.next : -1;
      if (slot >= 0) {
        box.poolName = name;
        box.slot = slot;
        const di = this._placed.findIndex((b) => b.poolName === name && b.slot === slot);
        if (di >= 0) this._placed.splice(di, 1);
      }
      this._place(name, bx, y, bz, yaw, 1); // original scale — no jitter
      this._placed.push(box);

      // boulevard tree in front of some facades (between road and row)
      if (this.pools.tree && rng() < 0.55) {
        const ja = (rng() - 0.5) * width * 0.6;
        const tx = px + dx * ja + dz * C.rowTreeOffset * side;
        const tz = pz + dz * ja - dx * C.rowTreeOffset * side;
        const ty = this.world.heightAt(tx, tz); // on the flattened town strip
        if (isFinite(ty)) this._place('tree', tx, ty, tz, Math.atan2(dx, dz), 1);
      }

      row.idx = (row.idx + 1) % ROW_ORDER.length;
      row.s += width + gap;
    }
  }

  /**
   * SAT overlap test between two rotated footprints (centre + two local
   * half-axes with extents). Boxes in `this._placed` carry `s` (the row
   * cursor when planted) — update() prunes entries from towns far behind.
   */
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
      if (dist > projP + projB) return false; // separating axis found
    }
    return true;
  }

  _plantLight(p, s) {
    const lightNames = Object.keys(this.pools).filter((k) => k.startsWith('light'));
    if (!lightNames.length) return;
    const rng = makeRng((Math.floor(s * 7) * 40503) ^ this.world.seed);
    const name = lightNames[Math.floor(rng() * lightNames.length)];
    this._lightSide *= -1;
    const side = this._lightSide;
    const off = R.halfWidth + (C.lightOffset - R.halfWidth) + 0.6;
    const yaw = Math.atan2(p.dirX, p.dirZ);
    const bx = p.x + p.dirZ * off * side;
    const bz = p.z - p.dirX * off * side;
    const y = this.world.heightAt(bx, bz);
    if (!isFinite(y)) return; // skipped BEFORE any slot is claimed — the
                              // glow dot and light stay slot-paired
    // arm the lamp over the road: yaw flipped toward the carriageway
    this._place(name, bx, y - 0.05, bz, yaw + (side > 0 ? 0 : Math.PI));
    // paired glow dots at the extracted lamp-head offsets: light slot i owns
    // glow slots 2i and 2i+1 (one dot per head) — pairing can't drift
    const pool = this.pools[name];
    const slot = (pool.next - 1 + pool.cap) % pool.cap;
    const glow = this.glowPools.find((g) => g.paired === name);
    if (glow) {
      glow.mesh.visible = true; // dots exist — stop hiding the pool
      const sc = this._scratch;
      const c = Math.cos(yaw), sn = Math.sin(yaw);
      const glowSlotBase = slot * 2;
      for (let h = 0; h < 2; h++) {
        const lamp = glow.lamps?.[h];
        if (!lamp) {
          // fewer heads extracted than 2: park this dot at scale 0
          sc.m.makeScale(0, 0, 0);
          glow.mesh.setMatrixAt(glowSlotBase + h, sc.m);
          glow.dirty = true;
          continue;
        }
        // rotate the lamp-head offset into world space by the plant yaw
        const lx = lamp.x, lz = lamp.z;
        sc.pos.set(
          bx + lx * c + lz * sn,
          y - 0.05 + lamp.y,
          bz - lx * sn + lz * c,
        );
        sc.q.identity();
        sc.m.compose(sc.pos, sc.q, sc.scale.set(1, 1, 1));
        glow.mesh.setMatrixAt(glowSlotBase + h, sc.m);
        glow.dirty = true;
      }
    }
  }

  _plantNPC(pointIndex, s) {
    const rng = makeRng((Math.floor(s * 13) * 1013904223) ^ this.world.seed);
    const name = `npc${Math.floor(rng() * NPC_SHIRTS.length)}`;
    const pool = this.pools[name];
    if (!pool) return;
    // claim a slot (evict any tracked NPC already owning it)
    for (let k = this.npcs.length - 1; k >= 0; k--) {
      if (this.npcs[k].poolName === name && this.npcs[k].slot === pool.next) {
        this.npcs.splice(k, 1);
      }
    }
    const npc = {
      poolName: name,
      slot: pool.next,
      s,
      side: rng() < 0.5 ? -1 : 1,
      speed: 0.9 + rng() * 0.8,          // walking pace, m/s along the road
      phase: rng() * Math.PI * 2,
      dir: rng() < 0.5 ? 1 : -1,
      x: 0, z: 0, y: 0, yaw: 0,
    };
    pool.next = (pool.next + 1) % pool.cap;
    pool.dirty = true;
    this.npcs.push(npc);
  }

  _plantStreet(p, s) {
    const pool = this.pools.street;
    if (!pool) return;
    const rng = makeRng((Math.floor(s) * 668265263) ^ this.world.seed);
    const side = rng() < 0.5 ? -1 : 1;
    const off = R.halfWidth + 7.5;
    // the strip's LONG axis is X: add π/2 to the road heading so it runs
    // along the road (no random rotation — crosswise strips looked wrong)
    const yaw = Math.atan2(p.dirX, p.dirZ) + Math.PI / 2;
    const bx = p.x + p.dirZ * off * side;
    const bz = p.z - p.dirX * off * side;
    const y = this.world.heightAt(bx, bz);
    if (!isFinite(y)) return;
    this._place('street', bx, y + 0.06, bz, yaw, 1);
  }

  // ------------------------------------------------------------ animation

  /** NPCs shuffle along the sidewalk and bob — city-only liveliness. */
  _animateNPCs(playerS, dt) {
    if (!this.npcs.length) return;
    const road = this.world.road;
    const sc = this._scratch;
    const now = performance.now() * 0.001;
    for (let k = this.npcs.length - 1; k >= 0; k--) {
      const n = this.npcs[k];
      // prune: far behind the player, or past the grown road
      if (n.s < playerS - 110 || n.s > road.s - 8) {
        const pool = this.pools[n.poolName];
        sc.m.makeScale(0, 0, 0);
        pool.mesh.setMatrixAt(n.slot, sc.m);
        pool.dirty = true;
        this.npcs.splice(k, 1);
        continue;
      }
      n.s += n.speed * n.dir * dt;
      const idxF = n.s / R.step;
      const i0 = Math.floor(idxF);
      if (i0 < 1 || i0 + 1 > road.points.length - 1) continue;
      const p0 = road.points[i0], p1 = road.points[i0 + 1];
      const t = idxF - i0;
      let dx = p0.dirX + (p1.dirX - p0.dirX) * t;
      let dz = p0.dirZ + (p1.dirZ - p0.dirZ) * t;
      const len = Math.hypot(dx, dz) || 1;
      dx /= len; dz /= len;
      const laneOff = (R.halfWidth + 1.6) * n.side; // sidewalk, just off tarmac
      n.x = p0.x + (p1.x - p0.x) * t + dz * laneOff;
      n.z = p0.z + (p1.z - p0.z) * t - dx * laneOff;
      n.y = this.world.heightAt(n.x, n.z);
      n.yaw = n.dir > 0 ? Math.atan2(dx, dz) : Math.atan2(-dx, -dz);
      const pool = this.pools[n.poolName];
      const bob = Math.abs(Math.sin(now * 5 + n.phase)) * 0.04;
      sc.pos.set(n.x, n.y + bob, n.z);
      sc.q.setFromEuler(new THREE.Euler(0, n.yaw, Math.sin(now * 5 + n.phase) * 0.06, 'YXZ'));
      sc.m.compose(sc.pos, sc.q, sc.scale.set(1, 1, 1));
      pool.mesh.setMatrixAt(n.slot, sc.m);
      pool.mesh.visible = true;
      pool.dirty = true;
    }
  }

  _flush() {
    for (const p of Object.values(this.pools)) {
      if (p.dirty) {
        p.mesh.instanceMatrix.needsUpdate = true;
        p.dirty = false;
      }
    }
    for (const g of this.glowPools) {
      if (g.dirty) {
        g.mesh.instanceMatrix.needsUpdate = true;
        g.dirty = false;
      }
    }
  }

  /** Release every city mesh/geometry/material (teardown/tests). */
  dispose() {
    for (const p of Object.values(this.pools)) {
      p.mesh.parent?.remove(p.mesh);
      p.mesh.geometry.dispose();
      p.mesh.material.dispose();
    }
    this.pools = {};
    for (const g of this.glowPools) {
      g.mesh.parent?.remove(g.mesh);
      g.mesh.geometry.dispose();
      g.mesh.material.dispose();
    }
    this.glowPools = [];
    this.npcs = [];
    this._ok = false;
  }
}
