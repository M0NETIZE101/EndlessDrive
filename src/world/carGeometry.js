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

/** Merge parts [{geo, color}] into one vertex-coloured geometry. */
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
 * Extract one campervan paint variant from campervan.glb as traffic.
 *
 * The asset bakes a shared rotX(−90°) (the FBX Z-up fix) into every variant,
 * but some variants carry an EXTRA rotation (the green one exports lying on
 * its side — same quirk the player van already compensates for). We detect
 * any per-mesh rotation beyond the shared base and undo it around the model
 * centre before merging.
 *
 * @param {THREE.Group} scene  the gltf.scene
 * @param {string} paintName   variant subtree name ("Blue" | "Green" | …)
 * @param {number} length      target length in metres
 * @returns {THREE.BufferGeometry|null}
 */
export function extractVanGeometry(scene, paintName, length) {
  if (!scene) return null;
  scene.updateMatrixWorld(true);
  let root = null;
  scene.traverse((o) => {
    if (!root && o.isObject3D && o.name === 'RootNode') {
      root = (o.children || []).find((c) => c.name && c.name.toLowerCase().startsWith(paintName.toLowerCase()));
    }
  });
  if (!root) {
    console.warn(`[traffic] campervan.glb has no "${paintName}" variant — skipping`);
    return null;
  }
  const qBase = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
  const identity = new THREE.Quaternion();
  const parts = [];
  // first pass: does any mesh carry an extra roll beyond the shared base?
  let fix = null;
  root.traverse((o) => {
    if (fix || !o.isMesh) return;
    const q = new THREE.Quaternion();
    const pos = new THREE.Vector3();
    const scl = new THREE.Vector3();
    o.matrixWorld.decompose(pos, q, scl);
    const qExtra = q.clone().multiply(qBase.clone().invert());
    if (qExtra.angleTo(identity) > 0.15) fix = qExtra.clone().invert();
  });
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const centerFix = new THREE.Matrix4();
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry?.attributes?.position) return;
    const geo = o.geometry.clone();
    geo.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld));
    if (fix) {
      geo.computeBoundingBox();
      const c = geo.boundingBox.getCenter(new THREE.Vector3());
      centerFix.makeRotationFromQuaternion(fix)
        .premultiply(new THREE.Matrix4().setPosition(c))
        .multiply(new THREE.Matrix4().setPosition(c.clone().negate()));
      geo.applyMatrix4(centerFix);
    }
    if (!geo.attributes.normal) geo.computeVertexNormals();
    const mat = Array.isArray(o.material) ? o.material[0] : o.material;
    const color = (mat && mat.color) ? mat.color.clone() : FALLBACK.clone();
    const lum = Math.max(color.r, color.g, color.b);
    if (lum < 0.06) color.setScalar(0.13);
    parts.push({ geo, color });
  });
  if (!parts.length) {
    console.warn(`[traffic] campervan "${paintName}" subtree has no meshes — skipping`);
    return null;
  }
  const geo = mergeCarParts(parts);

  // long axis on Z (the van's long axis is X after the FBX fix)
  let size = geo.boundingBox.getSize(new THREE.Vector3());
  if (size.x > size.z) {
    geo.rotateY(Math.PI / 2);
    geo.computeBoundingBox();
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
