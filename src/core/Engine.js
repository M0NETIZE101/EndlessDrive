/**
 * Engine.js — renderer, camera, gradient sky, sun light.
 * Owns the fixed render loop and calls back into the game each frame.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';

export class Engine {
  constructor() {
    const canvas = document.getElementById('scene');
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.setSize(innerWidth, innerHeight);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    this.scene = new THREE.Scene();
    const v = CONFIG.view;
    this.scene.fog = new THREE.Fog(new THREE.Color(v.fog), v.fogNear, v.fogFar);

    this.camera = new THREE.PerspectiveCamera(
      CONFIG.camera.fov, innerWidth / innerHeight, CONFIG.camera.near, CONFIG.camera.far
    );

    // ---- gradient sky dome (unlit, unaffected by fog) ----
    this.sky = new THREE.Mesh(
      new THREE.SphereGeometry(CONFIG.camera.far * 0.9, 24, 12),
      new THREE.ShaderMaterial({
        side: THREE.BackSide,
        depthWrite: false,
        uniforms: {
          top: { value: new THREE.Color(v.skyTop) },
          horizon: { value: new THREE.Color(v.skyHorizon) },
        },
        vertexShader: /* glsl */`
          varying vec3 vDir;
          void main() {
            vDir = normalize(position);
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }`,
        fragmentShader: /* glsl */`
          uniform vec3 top;
          uniform vec3 horizon;
          varying vec3 vDir;
          void main() {
            float t = clamp(vDir.y * 1.6, 0.0, 1.0);
            gl_FragColor = vec4(mix(horizon, top, t), 1.0);
          }`,
      })
    );
    this.sky.frustumCulled = false;
    this.scene.add(this.sky);

    // ---- lights ----
    const hemi = new THREE.HemisphereLight(0xbdd6ea, 0x3d5233, 0.85);
    this.scene.add(hemi);

    const el = THREE.MathUtils.degToRad(CONFIG.view.sunElevation);
    const az = THREE.MathUtils.degToRad(CONFIG.view.sunAzimuth);
    this.sunDir = new THREE.Vector3(
      Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)
    ).normalize();

    const sun = new THREE.DirectionalLight(0xfff3d6, 2.0);
    sun.castShadow = true;
    sun.shadow.mapSize.set(CONFIG.view.shadowSize, CONFIG.view.shadowSize);
    const r = CONFIG.view.shadowRange;
    sun.shadow.camera.left = -r;
    sun.shadow.camera.right = r;
    sun.shadow.camera.top = r;
    sun.shadow.camera.bottom = -r;
    sun.shadow.camera.near = 10;
    sun.shadow.camera.far = 400;
    sun.shadow.bias = -0.0006;
    sun.shadow.normalBias = 0.02;
    this.scene.add(sun, sun.target);
    this.sun = sun;

    addEventListener('resize', () => this._resize());

    // ---- zone atmosphere state ----
    // fog/sky/sun tint interpolate toward the biome the player is in
    this._atmo = {
      fog: new THREE.Color(v.fog),
      skyTop: new THREE.Color(v.skyTop),
      horizon: new THREE.Color(v.skyHorizon),
      fogNear: v.fogNear,
      fogFar: v.fogFar,
      sun: new THREE.Color(0xfff3d6),
    };
    this._texel = null; // shadow texel size, computed lazily
  }

  _resize() {
    this.camera.aspect = innerWidth / innerHeight;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(innerWidth, innerHeight);
  }

  /**
   * Smoothly move fog / sky / sun tint toward the target biome palette.
   * Called every frame with the blended palette at the player position.
   */
  updateAtmosphere(target, dt) {
    const k = 1 - Math.exp(-0.8 * dt); // ~1.25 s time constant
    const a = this._atmo;
    a.fog.lerp(target.fog, k);
    a.skyTop.lerp(target.sky, k);
    a.horizon.lerp(target.horizon, k);
    a.fogNear += (target.fogNear - a.fogNear) * k;
    a.fogFar += (target.fogFar - a.fogFar) * k;

    this.scene.fog.color.copy(a.fog);
    this.scene.fog.near = a.fogNear;
    this.scene.fog.far = a.fogFar;
    this.sky.material.uniforms.top.value.copy(a.skyTop);
    this.sky.material.uniforms.horizon.value.copy(a.horizon);

    // sun tint: blend a warm neutral toward the zone fog colour slightly
    const t = CONFIG.biomes.sunTintStrength;
    this.sun.color.copy(a.sun).lerp(a.fog, t * 0.5);
  }

  /** Keep shadow frustum + sky centred on the player, snapped to shadow texels. */
  followFocus(pos) {
    // texel size in world units: (2·range / mapSize); snapping the shadow
    // camera centre to this grid stops shadows from shimmering while driving
    if (!this._texel) {
      const r = CONFIG.view.shadowRange;
      this._texel = (2 * r) / CONFIG.view.shadowSize;
    }
    const t = this._texel;
    const sx = Math.round(pos.x / t) * t;
    const sz = Math.round(pos.z / t) * t;

    this.sun.position.set(sx, pos.y, sz).addScaledVector(this.sunDir, 180);
    this.sun.target.position.set(sx, 0, sz);
    this.sky.position.copy(pos);
  }

  /** Graphics quality preset (menu setting). */
  setQuality(level) {
    if (level === 'high') {
      this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
      this._setShadowMapSize(2048);
    } else if (level === 'low') {
      this.renderer.setPixelRatio(1);
      this._setShadowMapSize(1024);
    } else if (level === 'medium') {
      this.renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
      this._setShadowMapSize(1536);
    }
    // 'auto' resolves to one of the above once fps has been sampled
    this._resize(); // pixel-ratio change needs a resize
  }

  _setShadowMapSize(px) {
    if (this.sun.shadow.mapSize.x === px) return;
    this.sun.shadow.mapSize.set(px, px);
    this._texel = null; // recompute texel snap for the new resolution
    if (this.sun.shadow.map) {
      this.sun.shadow.map.dispose();
      this.sun.shadow.map = null; // re-created on next shadow render
    }
  }

  /** Shadow master switch (menu setting). */
  setShadows(on) {
    this.renderer.shadowMap.enabled = on;
    this.sun.castShadow = on;
    // toggling shadowMap.enabled at runtime needs material recompiles
    this.scene.traverse((o) => {
      if (o.material) {
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for (const m of mats) m.needsUpdate = true;
      }
    });
  }

  /** Track measured fps for the AUTO quality mode; returns resolved level. */
  sampleFps(dt, accumulator) {
    accumulator.frames++;
    accumulator.t += dt;
    if (accumulator.t >= 3) {
      const fps = accumulator.frames / accumulator.t;
      accumulator.frames = 0;
      accumulator.t = 0;
      accumulator.done = true;
      accumulator.fps = fps;
      return fps < 40 ? 'low' : fps < 52 ? 'medium' : 'high';
    }
    return null;
  }

  start(onFrame) {
    let last = performance.now();
    const loop = (now) => {
      const dt = Math.min((now - last) / 1000, 0.05); // clamp after tab-switch stalls
      last = now;
      onFrame(dt, now / 1000);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }
}
