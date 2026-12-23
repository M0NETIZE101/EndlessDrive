/**
 * Snowfall.js — snowflake particles around the camera in the snow biome.
 *
 * A single THREE.Points cloud recycled inside a box that follows the
 * player: flakes fall at slightly varied speeds with lateral wander, and
 * wrap vertically + horizontally so the cloud never runs dry. Opacity
 * follows the snow-biome weight (biomeAt().snowW), so the snow fades in
 * on entering and out on leaving instead of popping.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';

const S = CONFIG.snow;

export class Snowfall {
  constructor(scene) {
    this.group = new THREE.Group();
    this.group.frustumCulled = false;

    const n = S.fallCount;
    const pos = new Float32Array(n * 3);
    this._speed = new Float32Array(n);
    this._phase = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      pos[i * 3] = (Math.random() - 0.5) * S.fallArea;
      pos[i * 3 + 1] = Math.random() * S.fallHeight;
      pos[i * 3 + 2] = (Math.random() - 0.5) * S.fallArea;
      this._speed[i] = S.fallSpeed * (0.6 + Math.random() * 0.8);
      this._phase[i] = Math.random() * Math.PI * 2;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this._geo = geo;
    this._mat = new THREE.PointsMaterial({
      color: 0xffffff,
      size: S.flakeSize,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      sizeAttenuation: true,
    });
    const points = new THREE.Points(geo, this._mat);
    points.frustumCulled = false;
    this.group.add(points);
    scene.add(this.group);

    this._opacity = 0;
  }

  /**
   * @param {number} dt   frame time
   * @param {THREE.Vector3} focus  player position (the cloud follows)
   * @param {number} snowW  snow-biome weight 0..1 at the player
   */
  update(dt, focus, snowW) {
    const target = snowW > 0.02 ? Math.min(1, snowW * 1.4) * 0.9 : 0;
    this._opacity += (target - this._opacity) * Math.min(1, dt * 1.2);
    this._mat.opacity = this._opacity;
    this.group.visible = this._opacity > 0.01;
    if (!this.group.visible) return;

    this.group.position.set(focus.x, focus.y, focus.z);
    const pos = this._geo.attributes.position.array;
    const half = S.fallArea / 2, h = S.fallHeight;
    for (let i = 0; i < this._speed.length; i++) {
      const o = i * 3;
      this._phase[i] += dt * (0.7 + (i % 7) * 0.1);
      pos[o] += Math.sin(this._phase[i]) * S.drift * dt;         // lateral wander
      pos[o + 2] += Math.cos(this._phase[i] * 0.8) * S.drift * dt;
      pos[o + 1] -= this._speed[i] * dt;
      if (pos[o + 1] < -2) pos[o + 1] += h;                      // wrap to the top
      if (pos[o] < -half) pos[o] += S.fallArea;
      if (pos[o] > half) pos[o] -= S.fallArea;
      if (pos[o + 2] < -half) pos[o + 2] += S.fallArea;
      if (pos[o + 2] > half) pos[o + 2] -= S.fallArea;
    }
    this._geo.attributes.position.needsUpdate = true;
  }
}
