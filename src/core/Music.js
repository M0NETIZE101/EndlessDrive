/**
 * Music.js — the christmas track for the snow biome.
 *
 * The mp3 is decoded once and looped through a gain node that fades in
 * when the player enters the snow biome, plays while they stay, and
 * fades out on exit (setTargetAtTime with a ~1.6 s time constant — a
 * smooth enter/while/exit crossfade rather than a hard cut). The master
 * volume setting scales the target gain; the context is created lazily
 * on the first user gesture (the menu's DRIVE click) as browsers require.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';

const M = CONFIG.music;

export class Music {
  constructor() {
    this.volume = 0.7;      // 0..1, updated from settings
    this._ctx = null;
    this._gain = null;
    this._started = false;
    this._buffer = null;
    this._loading = false;
    this._playing = false;
  }

  /** Create the AudioContext + start the loop. Call from a user gesture. */
  start() {
    if (this._started) return;
    this._started = true;
    try {
      this._ctx = new (window.AudioContext || window.webkitAudioContext)();
      this._gain = this._ctx.createGain();
      this._gain.gain.value = 0;
      this._gain.connect(this._ctx.destination);
      if (this._ctx.state === 'suspended') this._ctx.resume();
      this._load();
    } catch (e) {
      console.warn('[music] audio unavailable:', e);
    }
  }

  _load() {
    this._loading = true;
    fetch(M.src)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.arrayBuffer();
      })
      .then((ab) => this._ctx.decodeAudioData(ab))
      .then((buf) => {
        this._buffer = buf;
        this._beginLoop();
        // WebAudio contexts can stay suspended under strict autoplay
        // policies — if resume hasn't taken hold shortly after the
        // user's click, fall back to a plain <audio> element.
        setTimeout(() => {
          if (!this._el && this._ctx.state === 'suspended') this._fallback();
        }, 2500);
      })
      .catch((e) => console.warn('[music] load failed:', e));
  }

  /** Fallback: loop an <audio> element and ramp el.volume manually. */
  _fallback() {
    this._fallbackArmed = false;
    try {
      this._el = new Audio(M.src);
      this._el.loop = true;
      this._el.volume = 0;
      this._el.play().catch(() => { /* still blocked — stay silent */ });
      this._playing = true;
    } catch (e) { /* no audio at all */ }
  }

  _beginLoop() {
    const src = this._ctx.createBufferSource();
    src.buffer = this._buffer;
    src.loop = true;
    src.connect(this._gain);
    src.start();
    this._playing = true;
  }

  /**
   * Per-frame: fade the gain toward the target for the snow weight.
   * @param {number} snowW  snow-biome weight at the player, 0..1
   * @param {boolean} active  false while the game is paused (fades out)
   */
  update(snowW, active = true) {
    if (!this._playing) return;
    const inSnow = active && snowW >= M.enterWeight;
    const target = inSnow ? this.volume * M.maxGain : 0;

    if (this._el) { // <audio> fallback path: ramp volume manually
      this._el.volume = Math.max(0, Math.min(1,
        this._el.volume + (target - this._el.volume) * 0.02));
      return;
    }
    if (!this._ctx) return;
    if (this._ctx.state === 'suspended') {
      this._ctx.resume().catch(() => {});
      return;
    }
    // setTargetAtTime gives an exponential approach — smooth enter/exit
    this._gain.gain.setTargetAtTime(target, this._ctx.currentTime, M.fadeTime);
  }

  /** Settings changed — apply immediately (no long fade when sliding). */
  setVolume(v01) {
    this.volume = v01;
  }
}
