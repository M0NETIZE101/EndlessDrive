/**
 * CameraRig.js — smooth chase camera + hood camera.
 *
 * Perf: all per-frame math runs through scratch vectors allocated once,
 * so update() never creates objects for the GC.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { clamp, damp, angleDelta } from '../utils/math.js';

const CAM = CONFIG.camera;

export class CameraRig {
  constructor(camera, world) {
    this.camera = camera;
    this.world = world;
    this.mode = 0; // 0 = chase, 1 = hood
    this.pos = new THREE.Vector3();
    this.look = new THREE.Vector3();
    this._first = true;

    // scratch (reused every frame)
    this._desired = new THREE.Vector3();
    this._lookTarget = new THREE.Vector3();
    this._back = new THREE.Vector3();
  }

  toggle() {
    this.mode = (this.mode + 1) % 2;
    this._first = true;
  }

  update(dt, van) {
    const f = van.forward;               // scratch vector on the van
    const speedT = clamp(Math.abs(van.speed) / CONFIG.van.maxSpeedRoad, 0, 1);

    // dynamic FOV
    const targetFov = CAM.fov + CAM.speedFov * speedT;
    this.camera.fov = damp(this.camera.fov, targetFov, 2, dt);
    this.camera.updateProjectionMatrix();

    const desired = this._desired;
    const lookTarget = this._lookTarget;

    if (this.mode === 0) {
      // chase — trails behind, swung slightly into corners. The anchor
      // blends up to 40% toward the actual travel direction when the van
      // slides, so drift reads on screen without disorienting on crests
      const back = this._back.set(f.x, 0, f.z);
      const spd = Math.hypot(van.vx, van.vz);
      if (spd > 3) {
        const slip = angleDelta(van.heading, Math.atan2(van.vx, van.vz));
        const k = clamp(Math.abs(slip) * CAM.velSwing, 0, 0.4);
        back.x += (van.vx / spd - f.x) * k;
        back.z += (van.vz / spd - f.z) * k;
        back.normalize();
      }
      const swing = van.roll * 6;
      desired.set(
        van.position.x - back.x * CAM.chaseDistance - f.z * swing,
        van.position.y + CAM.chaseHeight,
        van.position.z - back.z * CAM.chaseDistance + f.x * swing
      );
      lookTarget.set(
        van.position.x + f.x * 6,
        van.position.y + 1.6,
        van.position.z + f.z * 6
      );
      // never dip below the ground
      desired.y = Math.max(desired.y, this.world.heightAt(desired.x, desired.z) + 1.0);
      if (this._first) this.pos.copy(desired);
      this.pos.lerp(desired, 1 - Math.exp(-CAM.chaseLag * dt));
    } else {
      // hood — out past the windscreen, above the headlight line
      desired.set(
        van.position.x + f.x * 2.6,
        van.position.y + 1.75,
        van.position.z + f.z * 2.6
      );
      this.pos.copy(desired);
      lookTarget.set(
        van.position.x + f.x * 14,
        van.position.y + 1.3,
        van.position.z + f.z * 14
      );
    }

    this.look.lerp(lookTarget, 1 - Math.exp(-(this.mode === 0 ? 8 : 18) * dt));
    if (this._first) { this.look.copy(lookTarget); this._first = false; }

    this.camera.position.copy(this.pos);
    this.camera.lookAt(this.look);
  }
}
