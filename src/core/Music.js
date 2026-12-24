/**
 * Music.js — the radio audio system behind the GTA-style Radio Wheel.
 *
 * IMPORTANT audio rule: NO track auto-plays from the biome any more. The
 * christmas / winter audio plays strictly when the player selects WINTER FM
 * on the Radio Wheel (R); RADIO OFF silences it. (The old snow-biome
 * auto-play is retired — main.js drives us purely through setStation.)
 *
 * One track is decoded/looped at a time through a gain node with a smooth
 * setTargetAtTime fade; placeholders (stations without `src`) are clearly
 * labelled in the wheel and stay silent. The context is created lazily on
 * the first user gesture, and stop() keeps the context alive so playback
 * can be restarted later (station re-selection) without a new gesture
 * unlock — only dispose() tears everything down.
 */
import { CONFIG } from '../config.js';

const RADIO = CONFIG.radio;
const M = CONFIG.music;

export class Music {
  constructor() {
    this.volume = 0.7;      // 0..1, updated from settings
    this.current = 'off';   // station id (CONFIG.radio.stations[].id)
    this._ctx = null;
    this._gain = null;
    this._started = false;
    this._buffer = null;    // decoded audio for the CURRENT station src
    this._bufferSrc = '';   // which src the decoded buffer belongs to
    this._loading = false;
    this._playing = false;
    this._src = null;        // WebAudio buffer source (null until playing)
    this._el = null;         // <audio> fallback element
    this._fallbackTimer = null;
  }

  stationById(id) {
    return RADIO.stations.find((s) => s.id === id) || RADIO.stations[0];
  }

  /** Create the AudioContext + (re)start the current station's loop. */
  start() {
    if (this._started) {
      // ctx already alive (earlier start/stop cycle) — just resume playback
      if (this.current !== 'off') this._ensureSource();
      return;
    }
    this._started = true;
    try {
      this._ctx = new (window.AudioContext || window.webkitAudioContext)();
      this._gain = this._ctx.createGain();
      this._gain.gain.value = 0;
      this._gain.connect(this._ctx.destination);
      if (this._ctx.state === 'suspended') this._ctx.resume();
      if (this.current !== 'off') this._ensureSource();
    } catch (e) {
      console.warn('[music] audio unavailable:', e);
    }
  }

  /**
   * Select a station. 'off' (or a placeholder without src) stops playback;
   * a real station swaps the loop cleanly. Call start() first from a user
   * gesture — the wheel interaction IS a gesture, so selecting here is safe.
   */
  setStation(id) {
    const st = this.stationById(id);
    this.current = st.id;
    if (st.id === 'off' || !st.src) {
      this.stop(); // keeps the ctx — playback restarts on the next station
      return;
    }
    this.start();
    this._ensureSource(st.src);
  }

  /** Load/swap the loop source for the current station (dedup + no gap). */
  _ensureSource(src) {
    const st = this.stationById(this.current);
    const wanted = src || st.src;
    if (!wanted) return;
    if (this._src && this._bufferSrc === wanted && this._playing) return;
    if (this._bufferSrc === wanted && this._buffer) {
      this._beginLoop();
      return;
    }
    if (this._loading && this._bufferSrc === wanted) return;
    this._load(wanted);
  }

