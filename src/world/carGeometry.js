/**
 * carGeometry.js — shared extraction of driveable car meshes from the
 * road_with_cars_cartoon_style.glb diorama (used by RoadsideCars AND
 * Traffic so both systems bake the identical normalised geometry).
 *
 * The GLB's car subtrees ("Car1…"/"Car2…" — red/green cartoon cars) are
 * merged into one vertex-coloured geometry per car: long axis on Z, nose
 * at +Z (taillight-centroid flip), scaled to `length` metres, grounded and
 * centred. Missing nodes / broken meshes log and yield null — callers
 * degrade gracefully instead of running silent empty pools.
 */
import * as THREE from 'three';

const FALLBACK = new THREE.Color('#b9b9b9'); // odd/missing materials

/**
 * campervan.glb variant subtree names. NOTE: the green variant is exported
 * as "Geen" (typo baked into the asset) — map player-facing paint names to
 * the real GLB node names in ONE place so the player van, AI traffic and
 * the garage all agree.
 */
export const VAN_VARIANTS = { blue: 'Blue', green: 'Geen', orange: 'Orange', red: 'Red' };

const Q_BASE = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);

/**
 * Shared campervan variant-roll fix (used by BOTH the player van's
 * _loadModel and extractVanGeometry for AI traffic / the garage).
 *
 * campervan.glb bakes a shared rotX(−90°) (the FBX Z-up fix) into every
 * variant, but some variants carry an EXTRA rotation on top of it — the
 * green one ("Geen") is exported lying on its side. Detect any rotation
 * beyond the shared base and undo it around the model's centre, so the
 * pieces don't orbit. After this runs the van is upright: wheels flat,
 * roof up, ready for the long-axis yaw + ground/centre normalisation.
 *
 * @param {THREE.Group} model  fresh group whose children are baked Meshes
 * @param {THREE.Quaternion|null} bakedQuat  rotation baked into the meshes
 */
export function undoVanVariantRoll(model, bakedQuat) {
  if (!bakedQuat) return;
  // extra = baked ∘ base⁻¹ (verified empirically: this order turns the
  // rolled green variant into clean 2.81 × 2.18 × 1.87 van proportions)
  const qExtra = bakedQuat.clone().multiply(Q_BASE.clone().invert());
  if (qExtra.angleTo(new THREE.Quaternion()) < 0.15) return; // nothing to fix (< ~9°)

  const fix = qExtra.clone().invert();
  const box = new THREE.Box3();
  for (const m of model.children) {
    m.geometry.computeBoundingBox();
    box.union(m.geometry.boundingBox);
  }
  const c = box.getCenter(new THREE.Vector3());
  const rot = new THREE.Matrix4().makeRotationFromQuaternion(fix);
  const matrix = new THREE.Matrix4()
    .setPosition(c)
    .multiply(rot)
    .multiply(new THREE.Matrix4().setPosition(c.clone().negate()));
  for (const m of model.children) m.geometry.applyMatrix4(matrix);
  model.updateMatrixWorld(true);
}

/**
 * Merge parts [{geo, color | colors}] into one vertex-coloured geometry.
 * `color` is a single THREE.Color for every vertex of the part (cars);
 * `colors` is a Float32Array of 3 linear floats per vertex, matching the
 * position count (texture-sampled vans).
 */
