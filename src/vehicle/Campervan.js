/**
 * Campervan.js — the player vehicle.
 *
 * campervan.glb ships 4 paint variants (Blue/Green/Orange/Red groups);
 * one is kept and normalised to ~4.7 m. Physics is a balanced 2D arcade
 * model: world-space velocity (vx, vz) + angular inertia (angVel), split
 * each step into vehicle-local forward/lateral speed. Longitudinal forces
 * (throttle, brakes, drag) act on fwdSpeed; lateral tire grip exponentially
 * damps latSpeed (hard on tarmac, loose on grass), so corners carve with a
 * small drift angle instead of snapping like a bicycle on rails. Pitch/roll
 * come from ground sampling plus restrained weight transfer.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { clamp, damp, angleDelta } from '../utils/math.js';

const V = CONFIG.van;
const MODEL_BASE_YAW = Math.PI / 2; // asset's long axis is X, nose ends up on +Z

export class Campervan {
  constructor(gltf, world, paintName) {
    this.world = world;
    this.group = new THREE.Group();       // physics transform (Y-up, heading)
    this.chassis = new THREE.Group();      // + pitch/roll body language
    this.group.add(this.chassis);
    this._loadModel(gltf, paintName);

    // state
    this.position = new THREE.Vector3();
    this.heading = 0;
    this.vx = 0;             // world-space velocity (m/s)
    this.vz = 0;
    this.angVel = 0;         // yaw rate (rad/s) — has inertia, unlike the
                             // old bicycle model that set it directly
    this.speed = 0;          // signed forward speed (fwdSpeed, m/s)
    this.wheelAngle = 0;
    this.pitch = 0;
    this.roll = 0;
    this.distance = 0;
    this.onRoad = true;

    this._groundPitch = 0;
    this._groundRoll = 0;
    this._steerInput = 0; // smoothed driver input (wheelAngle's rate limit)
    // scratch: `forward` returns this (never retained across frames)
    this._fwd = new THREE.Vector3();
  }

  /**
   * campervan.glb bakes a shared rotX(−90°) (the FBX Z-up fix) into every
   * variant, but some variants carry an EXTRA rotation on top of it — the
   * green one is exported lying on its side. Detect any rotation beyond
   * the shared base and undo it (around the model's centre, so the pieces
   * don't orbit).
   */
  _undoVariantRoll(model, bakedQuat) {
    if (!bakedQuat) return;
    const qBase = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
    // extra = baked ∘ base⁻¹ (verified empirically: this order turns the
    // rolled green variant into clean 2.81 × 2.18 × 1.87 van proportions)
    const qExtra = bakedQuat.clone().multiply(qBase.clone().invert());
    const identity = new THREE.Quaternion();
    if (qExtra.angleTo(identity) < 0.15) return; // nothing to fix (< ~9°)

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

  _loadModel(gltf, paintName) {
    const scene = gltf.scene;
    scene.updateMatrixWorld(true);

    // The model tree is: Sketchfab_model → fbx → RootNode → {Blue, Geen, Orange, Red}
    let rootNode = null;
    scene.traverse((o) => {
      if (!rootNode && o.name === 'RootNode') rootNode = o;
    });
    const variants = rootNode ? rootNode.children.filter((c) => c.children.length) : [scene];
    const wanted = { blue: 'Blue', green: 'Geen', orange: 'Orange', red: 'Red' }[paintName] || 'Blue';
    let pick = variants.find((v) => v.name === wanted) || variants[0];

    // bake the picked variant into a fresh group. NOTE: the four variants
    // sit at different positions/rotations in the file, and the transform
    // must end up IN THE VERTICES — Object3D.applyMatrix4 would only
    // decompose it into local mesh transforms and skew the measurements.
    const model = new THREE.Group();
    const inv = new THREE.Matrix4().copy(scene.matrixWorld).invert();
    pick.updateMatrixWorld(true);
    let bakedQuat = null;
    pick.traverse((o) => {
      if (o.isMesh) {
        const m = new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld);
        if (!bakedQuat) {
          bakedQuat = new THREE.Quaternion();
          m.decompose(new THREE.Vector3(), bakedQuat, new THREE.Vector3());
        }
        const geo = o.geometry.clone();
        geo.applyMatrix4(m);
        const mesh = new THREE.Mesh(geo, o.material);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        model.add(mesh);
      }
    });
    model.updateMatrixWorld(true);
    this._undoVariantRoll(model, bakedQuat);

    // --- normalise: scale to target length, ground it, centre it ---
    // NOTE: rotate BEFORE measuring — the centre compensation must be in
    // the final (yawed) frame, otherwise T + R·c leaves the van offset.
    const bb = new THREE.Box3().setFromObject(model);
    const size = bb.getSize(new THREE.Vector3());
    const length = Math.max(size.x, size.z); // the model's long axis
    const scale = V.length / length;
    model.scale.setScalar(scale);
    // variants sit at different rotations in the file — detect the long
    // axis after baking so the van always ends up nose-forward on +Z
    const yaw = size.x >= size.z ? MODEL_BASE_YAW : 0;
    model.rotation.y = yaw;
    model.updateMatrixWorld(true);

    const bb2 = new THREE.Box3().setFromObject(model);
    const center = bb2.getCenter(new THREE.Vector3());
    model.position.set(-center.x, -bb2.min.y, -center.z);
    this.modelYaw = yaw;

    this.chassis.add(model);
    this.model = model;
  }

  place(spawn) {
    this.position.copy(spawn.position);
    this.heading = spawn.heading;
    this._resetMotion();
    this._applyTransform();
  }

  /** Snap back onto the tarmac in the right lane, facing down the road. */
  resetToRoad() {
    const info = this.world.roadInfoAt(this.position.x, this.position.z);
    const p = info?.point ?? this.world.road.points[8];
    const rx = p.dirZ, rz = -p.dirX; // right = up × forward
    const lane = CONFIG.road.halfWidth * 0.45;
    this.position.set(p.x + rx * lane, p.y, p.z + rz * lane);
    this.heading = Math.atan2(p.dirX, p.dirZ);
    this._resetMotion();
  }

  /** Zero all motion + driver state (shared by place() and resetToRoad()). */
  _resetMotion() {
    this.vx = 0;
    this.vz = 0;
    this.angVel = 0;
    this.speed = 0;
    this.wheelAngle = 0;
    this._steerInput = 0;
  }

  /** Unit forward vector — a reused scratch instance (don't store it). */
  get forward() {
    return this._fwd.set(Math.sin(this.heading), 0, Math.cos(this.heading));
  }

  update(dt, input, autopilot) {
    // ---- inputs (autopilot can be overridden by the player) ----
    let steerCmd = input.steer;
    let throttle = input.throttle;
    let brake = input.brake;
    if (autopilot && Math.abs(input.steer) < 0.1 && !brake) {
      ({ steerCmd, throttle, brake } = this._autopilotInputs());
    }
    // smooth the driver's steering command itself so keyboard/touch taps
    // never jerk the wheel
    this._steerInput = damp(this._steerInput, steerCmd, 12, dt);
    steerCmd = this._steerInput;

    // ---- steering & angular inertia ----
    // the steering wheel has speed-faded authority and a rate limit; the
    // yaw rate then chases the bicycle target at V.yawResponse — angular
    // inertia is what makes this feel like a four-wheeler, not a rail car.
    // Uses last frame's fwdSpeed (this.speed), which is the standard trick
    // to break the steering/projection circular dependency.
    const speedFade = 1 / (1 + Math.abs(this.speed) * V.steerFade);
    const targetWheel = steerCmd * V.maxSteer * speedFade;
    this.wheelAngle = damp(this.wheelAngle, targetWheel, V.steerRate, dt);

    // turn-in scaling: authority ramps from zero below V.turnInSpeed so
    // the van never pirouettes at a standstill. Note the bicycle term's
    // sign is naturally correct in reverse (negative fwdSpeed flips the
    // yaw, so the nose sweeps opposite the steer — like a real car).
    const turnIn = clamp(Math.abs(this.speed) / V.turnInSpeed, 0, 1);
    const yawTarget = (this.speed / V.wheelbase) * Math.tan(this.wheelAngle)
      * (1 + V.yawRateBoost * speedFade)
      * turnIn;
    // sanity clamp on the target itself (steep lock at speed)
    const maxYaw = Math.min(2.0, 12 / Math.max(Math.abs(this.speed), 1) + 0.3);
    const yawResponse = this.onRoad ? V.yawResponse : V.yawResponseOffroad;
    this.angVel = damp(this.angVel, clamp(yawTarget, -maxYaw, maxYaw), yawResponse, dt);
    this.heading += this.angVel * dt;

    // ---- local-frame velocity split (on the NEW body axes) ----
    // project world velocity onto the axes AFTER the yaw step: turning the
    // body under the velocity is exactly what generates lateral speed
    // (v·sin(Δheading) per step) — the sideways slip the tires then fight.
    const sinH = Math.sin(this.heading), cosH = Math.cos(this.heading);
    let fwdSpeed = this.vx * sinH + this.vz * cosH;
    let latSpeed = this.vx * cosH - this.vz * sinH;

    // ---- longitudinal forces (on fwdSpeed) ----
    const maxSpeed = this.onRoad ? V.maxSpeedRoad : V.maxSpeedOffroad;
    let dv = 0;
    if (throttle > 0) dv += throttle * V.accel * (fwdSpeed < 0 ? 2.2 : 1);
    if (brake > 0) {
      if (fwdSpeed > 0.4) dv -= brake * V.brake;
      else dv -= brake * V.accel * 0.55; // reverse
    }
    if (throttle === 0 && brake === 0) dv -= Math.sign(fwdSpeed) * 1.2; // engine braking
    dv -= V.drag * fwdSpeed + V.dragQuadratic * fwdSpeed * Math.abs(fwdSpeed);
    if (!this.onRoad) dv -= Math.sign(fwdSpeed) * 2.6; // grass drag
    const accel = dv; // m/s², pre-integration — drives the squat
    fwdSpeed = clamp(fwdSpeed + accel * dt, -V.reverseSpeed, maxSpeed);

    // ---- lateral tire grip ----
    // exponential decay at the grip rate: hard on tarmac (corners carve),
    // loose on grass (slides linger). Frame-rate independent by construction.
    const gripRate = this.onRoad ? V.grip : V.offroadGrip;
    latSpeed *= Math.exp(-gripRate * dt);

    // ---- reconstruct world velocity + integrate position ----
    this.speed = fwdSpeed;
    this.vx = fwdSpeed * sinH + latSpeed * cosH;
    this.vz = fwdSpeed * cosH - latSpeed * sinH;
    this.position.x += this.vx * dt;
    this.position.z += this.vz * dt;
    this.distance += Math.abs(fwdSpeed) * dt;

    // ---- ground conforming ----
    // track the road index continuously within a window around the previous
    // index — a raw global nearest can jump to a different road section when
    // the road curls back near itself
    const f = this.forward; // sample the ground along the BODY heading
    const info = this.world.roadInfoAt(this.position.x, this.position.z);
    if (this.roadIndex != null) {
      this.roadIndex = this.world.road.nearestAlong(this.roadIndex, this.position.x, this.position.z) ?? this.roadIndex;
    } else if (info) {
      this.roadIndex = Math.round(info.indexF);
    }
    const roadPt = this.world.road.points[Math.min(this.roadIndex ?? 8, this.world.road.points.length - 1)];
    this.onRoad = !!info && info.dist <= CONFIG.road.halfWidth + 0.4;

    this.position.y = this.world.heightAt(this.position.x, this.position.z);

    const hF = this.world.heightAt(this.position.x + f.x * 1.6, this.position.z + f.z * 1.6);
    const hB = this.world.heightAt(this.position.x - f.x * 1.6, this.position.z - f.z * 1.6);
    const rx = -f.z, rz = f.x; // right vector
    const hR = this.world.heightAt(this.position.x + rx * 0.85, this.position.z + rz * 0.85);
    const hL = this.world.heightAt(this.position.x - rx * 0.85, this.position.z - rz * 0.85);

    let gp = Math.atan2(hB - hF, 3.2);  // +pitch = nose down
    let gr = Math.atan2(hL - hR, 1.7); // +roll = leans right
    if (!this.onRoad) {
      const t = performance.now() * 0.001 * Math.abs(this.speed);
      gp += Math.sin(t * 7.3) * V.bumpOffroad;
      gr += Math.sin(t * 5.1 + 1.7) * V.bumpOffroad;
    }
    this._groundPitch = damp(this._groundPitch, gp, 6, dt);
    this._groundRoll = damp(this._groundRoll, gr, 6, dt);

    // ---- body language ----
    // restrained weight transfer: squat from the clamped longitudinal
    // accel, lean from the lateral (centrifugal) force this.speed * angVel,
    // both clamped so crests + hard braking stay readable. Pre-integration
    // values keep the pose frame-rate independent.
    const latForce = clamp(this.speed * this.angVel, -6, 6); // m/s², clamped
    const targetRoll = this._groundRoll - latForce * V.bodyRoll;
    const targetPitch = this._groundPitch + clamp(accel, -8, 8) * V.squat * Math.sign(this.speed || 1) * -1;
    this.pitch = damp(this.pitch, targetPitch, 4, dt);
    this.roll = damp(this.roll, targetRoll, 4, dt);

    this._applyTransform();
  }

  _applyTransform() {
    this.group.position.copy(this.position);
    this.group.rotation.set(0, this.heading, 0, 'YXZ');
    this.chassis.rotation.set(this.pitch, 0, this.roll, 'YXZ');
    this.model.rotation.y = this.modelYaw;
  }

  // ---- autopilot: aim at a point ahead on the road, cruise sensibly ----
  _autopilotInputs() {
    const A = CONFIG.autopilot;
    const road = this.world.road;
    const idx = clamp(this.roadIndex ?? 8, 0, road.points.length - 2);

    // curvature ahead decides the cruise speed
    let maxCurv = 0;
    for (let i = 2; i <= 16; i++) {
      const a = road.points[Math.min(idx + i - 1, road.points.length - 1)];
      const b = road.points[Math.min(idx + i, road.points.length - 1)];
      maxCurv = Math.max(maxCurv, Math.abs(angleDelta(
        Math.atan2(a.dirX, a.dirZ), Math.atan2(b.dirX, b.dirZ)
      )));
    }

    // lateral offset: ease off while re-centering
    const here = this.world.roadInfoAt(this.position.x, this.position.z);
    const lat = here ? here.dist : 10;
    const targetSpeed = Math.min(
      A.cruise,
      A.cruise / (1 + maxCurv * 14),
      A.cruise * clamp(1.4 - lat * 0.09, 0.4, 1)
    );
    const throttle = this.speed < targetSpeed ? 1 : 0;
    const brake = this.speed > targetSpeed * 1.12 ? 1 : 0;

    // aim closer while far from the centreline (recover), further when settled
    const look = A.lookahead * (lat > 3 ? 0.7 : 1);
    const aheadIdx = Math.min(idx + Math.max(4, Math.round(this.speed * look / CONFIG.road.step)), road.points.length - 1);
    const target = road.points[aheadIdx];
    // keep the lane: aim down the middle of the right lane
    const lane = CONFIG.road.halfWidth * 0.45;
    const tx = target.x + target.dirZ * lane;
    const tz = target.z - target.dirX * lane;
    const dx = tx - this.position.x, dz = tz - this.position.z;
    const desired = Math.atan2(dx, dz);
    const err = angleDelta(this.heading, desired);
    const steerCmd = clamp(err * 3.0, -1, 1);

    return { steerCmd, throttle, brake };
  }
}
