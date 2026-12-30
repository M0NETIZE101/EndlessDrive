/**
 * CameraRig.js — chase, orbit (GTA-style mouse look), hood and first-
 * person cameras.
 *
 * Modes (C cycles): 0 = chase, 1 = orbit, 2 = hood, 3 = first person
 * (driver's seat — eye inside the cabin, looking through the windscreen).
 * Look input (pointer lock / drag / touch) drops the camera into orbit
 * automatically; after ORBIT_IDLE seconds without mouse movement while
 * driving, yaw/pitch ease back behind the vehicle. Wheel/pinch zooms the
 * orbit radius. All per-frame math runs through scratch vectors — no
 * per-frame allocation.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { clamp, damp, angleDelta } from '../utils/math.js';

const CAM = CONFIG.camera;

export class CameraRig {
  constructor(camera, world) {
    this.camera = camera;
    this.world = world;
    this.mode = 0; // 0 = chase, 1 = orbit, 2 = hood, 3 = first person
    this.pos = new THREE.Vector3();
    this.look = new THREE.Vector3();
    this._first = true;

    // orbit state
    this.orbitYaw = 0;      // absolute world yaw of the camera around the van
    this.orbitPitch = 0.32;
    this.orbitDist = CAM.orbitDist;
    this._lastLook = -Infinity; // seconds since last look input (set on input)

    // scratch (reused every frame)
    this._desired = new THREE.Vector3();
    this._lookTarget = new THREE.Vector3();
    this._back = new THREE.Vector3();
    this._now = 0;
  }

  toggle() {
    this.mode = (this.mode + 1) % 4;
    if (this.mode === 1) this._seedOrbit();
    this._first = true;
  }

  /** Start orbit from behind the vehicle. */
  _seedOrbit() {
    this.orbitYaw = this._vanRef ? this._vanRef.heading : 0;
  }

  update(dt, van, input = null, uiOpen = false) {
    this._vanRef = van;
    this._now += dt;
    // first person sits INSIDE the shell — hide the body so the cabin
    // walls don't fill the screen (restored in every other mode)
    van.group.visible = this.mode !== 3;
    const f = van.forward;               // scratch vector on the van
    const speedT = clamp(Math.abs(van.speed) / CONFIG.van.maxSpeedRoad, 0, 1);

    // dynamic FOV
    const targetFov = CAM.fov + CAM.speedFov * speedT;
    this.camera.fov = damp(this.camera.fov, targetFov, 2, dt);
    this.camera.updateProjectionMatrix();

    // ---- orbit input handling ----
    let looked = false;
    if (input && !uiOpen) {
      const look = input.consumeLook();
      if (look.dx || look.dy || look.wheel) {
        looked = true;
        if (look.dx || look.dy) {
          if (this.mode !== 1) { this.mode = 1; this._seedOrbit(); }
          this.orbitYaw -= look.dx * CAM.orbitSens;
          this.orbitPitch = clamp(
            this.orbitPitch + look.dy * CAM.orbitSens,
            CAM.orbitPitchMin, CAM.orbitPitchMax,
          );
        }
        if (look.wheel) {
          if (this.mode !== 1) { this.mode = 1; this._seedOrbit(); }
          this.orbitDist = clamp(
            this.orbitDist + look.wheel * CAM.orbitZoomStep,
            CAM.orbitDistMin, CAM.orbitDistMax,
          );
        }
        this._lastLook = this._now;
      }
    }

    const desired = this._desired;
    const lookTarget = this._lookTarget;

    if (this.mode === 1) {
      // ---- GTA-style orbit ----
      // idle while driving → ease back behind the vehicle
      const idle = this._now - this._lastLook > CAM.orbitIdle;
      if (idle && Math.abs(van.speed) > 2 && !uiOpen) {
        const behind = van.heading;
        // shortest-arc ease onto the behind-position (wrap-safe — a plain
        // numeric damp would spin the long way across the ±π seam)
        this.orbitYaw += angleDelta(this.orbitYaw, behind) * (1 - Math.exp(-CAM.orbitRecenter * dt));
        this.orbitPitch = damp(this.orbitPitch, 0.32, CAM.orbitRecenter, dt);
      }
      // don't let the camera sink under the terrain
      const cp = Math.cos(this.orbitPitch), sp = Math.sin(this.orbitPitch);
      desired.set(
        van.position.x - Math.sin(this.orbitYaw) * this.orbitDist * cp,
        van.position.y + 1.2 + sp * this.orbitDist,
        van.position.z - Math.cos(this.orbitYaw) * this.orbitDist * cp,
      );
      desired.y = Math.max(desired.y, this.world.heightAt(desired.x, desired.z) + 0.8);
      if (this._first) this.pos.copy(desired);
      this.pos.lerp(desired, 1 - Math.exp(-CAM.orbitLag * dt));
      lookTarget.set(van.position.x, van.position.y + 1.4, van.position.z);
    } else if (this.mode === 0) {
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
      const swing = -van.roll * 6;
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
    } else if (this.mode === 3) {
      // first person — driver's seat, eye behind the windscreen. The
      // cabin shell back-faces are culled from inside, so the view ahead
      // is clear; a slight roll follows the chassis lean.
      const rx = f.z, rz = -f.x; // right = up × forward
      desired.set(
        van.position.x + f.x * 0.35 - rx * 0.33,
        van.position.y + 1.42,
        van.position.z + f.z * 0.35 - rz * 0.33,
      );
      this.pos.copy(desired);
      lookTarget.set(
        van.position.x + f.x * 20,
        van.position.y + 1.15,
        van.position.z + f.z * 20,
      );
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

    this.look.lerp(lookTarget, 1 - Math.exp(-(this.mode >= 2 ? 18 : 8) * dt));
    if (this._first) { this.look.copy(lookTarget); this._first = false; }

    this.camera.position.copy(this.pos);
    this.camera.lookAt(this.look);
  }
}
