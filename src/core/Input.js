/**
 * Input.js — keyboard + touch, exposed as per-frame axes.
 * Touch buttons appear only on touch devices (see index.html).
 */
import { clamp } from '../utils/math.js';

export class Input {
  constructor() {
    this.keys = new Set();
    this.touch = { left: false, right: false, gas: false, brake: false };

    addEventListener('keydown', (e) => {
      this.keys.add(e.code);
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) e.preventDefault();
    });
    addEventListener('keyup', (e) => this.keys.delete(e.code));
    addEventListener('blur', () => this.keys.clear());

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
    if (isTouch) document.getElementById('touch')?.classList.add('touch-enabled');
  }

  /** true only on the frame the key goes down (edge trigger) */
  pressed(code) {
    const down = this.keys.has(code);
    const was = this._was?.has(code) ?? false;
    if (!this._was) this._was = new Set();
    if (down) this._was.add(code); else this._was.delete(code);
    return down && !was;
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