export function mergeCarParts(parts) {
  let vertCount = 0, idxCount = 0;
  for (const p of parts) {
    vertCount += p.geo.attributes.position.count;
    idxCount += p.geo.index ? p.geo.index.count : p.geo.attributes.position.count;
  }
  const pos = new Float32Array(vertCount * 3);
  const nrm = new Float32Array(vertCount * 3);
  const col = new Float32Array(vertCount * 3);
  const idx = new Uint32Array(idxCount);
  let vOff = 0, iOff = 0;
  for (const p of parts) {
    const n = p.geo.attributes.position.count;
    pos.set(p.geo.attributes.position.array, vOff * 3);
    // missing-normal fallback: recompute on the merged part
    if (p.geo.attributes.normal) nrm.set(p.geo.attributes.normal.array, vOff * 3);
    else {
      p.geo.computeVertexNormals();
      nrm.set(p.geo.attributes.normal.array, vOff * 3);
    }
    if (p.colors) {
      // per-vertex colours (texture-sampled): copy straight through
      col.set(p.colors, vOff * 3);
    } else {
      for (let i = 0; i < n; i++) {
        col[(vOff + i) * 3] = p.color.r;
        col[(vOff + i) * 3 + 1] = p.color.g;
        col[(vOff + i) * 3 + 2] = p.color.b;
      }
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

/**
 * Extract + normalise one car variant.
 * @param {THREE.Group} scene   the gltf.scene
 * @param {string} nodeName     subtree name prefix ("Car1" / "Car2")
 * @param {number} length       target car length in metres
 * @returns {THREE.BufferGeometry|null}
 */
export function extractCarGeometry(scene, nodeName, length) {
  if (!scene) return null;
  scene.updateMatrixWorld(true);
  let root = null;
  scene.traverse((o) => {
    if (!root && o.name && o.name.startsWith(nodeName)) root = o;
  });
  if (!root) {
    console.warn(`[cars] GLB has no "${nodeName}" subtree — skipping this variant`);
    return null;
  }
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const parts = [];
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry?.attributes?.position) return;
    const geo = o.geometry.clone();
    geo.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld));
    if (!geo.attributes.normal) geo.computeVertexNormals();
    const mat = Array.isArray(o.material) ? o.material[0] : o.material;
    const color = (mat && mat.color) ? mat.color.clone() : FALLBACK.clone();
    // the GLB's tyres are near-black (0.01) — lift the floor so dark parts
    // stay legible on shaded ground
    const lum = Math.max(color.r, color.g, color.b);
    if (lum < 0.06) color.setScalar(0.13);
    parts.push({ geo, color });
  });
  if (!parts.length) {
    console.warn(`[cars] "${nodeName}" subtree has no meshes — skipping`);
    return null;
  }
  const geo = mergeCarParts(parts);

  // long axis on Z, nose at +Z: rotate if the car is exported sideways
  let size = geo.boundingBox.getSize(new THREE.Vector3());
  if (size.x > size.z) {
    geo.rotateY(Math.PI / 2);
    geo.computeBoundingBox();
    size = geo.boundingBox.getSize(new THREE.Vector3());
  }
  // nose detection: the taillight material is pure red — its vertex
  // centroid marks the rear; flip if it ended up on +Z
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

  // normalise: scale to `length`, ground, centre
  geo.computeBoundingBox();
  size = geo.boundingBox.getSize(new THREE.Vector3());
  const longest = Math.max(size.x, size.z);
  const scale = length / longest;
  geo.scale(scale, scale, scale);
  geo.computeBoundingBox();
  const c = geo.boundingBox.getCenter(new THREE.Vector3());
  geo.translate(-c.x, -geo.boundingBox.min.y, -c.z);
  geo.computeBoundingBox();
  return geo;
}

/**
 * Extract one campervan paint variant from campervan.glb as traffic /
 * garage geometry. Uses the SAME pipeline as the player van's _loadModel:
 * bake the variant subtree into a fresh mesh group → shared
 * undoVanVariantRoll → long-axis yaw → scale/ground/centre. Every variant
 * (Blue, Geen, Orange, Red) therefore ends up upright, wheels flat on y=0,
 * nose on +Z — AI vans can never spawn sideways on the road.
 *
 * @param {THREE.Group} scene  the gltf.scene
 * @param {string} paintName   player-facing variant ("blue" | "green" | …)
 * @param {number} length      target length in metres
 * @returns {THREE.BufferGeometry|null}
 */
