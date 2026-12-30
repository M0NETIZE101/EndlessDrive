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
import { undoVanVariantRoll, VAN_VARIANTS, extractMuscleCarParts, MUSCLE_VARIANTS } from '../world/carGeometry.js';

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
    this.wheelRefs = null;   // muscle-car bodies expose their 4 wheel meshes
    this.wheelSpin = 0;      // accumulated rolling angle (rad)
    this.wheelRadius = 0.3;  // set by the model loaders
    this.pitch = 0;
    this.roll = 0;
    this.distance = 0;
    this.onRoad = true;

    this._groundPitch = 0;
    this._groundRoll = 0;
    this._steerInput = 0; // smoothed driver input (wheelAngle's rate limit)
    this.invertSteer = false; // settings: flip manual steering polarity
    // chassis spring state (visual roll/pitch have momentum)
    this._rollVel = 0;
    this._pitchVel = 0;
    this._latDemand = 0;  // last frame's lateral tire demand (m/s²) —
                          // drives the understeer/oversteer balance
    // autopilot PD state (decoupled damping needs the error derivative)
    this._apErrRate = 0;
    this._apLastErr = 0;
    // scratch: `forward` returns this (never retained across frames)
    this._fwd = new THREE.Vector3();
  }

  /**
   * campervan.glb bakes a shared rotX(−90°) (the FBX Z-up fix) into every
   * variant, but some variants carry an EXTRA rotation on top of it — the
   * green one is exported lying on its side. The detection + fix lives in
   * carGeometry.undoVanVariantRoll so the player van, AI traffic and the
   * garage all share ONE implementation.
   */
  _loadModel(gltf, paintName) {
    // garage swaps must not stack two bodies: drop the previous shell first
    // (also clears wheelRefs — van shells have no articulable wheels)
    this._dropModel();
    const scene = gltf.scene;
    scene.updateMatrixWorld(true);

    // The model tree is: Sketchfab_model → fbx → RootNode → {Blue, Geen, Orange, Red}
    // (node names resolve through the shared VAN_VARIANTS map — the green
    // variant is exported as "Geen", a typo baked into the asset)
    let rootNode = null;
    scene.traverse((o) => {
      if (!rootNode && o.name === 'RootNode') rootNode = o;
    });
    const variants = rootNode ? rootNode.children.filter((c) => c.children.length) : [scene];
    const wanted = VAN_VARIANTS[paintName?.toLowerCase()] || VAN_VARIANTS.blue;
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
    undoVanVariantRoll(model, bakedQuat);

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

  /**
   * Garage support: swap the vehicle model cleanly. `id` is either a van
   * paint ('blue'|'green'|'orange'|'red') or a muscle car paint
   * ('muscle-red'|'muscle-blue'). The old model group is removed and
   * disposed, the new one is baked through the same pipeline and grounded
   * with wheel clearance at the current position. Motion state is
   * untouched — only the visual shell changes. Muscle cars keep their four
   * wheels as separate meshes (see _loadMuscleCarModel) so they spin and
   * steer; the campervan GLB has no wheel nodes, so its wheels stay merged.
   */
  setVehicle(id, assets) {
    const paint = ['blue', 'green', 'orange', 'red'].includes(id) ? id : null;
    if (paint) {
      this._loadModel(assets.vanGltf, paint);
    } else if (id.startsWith('muscle-')) {
      this._loadMuscleCarModel(assets.carsGltf, id.slice(7));
    } else {
      return false;
    }
    this._applyTransform();
    return true;
  }

  /**
   * Muscle-car body for the garage (muscle_car_low_poly.glb). Unlike the
   * merged van shells, this one keeps its four wheel meshes — update()
   * spins them with speed and steers the front pair with wheelAngle.
   */
  _loadMuscleCarModel(carsGltf, paintName) {
    this._dropModel();
    const nodeName = MUSCLE_VARIANTS[paintName];
    const parts = nodeName && carsGltf?.scene
      ? extractMuscleCarParts(carsGltf.scene, nodeName, V.length)
      : null;
    if (!parts) {
      console.warn(`[van] no muscle car variant "${paintName}" — keeping current body`);
      return false;
    }
    const bodyMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 });
    const glassMat = new THREE.MeshStandardMaterial({
      color: 0x39434a, roughness: 0.2, metalness: 0.4,
      transparent: true, opacity: 0.35, depthWrite: false,
    });
    const model = new THREE.Group();
    const body = new THREE.Mesh(parts.body, bodyMat);
    body.castShadow = true;
    body.receiveShadow = true;
    model.add(body);
    if (parts.window) {
      const glass = new THREE.Mesh(parts.window, glassMat);
      glass.renderOrder = 2;
      model.add(glass);
    }
    this.wheelRefs = [];
    for (const w of parts.wheels) {
      const wm = new THREE.Mesh(w.geo, bodyMat);
      wm.castShadow = true;
      wm.position.set(w.x, w.y, w.z);
      wm.rotation.order = 'YXZ'; // yaw (steer) then spin
      model.add(wm);
      this.wheelRefs.push({ mesh: wm, front: w.front });
    }
    this.wheelRadius = parts.wheels.length
      ? Math.max(0.05, parts.wheels[0].geo.boundingBox.getSize(new THREE.Vector3()).y / 2)
      : 0.3;
    this.wheelSpin = 0;
    this.modelYaw = 0; // extractor bakes nose on +Z already
    this.model = model;
    this.chassis.add(model);
    return true;
  }

  /** Remove + dispose the current body (shared by every model loader). */
  _dropModel() {
    if (this.model) {
      this.chassis.remove(this.model);
      this.model.traverse((o) => {
        if (o.isMesh) o.geometry.dispose();
      });
      this.model = null;
    }
    this.wheelRefs = null; // van shells have no articulable wheels
  }

  place(spawn) {
    this.position.copy(spawn.position);
    this.heading = spawn.heading;
    // re-seed road tracking + the trip odometer: the spawn object carries
    // the centreline index (world.spawn() → index 8), so the van's road
    // bookkeeping matches its position instead of trailing the demo drive
    this.roadIndex = spawn.index ?? this.roadIndex;
    this.distance = 0;
    this._resetMotion();
    this._applyTransform();
  }

  /** Snap back onto the tarmac in the right lane, facing down the road. */
  resetToRoad() {
    // fall back to the TRACKED index (never a hardcoded point 8 — the demo
    // drive may be kilometres down the road when this is called)
    const pts = this.world.road.points;
    const info = this.world.roadInfoAt(this.position.x, this.position.z);
    const p = info?.point
      ?? pts[Math.min(this.roadIndex ?? 8, pts.length - 1)]
      ?? pts[pts.length - 1];
    if (!p) return; // degenerate world (no road yet) — keep current pose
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

  /**
   * Forgiving autopilot takeover (T): start from a clean PD slate — no
   * stale error derivative from manual driving, no brake jolt on engage.
   */
  engageAutopilot() {
    this._apErrRate = 0;
    this._apLastErr = 0;
  }

  /** Unit forward vector — a reused scratch instance (don't store it). */
  get forward() {
    return this._fwd.set(Math.sin(this.heading), 0, Math.cos(this.heading));
  }

  update(dt, input, autopilot) {
    // ---- dt clamping ----
    // frame spikes (tab stalls, chunk-build hitches) must not teleport the
    // van through corners — the same physics runs, just in smaller bites.
    let steps = 1;
    if (dt > V.maxDt) steps = Math.min(4, Math.ceil(dt / V.maxDt));
    const h = dt / steps;
    for (let s = 0; s < steps; s++) this._step(h, input, autopilot);
    this._updateWheels(dt);
  }

  /**
   * Wheel articulation for the muscle-car bodies (the campervan GLB has
   * no separate wheel nodes, so its wheels stay merged and this no-ops).
   * Spin follows the rolling distance (speed / radius); the front pair
   * steers with the same smoothed wheelAngle the physics uses.
   */
  _updateWheels(dt) {
    if (!this.wheelRefs?.length) return;
    this.wheelSpin += (this.speed / this.wheelRadius) * dt;
    for (const w of this.wheelRefs) {
      w.mesh.rotation.x = this.wheelSpin;
      if (w.front) w.mesh.rotation.y = this.wheelAngle;
    }
  }

  /** One physics sub-step of at most V.maxDt seconds. */
  _step(dt, input, autopilot) {
    // ---- inputs (autopilot can be overridden by the player) ----
    let steerCmd = input.steer;
    let throttle = input.throttle;
    let brake = input.brake;
    if (autopilot && Math.abs(input.steer) < 0.1 && !brake) {
      ({ steerCmd, throttle, brake } = this._autopilotInputs(dt));
      // NOTE: invertSteer deliberately does NOT apply here — the autopilot
      // computes its command from world-space heading error, so flipping
      // it would steer AWAY from the lane (the double-inversion trap)
    } else {
      // steering polarity: the raw input is mirrored, so negate it for the
      // default (non-inverted) scheme; invertSteer keeps the raw polarity
      if (!this.invertSteer) steerCmd = -steerCmd;
      // PROGRESSIVE manual steering curve (gentle near centre, full at
      // lock) — small corrections stay relaxed, slowroads feel. Deliberately
      // NOT applied to the autopilot's world-space command (it would dilute
      // the AP's tuned gain).
      steerCmd = steerCmd * (V.steerProgressive + (1 - V.steerProgressive) * Math.abs(steerCmd));
    }
    // smooth the driver's steering command itself so keyboard/touch taps
    // never jerk the wheel
    this._steerInput = damp(this._steerInput, steerCmd, autopilot ? 12 : 6, dt);
    steerCmd = this._steerInput;

    // ---- steering & angular inertia ----
    // the steering wheel has speed-faded authority and a rate limit; the
    // yaw rate then chases the axle-model target at V.yawResponse — angular
    // inertia is what makes this feel like a four-wheeler, not a rail car.
    // Uses last frame's fwdSpeed (this.speed), which is the standard trick
    // to break the steering/projection circular dependency.
    const speedFade = 1 / (1 + Math.abs(this.speed) * V.steerFade);
    const targetWheel = steerCmd * V.maxSteer * speedFade;
    // speed-coupled front-axle turn-in delay: at speed the front tires need
    // to load up before the van commits, so wheel response deliberately lags
    const turnInLag = 1 / (1 + Math.abs(this.speed) * V.turnInLag * 0.015);
    // released wheel self-centers faster than it turns in (no endless
    // wandering after a swerve)
    const centering = Math.abs(steerCmd) < 0.05 && Math.abs(targetWheel) < 0.02;
    const wheelRate = (centering ? V.steerRate + V.steerCenter : V.steerRate) * turnInLag;
    this.wheelAngle = damp(this.wheelAngle, targetWheel, wheelRate, dt);

    // turn-in scaling: authority ramps from zero below V.turnInSpeed so
    // the van never pirouettes at a standstill. Note the bicycle term's
    // sign is naturally correct in reverse (negative fwdSpeed flips the
    // yaw, so the nose sweeps opposite the steer — like a real car).
    const turnIn = clamp(Math.abs(this.speed) / V.turnInSpeed, 0, 1);
    // understeer/oversteer balance from the tire model's last lateral
    // demand (_latDemand, m/s²): as it approaches saturation the front axle
    // can't add more yaw (safe understeer); hard throttle on an already
    // loaded rear axle lets it step out a little (oversteer hint).
    const satF = clamp(1 - Math.abs(this._latDemand) / V.tireSaturation, 0.55, 1);
    const rearLoose = 1 + (throttle > 0.5 && this._latDemand < 0 ? 0.12 : 0);
    const yawTarget = (this.speed / V.wheelbase) * Math.tan(this.wheelAngle)
      * (1 + V.yawRateBoost * speedFade)
      * turnIn * (0.55 + 0.45 * satF) * rearLoose;
    // sanity clamp on the target itself (steep lock at speed)
    const maxYaw = Math.min(1.0, 5.5 / Math.max(Math.abs(this.speed), 1));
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
    // off-road ceiling eases in over ~3 s instead of clamping instantly:
    // hitting grass at 120 km/h now decelerates smoothly (the grass drag
    // term below keeps pushing too), rather than snapping the speed in one
    // frame — which also threw the driver forward with a huge fake pitch
    const maxSpeed = this.onRoad ? V.maxSpeedRoad : V.maxSpeedOffroad;
    this._offroadCap = damp(this._offroadCap ?? V.maxSpeedRoad, maxSpeed, 1.6, dt);
    // road-surface awareness: gravity along the body's forward axis. The
    // ground pitch is signed nose-down (see _groundPitch below), so a climb
    // (nose up) decelerates the van and a descent lets it run away —
    // matches what the road grades in Road.js actually do to the terrain.
    const slopeAccel = V.gravity * Math.sin(this._groundPitch);
    let dv = slopeAccel;
    if (throttle > 0) dv += throttle * V.accel * (fwdSpeed < 0 ? 2.2 : 1);
    if (brake > 0) {
      if (fwdSpeed > 0.4) dv -= brake * V.brake;
      else dv -= brake * V.accel * 0.55; // reverse
    }
    if (throttle === 0 && brake === 0) dv -= Math.sign(fwdSpeed) * 1.2; // engine braking
    dv -= V.drag * fwdSpeed + V.dragQuadratic * fwdSpeed * Math.abs(fwdSpeed);
    // soft off-road recovery: gradual grass drag (never a wall that strands
    // you) — the van always keeps crawling toward the tarmac
    if (!this.onRoad) dv -= Math.sign(fwdSpeed) * V.offroadDrag;
    const accel = dv; // m/s², pre-integration — drives the squat
    fwdSpeed = clamp(fwdSpeed + accel * dt, -V.reverseSpeed, this._offroadCap);

    // ---- lateral tire grip (slip-angle-aware, saturating) ----
    // The tire force builds linearly with the slip (slip angle × stiffness)
    // and then SATURATES at tireSaturation (μ·g): a real tire can only push
    // so hard. The old exponential decay had no ceiling, so the van could
    // change direction as hard as the steering asked — bicycle-snappy. On
    // grass the saturation ceiling and stiffness both drop (slides linger).
    // Weight transfer: braking loads the front axle (more grip), hard
    // acceleration unloads it.
    const surface = this.onRoad ? 1 : V.offroadGrip / V.grip;
    const loadShift = brake * V.brakeFrontBoost - throttle * V.accelFrontDrop;
    const gripRate = V.grip * surface * (1 + loadShift);
    const sat = V.tireSaturation * surface;
    // velocity-form tire curve: linear region, then flat at the μ ceiling
    let latAcc = -clamp(latSpeed * gripRate, -sat, sat);
    this._latDemand = Math.abs(latAcc); // feeds the yaw model next frame
    latSpeed += latAcc * dt;

    // ---- reconstruct world velocity + integrate position ----
    this.speed = fwdSpeed;
    this.vx = fwdSpeed * sinH + latSpeed * cosH;
    this.vz = fwdSpeed * cosH - latSpeed * sinH;
    this.position.x += this.vx * dt;
    this.position.z += this.vz * dt;
    this.distance += Math.abs(fwdSpeed) * dt;

    // ---- building collision ----
    // push-out + slide against building footprints: done AFTER integrating
    // position and BEFORE ground conforming, so the van settles on the
    // plaza surface at the corrected spot. Velocity is only touched in this
    // helper (removing the into-wall component), never the heading.
    if (this._collideBuildings()) {
      this.speed = this.vx * sinH + this.vz * cosH; // HUD/physics stay in sync
    }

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
    // restrained weight transfer, now on SECOND-ORDER chassis springs
    // (spring + damper) instead of a first-order follow: the body keeps a
    // little momentum after the force goes away, which is what makes the
    // van feel heavy over crests and in S-bends. Separate from the heading
    // integrator — visual only.
    const latForce = clamp(this.speed * this.angVel, -6, 6); // m/s², clamped
    const targetRoll = this._groundRoll + latForce * V.bodyRoll;
    const targetPitch = this._groundPitch + clamp(accel, -8, 8) * V.squat * Math.sign(this.speed || 1) * -1;
    this._rollVel += ((targetRoll - this.roll) * V.rollSpring - this._rollVel * V.rollDamp) * dt;
    this.roll += this._rollVel * dt;
    this._pitchVel += ((targetPitch - this.pitch) * V.pitchSpring - this._pitchVel * V.pitchDamp) * dt;
    this.pitch += this._pitchVel * dt;

    this._applyTransform();
  }

  // ---- building collision: circle probes vs oriented footprints ----
  /**
   * Two probe circles (radius 1.5 m) at ±0.85 m along the body forward
   * axis sample the van against nearby building footprints. On a hit the
   * van is pushed out along the wall normal and ONLY the into-wall
   * velocity component is removed, so the van slides along walls instead
   * of sticking or bouncing. Buildings only — no traffic, people, lamps
   * or trees, and no damage.
   */
  _collideBuildings() {
    const RADIUS = 1.5, FORWARD = 0.85;
    const boxes = [];
    const cx = this.position.x, cz = this.position.z;
    // gather from both city sources: endless-town rows and the destination
    // city grid. Cheap centre-distance reject first (reach 0.85 + 1.5 m
    // probe, plus generous box half-diagonal margin)
    for (const src of [this.world.city?._placed, this.world.destination?.placed]) {
      if (!src) continue;
      for (const b of src) {
        // reject by centre distance minus the FARTHEST possible contact:
        // along the diagonal the probe circle first touches at
        // hypot(e1 + R, e2 + R) from the box centre, and the probe itself
        // rides 0.85 m ahead/behind the van centre. A flat cutoff (or
        // R + half-diagonal) misses the end face of a long wall.
        const ddx = b.x - cx, ddz = b.z - cz;
        const reach = FORWARD + Math.hypot(b.e1 + RADIUS, b.e2 + RADIUS);
        if (ddx * ddx + ddz * ddz < reach * reach) boxes.push(b);
      }
    }
    if (!boxes.length) return false;

    const fx = this.forward.x, fz = this.forward.z;
    let hit = false;
    // two iterations: the push-out of probe B can move the van back into
    // a wall probe A just resolved — one extra pass settles that
    for (let iter = 0; iter < 2; iter++) {
      for (const sgn of [1, -1]) {
        // probe centre: ±FORWARD along body forward
        const prx = this.position.x + fx * FORWARD * sgn;
        const prz = this.position.z + fz * FORWARD * sgn;
        for (const b of boxes) {
          // probe centre in box-local coords (a1 = facade, a2 = depth axes)
          const lx = (prx - b.x) * b.a1x + (prz - b.z) * b.a1z;
          const lz = (prx - b.x) * b.a2x + (prz - b.z) * b.a2z;
          // closest point on the rectangle, and push-out vector
          let nx, nz, depth;
          if (Math.abs(lx) <= b.e1 && Math.abs(lz) <= b.e2) {
            // centre INSIDE the box: no closest-point normal exists — push
            // out through the nearest face by (face distance + RADIUS)
            const dxl = b.e1 - Math.abs(lx); // distance to left/right face
            const dzl = b.e2 - Math.abs(lz); // distance to front/back face
            if (dxl < dzl) { // nearest is a facade (a1) face
              nx = b.a1x * Math.sign(lx || 1); nz = b.a1z * Math.sign(lx || 1);
              depth = dxl + RADIUS;
            } else { // nearest is a side (a2) face
              nx = b.a2x * Math.sign(lz || 1); nz = b.a2z * Math.sign(lz || 1);
              depth = dzl + RADIUS;
            }
          } else {
            // outside: closest point = clamp, normal = probe − closest
            const qx = clamp(lx, -b.e1, b.e1), qz = clamp(lz, -b.e2, b.e2);
            const ddx = lx - qx, ddz = lz - qz;
            const dist = Math.hypot(ddx, ddz);
            if (dist >= RADIUS) continue; // no contact
            if (dist < 1e-6) continue; // degenerate: probe centre ON the edge
            // world-space normal (box axes are unit, so this transform is
            // just the axis-weighted sum of the local deltas)
            nx = ddx * b.a1x + ddz * b.a2x;
            nz = ddx * b.a1z + ddz * b.a2z;
            const nlen = Math.hypot(nx, nz) || 1;
            nx /= nlen; nz /= nlen;
            depth = RADIUS - dist;
          }
          hit = true;
          // push the van out along the wall normal
          this.position.x += nx * depth;
          this.position.z += nz * depth;
          // remove ONLY the velocity into the wall — the tangential
          // component survives, so the van slides along the wall
          const vn = this.vx * nx + this.vz * nz;
          if (vn < 0) {
            this.vx -= nx * vn;
            this.vz -= nz * vn;
          }
        }
      }
      // second iteration re-tests with the corrected position — probe
      // centres are recomputed from this.position at the top of each pass
    }
    return hit;
  }

  _applyTransform() {
    this.group.position.copy(this.position);
    this.group.rotation.set(0, this.heading, 0, 'YXZ');
    this.chassis.rotation.set(this.pitch, 0, this.roll, 'YXZ');
    this.model.rotation.y = this.modelYaw;
  }

  // ---- autopilot: aim at a point ahead on the road, cruise sensibly ----
  /**
   * Steering is a PD law on the heading error. The old pure-P controller
   * (err × 3.0, no damping) oscillated: every correction overshot the lane
   * centre, so the demo drive zigzaged with a steering sign flip every
   * ~50 m. The D term (yaw-rate damping) opposes the steer while the nose
   * is already swinging toward the target, which settles the van onto the
   * lane; the recovery lookahead is now WIDENED (not shortened) when far
   * from the centreline, so re-centering aims ahead instead of hooking.
   * ?debug=ap logs + visualises target vs error (off by default).
   */
  _autopilotInputs(dt = 1 / 60) {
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

    // aim at the lane centre with a MINIMUM ARC LOOKAHEAD (18 m even at a
    // crawl — speed-scaled alone aimed 4 points ahead and twitched) and a
    // SIGNED lane error folded into the target offset: the aim point sits
    // proportionally further toward the road centre than the van's signed
    // offset, which kills steady-state drift without sharp cut-backs.
    const lane = CONFIG.road.halfWidth * 0.45;
    const here = this.world.roadInfoAt(this.position.x, this.position.z);
    let signedLat = 0;
    if (here?.point) {
      const p0 = here.point;
      // side of the road direction: +1 = van right of the centreline
      const sx = this.position.x - p0.x, sz = this.position.z - p0.z;
      signedLat = sx * p0.dirZ - sz * p0.dirX;
    }
    // cruise speed: curvature ahead + ease off while re-centering
    const lat = Math.abs(signedLat);
    const targetSpeed = Math.min(
      A.cruise,
      A.cruise / (1 + maxCurv * 14),
      A.cruise * clamp(1.4 - lat * 0.09, 0.4, 1)
    );
    const throttle = this.speed < targetSpeed ? 1 : 0;
    const brake = this.speed > targetSpeed * 1.12 ? 1 : 0;

    const look = A.lookahead * (lat > 3 ? 1.6 : 1);
    const lookDist = Math.max(this.speed * look, 18); // minimum arc distance
    const aheadIdx = Math.min(idx + Math.max(4, Math.round(lookDist / CONFIG.road.step)), road.points.length - 1);
    const target = road.points[aheadIdx];
    // signed error correction: signedLat is measured from the CENTRELINE,
    // so the correction acts on the error relative to the lane centre
    // (lane offset) — aiming 35 % past it, clamped
    const aimLane = lane - clamp(signedLat - lane, -3, 3) * 0.35;
    const tx = target.x + target.dirZ * aimLane;
    const tz = target.z - target.dirX * aimLane;
    const dx = tx - this.position.x, dz = tz - this.position.z;
    const desired = Math.atan2(dx, dz);
    const err = angleDelta(this.heading, desired);
    // P on the error, D decoupled into two terms: yaw-rate damping (the
    // nose is already swinging toward the target) and a LOW-PASSED error
    // derivative (the error itself is closing) — the raw derivative picks
    // up per-substep noise; the smoothed one damps the weave, not the turn.
    // Uses the REAL sub-step dt (not a hardcoded 1/60) so the derivative
    // term never spikes on low-FPS frames.
    const rawRate = (err - this._apLastErr) / dt;
    this._apLastErr = err;
    this._apErrRate = damp(this._apErrRate, rawRate, 8, dt);
    const steerCmd = clamp(
      err * A.steerGain - this.angVel * A.steerDamp - this._apErrRate * A.steerErrDamp,
      -1, 1,
    );

    if (A.debug) this._apDebug(err, steerCmd, tx, tz, aheadIdx);
    return { steerCmd, throttle, brake };
  }

  /** ?debug=ap diagnostics: sparse console log + a target marker in the scene. */
  _apDebug(err, steerCmd, tx, tz, aheadIdx) {
    this._apFrame = (this._apFrame || 0) + 1;
    if (this._apFrame % 60 === 0) {
      console.log(`[ap] idx=${aheadIdx} err=${err.toFixed(3)} steer=${steerCmd.toFixed(3)} ` +
        `yawRate=${this.angVel.toFixed(3)} lat=${this._apLat || '-'}`);
    }
    if (!this._apMarker) {
      const geo = new THREE.SphereGeometry(0.35, 8, 6);
      const mat = new THREE.MeshBasicMaterial({ color: 0xff00ff, depthTest: false });
      this._apMarker = new THREE.Mesh(geo, mat);
      this._apMarker.renderOrder = 999;
      this.world.scene?.add(this._apMarker);
    }
    this._apMarker.position.set(tx, this.world.heightAt(tx, tz) + 1.2, tz);
    this._apMarker.visible = true;
  }
}