  _load(src) {
    this._loading = true;
    this._bufferSrc = src;
    fetch(src)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.arrayBuffer();
      })
      .then((ab) => this._ctx.decodeAudioData(ab))
      .then((buf) => {
        this._buffer = buf;
        this._beginLoop();
        // WebAudio contexts can stay suspended under strict autoplay
        // policies — if resume hasn't taken hold shortly after the user's
        // click, fall back to a plain <audio> element. The timer is CLEARED
        // as soon as WebAudio is actually running (update() checks every
        // frame), so a late resume can no longer stack a second audio path
        // on top of the first.
        this._clearFallbackTimer();
        this._fallbackTimer = setTimeout(() => {
          this._fallbackTimer = null;
          if (!this._el && this._ctx.state !== 'running') this._fallback();
        }, 2500);
      })
      .catch((e) => console.warn('[radio] load failed:', src, e))
      .finally(() => { this._loading = false; }); // never stays stale
  }

  _clearFallbackTimer() {
    if (this._fallbackTimer) {
      clearTimeout(this._fallbackTimer);
      this._fallbackTimer = null;
    }
  }

  /** Fallback: loop an <audio> element and ramp el.volume manually. */
  _fallback() {
    // guard: never start the fallback if WebAudio is already active —
    // that was the dual-audio overlap bug (buffer source + <audio> both
    // playing the track at once)
    if (this._el) return;
    if (this._ctx && this._ctx.state === 'running' && this._src) return;
    try {
      const st = this.stationById(this.current);
      if (!st.src) return;
      this._el = new Audio(st.src);
      this._el.loop = true;
      // volume sync: start at the CURRENT fade target, not 0
      this._el.volume = this.current !== 'off' ? this.volume * RADIO.maxGain : 0;
      this._el.play().catch(() => { /* still blocked — stay silent */ });
      this._playing = true;
    } catch (e) { /* no audio at all */ }
  }

  _beginLoop() {
    // swap sources without killing the gain fade
    if (this._src) {
      try { this._src.stop(); } catch (e) { /* already stopped */ }
      try { this._src.disconnect(); } catch (e) { /* noop */ }
      this._src = null;
    }
    const src = this._ctx.createBufferSource();
    src.buffer = this._buffer;
    src.loop = true;
    src.connect(this._gain);
    src.start();
    this._src = src;
    this._playing = true;
  }

  /**
   * Per-frame fade toward the current station's target.
   * @param {number} dt      real frame dt (s) — drives the fallback ramp
   * @param {boolean} active false while paused/menus mute playback
   */
  update(dt, active = true) {
    if (!this._playing) return;
    // WebAudio finally resumed → the fallback is no longer needed
    if (this._ctx && this._ctx.state === 'running') this._clearFallbackTimer();
    const on = active && this.current !== 'off' && !!this.stationById(this.current).src;
    const target = on ? this.volume * RADIO.maxGain : 0;

    if (this._el) { // <audio> fallback path: dt-based exponential ramp
      // (was a hardcoded 0.02/frame — rate depended on the fps)
      const k = 1 - Math.exp(-2 * Math.max(dt, 0.001));
      this._el.volume = Math.max(0, Math.min(1, this._el.volume + (target - this._el.volume) * k));
      return;
    }
    if (!this._ctx) return;
    if (this._ctx.state === 'suspended') {
      this._ctx.resume().catch(() => {});
      return;
    }
    // setTargetAtTime gives an exponential approach — smooth enter/exit
    this._gain.gain.setTargetAtTime(target, this._ctx.currentTime, RADIO.fadeTime);
  }

  /** Settings changed — apply immediately (no long fade when sliding). */
  setVolume(v01) {
    this.volume = v01;
    // keep the fallback element in sync too (it ramps toward this target)
    if (this._el) {
      const on = this.current !== 'off' && !!this.stationById(this.current).src;
      this._el.volume = on ? v01 * RADIO.maxGain : 0;
    }
  }

  /**
   * Stop playback but keep the AudioContext + buffer: selecting another
   * station later resumes instantly without a fresh gesture unlock.
   */
  stop() {
    this._clearFallbackTimer();
    this._playing = false;
    if (this._src) {
      try { this._src.stop(); } catch (e) { /* already stopped */ }
      try { this._src.disconnect(); } catch (e) { /* noop */ }
      this._src = null;
    }
    if (this._el) {
      try { this._el.pause(); } catch (e) { /* noop */ }
      this._el.src = '';
      this._el = null;
    }
  }

  /**
   * Full teardown: stop() + close the AudioContext and drop the gain node.
   * The Music object cannot play again after this without a new start().
   */
  dispose() {
    this.stop();
    if (this._ctx) {
      try { this._ctx.close(); } catch (e) { /* noop */ }
      this._ctx = null;
    }
    if (this._gain) {
      try { this._gain.disconnect(); } catch (e) { /* noop */ }
      this._gain = null;
    }
    this._started = false;
    this._buffer = null;
    this._bufferSrc = '';
    this._loading = false;
    void M; // legacy config retained for reference (snow auto-play retired)
  }
}