export function extractVanGeometry(scene, paintName, length) {
  if (!scene) return null;
  scene.updateMatrixWorld(true);

  // resolve the subtree name through the shared map (handles the "Geen" typo)
  const nodeName = VAN_VARIANTS[paintName.toLowerCase()] || paintName;
  let root = null;
  scene.traverse((o) => {
    if (!root && o.isObject3D && o.name === 'RootNode') {
      root = (o.children || []).find((c) => c.name === nodeName);
    }
  });
  if (!root) {
    console.warn(`[van] campervan.glb has no "${nodeName}" variant — skipping`);
    return null;
  }

  // bake the variant into a fresh group (identical to Campervan._loadModel):
  // transforms must end up IN THE VERTICES, not in object transforms
  const model = new THREE.Group();
  const inv = new THREE.Matrix4().copy(scene.matrixWorld).invert();
  root.updateMatrixWorld(true);
  let bakedQuat = null;
  root.traverse((o) => {
    if (o.isMesh) {
      const m = new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld);
      if (!bakedQuat) {
        bakedQuat = new THREE.Quaternion();
        m.decompose(new THREE.Vector3(), bakedQuat, new THREE.Vector3());
      }
      const geo = o.geometry.clone();
      geo.applyMatrix4(m);
      model.add(new THREE.Mesh(geo, o.material));
    }
  });
  if (!model.children.length) {
    console.warn(`[van] "${nodeName}" subtree has no meshes — skipping`);
    return null;
  }
  model.updateMatrixWorld(true);
  undoVanVariantRoll(model, bakedQuat);

  // merge into one vertex-coloured geometry (same conventions as the cars).
  // Vans are white because their paint lives in a TEXTURE, not material.color:
  // when material.map exists, draw it to a canvas once per material and
  // sample it at each vertex's UV → per-vertex colour (sRGB → linear).
  const parts = [];
  let canvasCtx = null;       // shared scratch canvas (one draw per texture)
  let canvasTex = null;
  for (const mesh of model.children) {
    const geo = mesh.geometry;
    if (!geo.attributes.normal) geo.computeVertexNormals();
    const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const map = mat && mat.map;
    if (map && map.image && geo.attributes.uv) {
      // (re)draw the texture only when it changes — typically one image
      // shared by every part of the variant
      if (canvasTex !== map) {
        const img = map.image;
        if (!canvasCtx) {
          canvasCtx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        }
        canvasCtx.canvas.width = img.width;
        canvasCtx.canvas.height = img.height;
        canvasCtx.drawImage(img, 0, 0);
        canvasTex = map;
      }
      const n = geo.attributes.position.count;
      const colors = new Float32Array(n * 3);
      const uvs = geo.attributes.uv;
      const img = canvasCtx.canvas;
      const px = canvasCtx.getImageData(0, 0, img.width, img.height).data;
      const lumFloor = 0.13; // same dark-part legibility floor as the cars
      for (let i = 0; i < n; i++) {
        const u = uvs.getX(i);
        const v = uvs.getY(i);
        // three.js glTF textures: v = 0 is the image's TOP row, matching
        // canvas pixel rows — no flip needed
        const xi = Math.min(img.width - 1, Math.max(0, Math.floor(u * img.width)));
        const yi = Math.min(img.height - 1, Math.max(0, Math.floor(v * img.height)));
        const o = (yi * img.width + xi) * 4;
        // sRGB → linear (the vertex-color attribute is linear space) — the
        // exact sRGB decode curve, matching Color.convertSRGBToLinear
        const srgbToLinear = (c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        let r = srgbToLinear(px[o] / 255);
        let g = srgbToLinear(px[o + 1] / 255);
        let b = srgbToLinear(px[o + 2] / 255);
        const lum = Math.max(r, g, b);
        if (lum < 0.06) { r = g = b = lumFloor; }
        colors[i * 3] = r;
        colors[i * 3 + 1] = g;
        colors[i * 3 + 2] = b;
      }
      parts.push({ geo, colors });
    } else {
      const color = (mat && mat.color) ? mat.color.clone() : FALLBACK.clone();
      const lum = Math.max(color.r, color.g, color.b);
      if (lum < 0.06) color.setScalar(0.13);
      parts.push({ geo, color });
    }
  }
  const geo = mergeCarParts(parts);

  // long axis on Z, nose +Z (the van's long axis is X after the FBX fix)
  let size = geo.boundingBox.getSize(new THREE.Vector3());
  if (size.x > size.z) {
    geo.rotateY(Math.PI / 2);
    geo.computeBoundingBox();
  }
  // normalise: scale to `length`, ground (bb.min.y at 0), centre
  geo.computeBoundingBox();
  size = geo.boundingBox.getSize(new THREE.Vector3());
  const longest = Math.max(size.x, size.z);
  const scale = length / longest;
  geo.scale(scale, scale, scale);
  geo.computeBoundingBox();
  const c = geo.boundingBox.getCenter(new THREE.Vector3());
  geo.translate(-c.x, -geo.boundingBox.min.y, -c.z);
  geo.computeBoundingBox();

  // verify the grounding contract: lowest vertex must sit at y≈0
  if (Math.abs(geo.boundingBox.min.y) > 0.02) {
    console.warn(`[van] "${nodeName}" not grounded (min.y=${geo.boundingBox.min.y.toFixed(3)})`);
  }
  return geo;
}

