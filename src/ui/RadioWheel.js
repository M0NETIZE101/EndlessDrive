/**
 * RadioWheel.js — GTA-style radial radio station wheel (R key).
 *
 * Opens over the live drive (no pause — main.js applies a gentle slow-mo
 * and mutes mouse-look while the wheel is up). Select a station by:
 *   - moving the mouse toward a slice + click, or
 *   - ArrowLeft / ArrowRight (or Up/Down) to step, then Enter — or simply
 *     releasing R.
 * Stations come from CONFIG.radio.stations; entries without `src` are
 * clearly-labelled placeholders ready for real audio files.
 */
import { CONFIG } from '../config.js';

const RADIO = CONFIG.radio;

export class RadioWheel {
  constructor(callbacks) {
    this.cb = callbacks; // { onSelect(stationId), onOpenChange(open) }
    this.isOpen = false;
    this.selectedIndex = 1; // WINTER FM by default

    this.root = document.getElementById('radio');
    this.ring = document.getElementById('radio-ring');
    this.label = document.getElementById('radio-label');
    this._buildSlices();

    // mouse-move aiming: pick the slice under the pointer angle
    this.root.addEventListener('mousemove', (e) => {
      if (!this.isOpen) return;
      const r = this.root.getBoundingClientRect();
      const dx = e.clientX - (r.left + r.width / 2);
      const dy = e.clientY - (r.top + r.height / 2);
      if (Math.hypot(dx, dy) < 28) return; // dead zone in the hub
      // screen angle → slice index (slice 0 centered at top, clockwise)
      const angle = Math.atan2(dx, -dy); // -π..π, 0 = up
      const n = RADIO.stations.length;
      const idx = Math.round((angle / (2 * Math.PI)) * n + n) % n;
      this._select(idx);
    });
    this.root.addEventListener('click', () => {
      if (this.isOpen) this.confirm();
    });

    // arrow keys step the selection (bound while open; main.js remaps R)
    addEventListener('keydown', (e) => {
      if (!this.isOpen) return;
      const n = RADIO.stations.length;
      if (e.code === 'ArrowLeft' || e.code === 'ArrowUp') {
        this._select((this.selectedIndex - 1 + n) % n);
        e.preventDefault();
      } else if (e.code === 'ArrowRight' || e.code === 'ArrowDown') {
        this._select((this.selectedIndex + 1) % n);
        e.preventDefault();
      } else if (e.code === 'Enter') {
        this.confirm();
        e.preventDefault();
      } else if (e.code === 'Escape') {
        this.close(false); // cancel — no station change
        e.preventDefault();
        // main.js's Escape handler opens PAUSE — stop it cold, both so this
        // same keypress can't do both jobs and so later listeners on window
        // (added after this one) never see the event
        e.stopImmediatePropagation();
      }
    });
  }

  _buildSlices() {
    this.ring.innerHTML = '';
    const n = RADIO.stations.length;
    this.slices = RADIO.stations.map((st, i) => {
      const el = document.createElement('button');
      el.className = 'radio-slice';
      el.type = 'button';
      // spread slices around the ring; keep labels upright
      const a = (i / n) * 360;
      el.style.transform = `rotate(${a}deg) translateY(-96px) rotate(${-a}deg)`;
      el.innerHTML = `<span>${st.label}</span>${st.src ? '' : '<em>no signal</em>'}`;
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        this._select(i);
        this.confirm();
      });
      this.ring.appendChild(el);
      return el;
    });
    this._paint();
  }

  _select(idx) {
    this.selectedIndex = idx;
    this._paint();
  }

  _paint() {
    this.slices.forEach((el, i) => el.classList.toggle('active', i === this.selectedIndex));
    const st = RADIO.stations[this.selectedIndex];
    this.label.textContent = st.label;
  }

  open() {
    if (this.isOpen) return;
    this.isOpen = true;
    // preselect the currently tuned station (index 0 = RADIO OFF when
    // nothing tuned / the saved id is unknown)
    const idx = RADIO.stations.findIndex((s) => s.id === this._current);
    this.selectedIndex = idx >= 0 ? idx : 0;
    this._paint();
    this.root.classList.remove('hidden');
    this.cb.onOpenChange?.(true);
  }

  close(apply = true) {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.root.classList.add('hidden');
    if (apply) this.confirm();
    else this.cb.onOpenChange?.(false);
  }

  confirm() {
    if (!this.isOpen) return;
    const st = RADIO.stations[this.selectedIndex];
    this.isOpen = false;
    this.root.classList.add('hidden');
    this._current = st.id;
    this.cb.onSelect?.(st.id);
    this.cb.onOpenChange?.(false);
  }
}
