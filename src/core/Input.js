/**
 * Input.js — keyboard + touch + mouse-look, exposed as per-frame axes.
 * Touch buttons appear only on touch devices (see index.html).
 *
 * Mouse orbit (GTA-style): canvas click locks the pointer (mousemove
 * deltas then rotate the camera); click-and-drag works as a fallback
 * without pointer lock. Wheel steps zoom the orbit camera. Touch devices
 * get a one-finger drag on the canvas to look and two-finger pinch to
 * zoom. All accumulators are consumed per frame by CameraRig.
 */
import { clamp } from '../utils/math.js';

export class Input {
  constructor() {
    this.keys = new Set();
    this.touch = { left: false, right: false, gas: false, brake: false };

    // ---- mouse-look / orbit accumulators (consumed by CameraRig) ----
    this.look = { dx: 0, dy: 0, wheel: 0 }; // accumulated since last frame
    this.uiOpen = false;       // menu/garage/radio open → ignore look input
    this.pointerLocked = false;
    this._dragging = false;
    this._pinchDist = 0;

    addEventListener('keydown', (e) => {
      this.keys.add(e.code);
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) e.preventDefault();
    });
    addEventListener('keyup', (e) => this.keys.delete(e.code));
    addEventListener('blur', () => this.keys.clear());

    // ---- pointer lock + drag fallback (mouse orbit) ----
    const canvas = document.getElementById('scene');
    canvas?.addEventListener('click', () => {
      if (this.uiOpen || this.pointerLocked) return;
      canvas.requestPointerLock?.();
    });
    document.addEventListener('pointerlockchange', () => {
      this.pointerLocked = document.pointerLockElement === canvas;
    });
    addEventListener('mousemove', (e) => {
      if (this.uiOpen) return;
      if (this.pointerLocked) {
        this.look.dx += e.movementX;
        this.look.dy += e.movementY;
      } else if (this._dragging) {
        this.look.dx += e.movementX ?? 0;
        this.look.dy += e.movementY ?? 0;
      }
    });
    canvas?.addEventListener('mousedown', (e) => {
      if (e.button === 0 && !this.uiOpen) this._dragging = true;
    });
    addEventListener('mouseup', () => { this._dragging = false; });

    // ---- wheel zoom ----
    addEventListener('wheel', (e) => {
      if (this.uiOpen) return;
      this.look.wheel += Math.sign(e.deltaY);
    }, { passive: true });

    // ---- touch camera look (one finger = orbit, two fingers = pinch zoom) ----
    // e.targetTouches: only touches that STARTED on the canvas. e.touches
    // counts every finger on the screen, so resting a finger on a UI
    // button made the camera handler see "2 touches" and pinch-zoom.
    canvas?.addEventListener('touchstart', (e) => {
      if (this.uiOpen) return;
      const t = e.targetTouches;
      if (t.length === 2) {
        this._pinchDist = Math.hypot(
          t[0].clientX - t[1].clientX,
          t[0].clientY - t[1].clientY,
        );
      }
    }, { passive: true });
    canvas?.addEventListener('touchmove', (e) => {
      if (this.uiOpen) return;
      const t = e.targetTouches;
      if (t.length === 1) {
        this.look.dx += (t[0].clientX - (this._lastTX ?? t[0].clientX));
        this.look.dy += (t[0].clientY - (this._lastTY ?? t[0].clientY));
        this._lastTX = t[0].clientX;
        this._lastTY = t[0].clientY;
      } else if (t.length === 2) {
        const d = Math.hypot(
          t[0].clientX - t[1].clientX,
          t[0].clientY - t[1].clientY,
        );
        if (this._pinchDist > 0) this.look.wheel += (this._pinchDist - d) * 0.05;
        this._pinchDist = d;
      }
    }, { passive: true });
    canvas?.addEventListener('touchend', () => { this._lastTX = this._lastTY = undefined; this._pinchDist = 0; }, { passive: true });

    // ---- touch buttons ----
    const bind = (id, prop) => {
      const el = document.getElementById(id);
      if (!el) return;
      const set = (v) => (e) => { e.preventDefault(); this.touch[prop] = v; };
      el.addEventListener('touchstart', set(true), { passive: false });
      el.addEventListener('touchend', set(false));
      el.addEventListener('touchcancel', set(false));
    };
    bind('t-left', 'left');
    bind('t-right', 'right');
    bind('t-gas', 'gas');
    bind('t-brake', 'brake');

    // touch-capable runtime detection: coarse pointer OR real touch events
    // (some desktops report 'ontouchstart' — require both signals, or a
    // coarse primary pointer, before showing the on-screen buttons)
    const isTouch = (navigator.maxTouchPoints > 0 && matchMedia('(pointer: coarse)').matches)
      || (navigator.maxTouchPoints > 0 && 'ontouchstart' in window && !matchMedia('(hover: hover)').matches);
    this.isTouch = isTouch;
    if (isTouch) document.getElementById('touch')?.classList.add('touch-enabled');
  }

  /** Release pointer lock when an overlay (menu/garage/radio) opens. */
  releasePointer() {
    if (this.pointerLocked) document.exitPointerLock?.();
    this._dragging = false;
  }

  /** true only on the frame the key goes down (edge trigger) */
  pressed(code) {
    const down = this.keys.has(code);
    const was = this._was?.has(code) ?? false;
    if (!this._was) this._was = new Set();
    if (down) this._was.add(code); else this._was.delete(code);
    return down && !was;
  }

  /** Consume the accumulated look deltas (CameraRig calls this once/frame). */
  consumeLook() {
    const out = { dx: this.look.dx, dy: this.look.dy, wheel: this.look.wheel };
    this.look.dx = 0; this.look.dy = 0; this.look.wheel = 0;
    return out;
  }

  /** −1..1 steering, +1 = right. */
  get steer() {
    let s = 0;
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) s -= 1;
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) s += 1;
    if (this.touch.left) s -= 1;
    if (this.touch.right) s += 1;
    return clamp(s, -1, 1);
  }

  /** 0..1 throttle. */
  get throttle() {
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp') || this.touch.gas) return 1;
    return 0;
  }

  /** 0..1 brake. */
  get brake() {
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown') || this.keys.has('Space') || this.touch.brake) return 1;
    return 0;
  }
}