// ------------------------------------------------------------ NPC pack +
// muscle car (shared texture→vertex-colour baking)

/**
 * Bake one mesh's texture into per-vertex colours (same sampling as
 * extractVanGeometry): draws the material map to a shared canvas once per
 * texture and samples each vertex's UV. `cache` = { ctx, tex } kept across
 * calls within one extraction. Returns null when there is no map — the
 * caller falls back to material.color.
 */
function bakeVertexColors(geo, mat, cache) {
  const map = mat && mat.map;
  if (!map || !map.image || !geo.attributes.uv) return null;
  if (cache.tex !== map) {
    const img = map.image;
    if (!cache.ctx) {
      cache.ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    }
    cache.ctx.canvas.width = img.width;
    cache.ctx.canvas.height = img.height;
    cache.ctx.drawImage(img, 0, 0);
    cache.tex = map;
  }
  const n = geo.attributes.position.count;
  const colors = new Float32Array(n * 3);
  const uvs = geo.attributes.uv;
  const img = cache.ctx.canvas;
  const px = cache.ctx.getImageData(0, 0, img.width, img.height).data;
  const srgbToLinear = (c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  for (let i = 0; i < n; i++) {
    const xi = Math.min(img.width - 1, Math.max(0, Math.floor(uvs.getX(i) * img.width)));
    const yi = Math.min(img.height - 1, Math.max(0, Math.floor(uvs.getY(i) * img.height)));
    const o = (yi * img.width + xi) * 4;
    let r = srgbToLinear(px[o] / 255);
    let g = srgbToLinear(px[o + 1] / 255);
    let b = srgbToLinear(px[o + 2] / 255);
    if (Math.max(r, g, b) < 0.06) r = g = b = 0.13; // dark-part floor
    colors[i * 3] = r; colors[i * 3 + 1] = g; colors[i * 3 + 2] = b;
  }
  return colors;
}

/** Merge baked parts [{geo, colors?|color?}] — thin wrapper over mergeCarParts. */
function mergeBaked(parts) {
  return mergeCarParts(parts.map((p) => ({
    geo: p.geo,
    color: p.colors ? undefined : (p.color ?? FALLBACK.clone()),
    colors: p.colors,
  })));
}

/**
 * Extract one muscle car variant (muscle_car_low_poly.glb, nodes
 * "Muscle_car_Red"…"Muscle_car_Blue") as SEPARATED parts so wheels can
 * spin and steer: { body, window, wheels: [{geo, x, y, z, front}] }.
 *
 * body  — merged, vertex-coloured from the paint texture (includes the
 *         steering wheel), long axis on Z, nose +Z (front wheel pivots sit
 *         at +Z in the file), scaled to `length`, grounded, centred.
 * window — the glass geometry, separate (baked material is transparent —
 *         callers give it an alpha material so seated drivers show through).
 * wheels — one geometry per wheel, baked relative to its PIVOT node so it
 *         is centred on the axle; (x, y, z) = pivot position in the final
 *         car space; front = pivot name starts with "front".
 */
export function extractMuscleCarParts(scene, variantName, length) {
  if (!scene) return null;
  scene.updateMatrixWorld(true);
  let root = null;
  scene.traverse((o) => {
    if (!root && o.isObject3D && o.name === 'RootNode') {
      root = (o.children || []).find((c) => c.name === variantName);
    }
  });
  if (!root) {
    console.warn(`[cars] muscle car GLB has no "${variantName}" variant — skipping`);
    return null;
  }
  root.updateMatrixWorld(true);
  const invRoot = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const cache = { ctx: null, tex: null };

  const bodyParts = [];
  let windowGeo = null;
  const wheels = [];
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry?.attributes?.position) return;
    // wheel meshes live UNDER a pivot node — skip them here; they are
    // baked relative to their pivot further down
    if (/wheel/i.test(o.parent?.name ?? '')) return;
    const geo = o.geometry.clone();
    geo.applyMatrix4(new THREE.Matrix4().multiplyMatrices(invRoot, o.matrixWorld));
    if (!geo.attributes.normal) geo.computeVertexNormals();
    const mat = Array.isArray(o.material) ? o.material[0] : o.material;
    if (/window/i.test(o.name) || /window/i.test(o.parent?.name ?? '')) {
      // merge all glass into one geometry (plain material, no colours)
      if (windowGeo) {
        windowGeo = mergeCarParts([
          { geo: windowGeo, color: new THREE.Color('#ffffff') },
          { geo, color: new THREE.Color('#ffffff') },
        ]);
      } else windowGeo = geo;
      return;
    }
    const colors = bakeVertexColors(geo, mat, cache);
    bodyParts.push(colors ? { geo, colors } : { geo, color: mat?.color ?? FALLBACK.clone() });
  });
  // wheel pivots: nodes named front/rear_wheel_*, translation-only
  for (const node of root.children) {
    if (!/^(front|rear)_wheel/i.test(node.name)) continue;
    node.updateMatrixWorld(true);
    const invPivot = new THREE.Matrix4().copy(node.matrixWorld).invert();
    const rel = new THREE.Vector3().setFromMatrixPosition(
      new THREE.Matrix4().multiplyMatrices(invRoot, node.matrixWorld),
    );
    const wheelParts = [];
    node.traverse((o) => {
      if (!o.isMesh || !o.geometry?.attributes?.position) return;
      const geo = o.geometry.clone();
      geo.applyMatrix4(new THREE.Matrix4().multiplyMatrices(invPivot, o.matrixWorld));
      if (!geo.attributes.normal) geo.computeVertexNormals();
      const mat = Array.isArray(o.material) ? o.material[0] : o.material;
      const colors = bakeVertexColors(geo, mat, cache);
      wheelParts.push(colors ? { geo, colors } : { geo, color: mat?.color ?? FALLBACK.clone() });
    });
    if (!wheelParts.length) continue;
    wheels.push({
      geo: mergeBaked(wheelParts),
      x: rel.x, y: rel.y, z: rel.z,
      front: /^front/i.test(node.name),
    });
  }
  if (!bodyParts.length) {
    console.warn(`[cars] "${variantName}" has no body meshes — skipping`);
    return null;
  }
  const body = mergeBaked(bodyParts);

  // ---- normalise: union box over body + window + wheels-at-pivots ----
  const box = new THREE.Box3().copy(body.boundingBox);
  if (windowGeo) {
    windowGeo.computeBoundingBox();
    box.union(windowGeo.boundingBox);
  }
  const wheelBoxes = [];
  for (const w of wheels) {
    w.geo.computeBoundingBox();
    const wb = w.geo.boundingBox.clone().translate(new THREE.Vector3(w.x, w.y, w.z));
    wheelBoxes.push(wb);
    box.union(wb);
  }
  const size = box.getSize(new THREE.Vector3());
  if (size.x > size.z) { // keep nose +Z convention
    body.rotateY(Math.PI / 2);
    if (windowGeo) windowGeo.rotateY(Math.PI / 2);
    for (const w of wheels) { const t = w.x; w.x = -w.z; w.z = t; }
    box.copy(body.boundingBox);
  }
  const scale = length / Math.max(size.x, size.z);
  body.scale(scale, scale, scale);
  if (windowGeo) windowGeo.scale(scale, scale, scale);
  for (const w of wheels) { w.x *= scale; w.y *= scale; w.z *= scale; w.geo.scale(scale, scale, scale); }
  // ground + centre: recompute after scale
  const box2 = new THREE.Box3().copy(body.boundingBox);
  for (const w of wheels) {
    const wb = w.geo.boundingBox.clone().translate(new THREE.Vector3(w.x, w.y, w.z));
    box2.union(wb);
  }
  const c = box2.getCenter(new THREE.Vector3());
  const dx = -c.x, dy = -box2.min.y, dz = -c.z;
  body.translate(dx, dy, dz);
  if (windowGeo) windowGeo.translate(dx, dy, dz);
  for (const w of wheels) { w.x += dx; w.y += dy; w.z += dz; w.geo.translate(0, 0, 0); }
  return { body, window: windowGeo, wheels };
}

/**
 * NPC pack node names, as GLTFLoader sanitises them ("NPC 01" in the file
 * → "NPC_01" at runtime) — index 0-based here.
 */
export const NPC_NAMES = Array.from({ length: 20 }, (_, i) => `NPC_${String(i + 1).padStart(2, '0')}`);

/**
 * muscle_car_low_poly.glb variant subtree names — short config names map
 * to the real GLB node names in ONE place (same pattern as VAN_VARIANTS).
 */
export const MUSCLE_VARIANTS = {
  red: 'Muscle_car_Red',
  black: 'Muscle_car_Black',
  bw: 'Muscle_car_Black_and_white',
  pink: 'Muscle_car_Pink',
  yellow: 'Muscle_car_Yellow',
  white: 'Muscle_car_White',
  green: 'Muscle_car_Green',
  blue: 'Muscle_car_Blue',
};

function lowerArms(geo, height) {
  const k = height / 1.75;
  const px = 0.19 * k, py = 1.42 * k;
  const pos = geo.attributes.position, nrm = geo.attributes.normal;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), ax = Math.abs(x), side = Math.sign(x);
    if (y < 1.15 * k || ax <= 0.16 * k) continue;
    const t = Math.min(1, (ax - 0.16 * k) / (0.14 * k));
    const a = -side * 1.3 * t * t * (3 - 2 * t);
    const c = Math.cos(a), s = Math.sin(a), dx = x - side * px, dy = y - py;
    pos.setXY(i, side * px + dx * c - dy * s, py + dx * s + dy * c);
    const nx = nrm.getX(i), ny = nrm.getY(i);
    nrm.setXY(i, nx * c - ny * s, nx * s + ny * c);
  }
}

/**
 * Extract one character from 20_npc_characters_pack_-_lowpoly.glb as an
 * upright ~`height` m vertex-coloured geometry (feet at y=0, facing +Z —
 * the same convention as City's walking NPCs and the quest cast).
 */
export function extractNpcGeometry(scene, nodeName, height = 1.75) {
  if (!scene) return null;
  scene.updateMatrixWorld(true);
  let root = null;
  scene.traverse((o) => {
    if (!root && o.isObject3D && o.name === nodeName) root = o;
  });
  if (!root) {
    console.warn(`[npc] pack has no "${nodeName}" — skipping`);
    return null;
  }
  root.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const cache = { ctx: null, tex: null };
  const parts = [];
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry?.attributes?.position) return;
    const geo = o.geometry.clone();
    geo.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld));
    if (!geo.attributes.normal) geo.computeVertexNormals();
    const mat = Array.isArray(o.material) ? o.material[0] : o.material;
    const colors = bakeVertexColors(geo, mat, cache);
    parts.push(colors ? { geo, colors } : { geo, color: mat?.color ?? FALLBACK.clone() });
  });
  if (!parts.length) return null;
  const geo = mergeBaked(parts);
  // the pack exports characters lying on their back (height along Z) —
  // stand them up: rotX(-90°) maps the long axis to +Y
  const size = geo.boundingBox.getSize(new THREE.Vector3());
  if (size.z > size.y) geo.rotateX(-Math.PI / 2);
  geo.computeBoundingBox();
  const sz = geo.boundingBox.getSize(new THREE.Vector3());
  const scale = height / Math.max(sz.y, 0.01);
  geo.scale(scale, scale, scale);
  geo.computeBoundingBox();
  const c = geo.boundingBox.getCenter(new THREE.Vector3());
  geo.translate(-c.x, -geo.boundingBox.min.y, -c.z);
  lowerArms(geo, height);
  geo.computeBoundingBox();
  return geo;
}
