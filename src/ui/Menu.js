/**
 * Menu.js — main menu + pause overlay, styled after the supplied
 * menudesign.webp reference: a dark charcoal panel on the left with a
 * stacked uppercase menu (magenta primary button, glyph flourishes, lime
 * pill footer) over the live game render.
 *
 * Views:
 *   main  — DRIVE (with biome picker), SETTINGS   (startup; demo drive runs
 *           behind as the "background art")
 *   pause — RESUME, SETTINGS                       (Esc during play)
 *
 * Settings (persisted to localStorage): graphics AUTO/HIGH/MEDIUM/LOW,
 * shadows ON/OFF, traffic ON/OFF, inverted steering ON/OFF, volume 0-100.
 * Volume is applied live on every input tick but only WRITTEN to
 * localStorage on release/change (debounced) — dragging the slider no
 * longer hammers storage. Changing the biome on the main view re-locks
 * the spawn area biome before the drive starts.
 */
import { CONFIG } from '../config.js';

const BIOMES = [
  { id: 'valley', label: 'PINE VALLEY' },
  { id: 'golden', label: 'GOLDEN HILLS' },
  { id: 'alpine', label: 'ALPINE PASS' },
  { id: 'meadow', label: 'GREEN MEADOW' },
  { id: 'snow',   label: '❄ WINTER ❄' },
  { id: 'city',   label: '🏙 CITY (DEMO)' }, // rare biome — forced at spawn
];

const VEHICLE_IDS = ['blue', 'green', 'orange', 'red', 'muscle-red', 'muscle-blue'];

// start location: the highway start line, or the destination city's exit
const START_ATS = [
  { id: 'highway', label: 'HIGHWAY' },
  { id: 'city',    label: '🏙 CITY ENTRANCE' },
];

const STORE_KEY = 'endless_drive_settings';

export function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY));
    if (s) return {
      graphics: ['auto', 'high', 'medium', 'low'].includes(s.graphics) ? s.graphics : 'auto',
      shadows: s.shadows !== false,
      traffic: s.traffic !== false,       // default ON (legacy saves predate it)
      invertSteer: s.invertSteer === true, // default OFF
      volume: typeof s.volume === 'number' ? s.volume : 70,
      biome: BIOMES.some((b) => b.id === s.biome) ? s.biome : CONFIG.snow.spawnBiome,
      vehicle: VEHICLE_IDS.includes(s.vehicle) ? s.vehicle : 'blue',
      density: ['low', 'medium', 'high'].includes(s.density) ? s.density : 'medium',
      radioStation: typeof s.radioStation === 'string' ? s.radioStation : 'off',
      startAt: START_ATS.some((x) => x.id === s.startAt) ? s.startAt : 'highway',
    };
  } catch (e) { /* fresh start */ }
  return {
    graphics: 'auto', shadows: true, traffic: true, invertSteer: false,
    volume: 70, biome: CONFIG.snow.spawnBiome, vehicle: 'blue',
    density: 'medium', radioStation: 'off', startAt: 'highway',
  };
}

function saveSettings(s) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(s)); } catch (e) { /* private mode */ }
}

export class Menu {
  constructor(callbacks) {
    this.cb = callbacks; // { onDrive(biome), onResume, onSettings(settings) }
    this.isOpen = false;
    this.view = 'main'; // 'main' | 'pause' | 'settings'
    this.settings = loadSettings();

    this.root = document.getElementById('menu');
    this.titleBox = document.getElementById('menu-title');
    this.stack = document.getElementById('menu-stack');
    this.footer = document.getElementById('menu-footer');

    // wire buttons (elements exist in index.html)
    document.getElementById('btn-drive').addEventListener('click', () => {
      saveSettings(this.settings);
      this.close();
      this.cb.onDrive(this.settings.biome);
    });
    document.getElementById('btn-resume').addEventListener('click', () => {
      this.close();
      this.cb.onResume();
    });
    document.getElementById('btn-settings').addEventListener('click', () => this._showSettings());
    document.getElementById('btn-back').addEventListener('click', () => this._showMain());
    document.getElementById('btn-garage').addEventListener('click', () => {
      saveSettings(this.settings);
      this.cb.onOpenGarage?.();
    });
    document.getElementById('biome-btn').addEventListener('click', () => {
      const i = BIOMES.findIndex((b) => b.id === this.settings.biome);
      this.settings.biome = BIOMES[(i + 1) % BIOMES.length].id;
      saveSettings(this.settings);
      this._refreshBiome();
      this.cb.onSettings(this.settings); // re-lock the spawn biome live (demo recolours)
    });
    document.getElementById('startat-btn').addEventListener('click', () => {
      const i = START_ATS.findIndex((x) => x.id === this.settings.startAt);
      this.settings.startAt = START_ATS[(i + 1) % START_ATS.length].id;
      saveSettings(this.settings);
      this._refreshStartAt();
      this.cb.onSettings(this.settings);
    });

    const bindSeg = (key, apply) => {
      document.querySelectorAll(`#menu-settings .seg[data-setting="${key}"] button`)
        .forEach((b) => b.addEventListener('click', () => {
          apply(b.dataset.value);
          this._syncSettings();
          this.cb.onSettings(this.settings);
        }));
    };
    bindSeg('graphics', (v) => { this.settings.graphics = v; });
    bindSeg('shadows', (v) => { this.settings.shadows = v === 'on'; });
    bindSeg('traffic', (v) => { this.settings.traffic = v === 'on'; });
    bindSeg('invert', (v) => { this.settings.invertSteer = v === 'on'; });
    bindSeg('density', (v) => { this.settings.density = v; });
    const vol = document.getElementById('volume');
    // volume: apply live on every tick, but persist only on release/blur
    // (a drag fires dozens of input events — no localStorage spam)
    vol.addEventListener('input', () => {
      this.settings.volume = Number(vol.value);
      document.getElementById('volume-value').textContent = `${this.settings.volume}%`;
      this.cb.onSettings(this.settings);
      this._persistVolumeSoon();
    });
    vol.addEventListener('change', () => this._persistVolumeNow());
    vol.addEventListener('blur', () => this._persistVolumeNow());

    this._refreshBiome();
    this._refreshStartAt();
    this._syncSettings(false); // L4: mount only syncs the DOM — no write

    const seedPill = document.getElementById('seed-pill');
    if (seedPill) seedPill.textContent = `seed ${CONFIG.seed}`;
  }

  open(view) {
    this.view = view;
    this.isOpen = true;
    this.root.classList.remove('closing');
    this.root.classList.remove('hidden');
    this._showMain();
  }

  close() {
    this.isOpen = false;
    this.root.classList.add('closing');
    setTimeout(() => {
      if (!this.isOpen) this.root.classList.add('hidden');
    }, 260);
  }

  _showMain() {
    if (this._viewBeforeSettings) this.view = this._viewBeforeSettings;
    this._viewBeforeSettings = null;
    const pause = this.view === 'pause';
    this.titleBox.classList.toggle('small', pause);
    document.getElementById('btn-drive').classList.toggle('hidden', pause);
    document.getElementById('btn-resume').classList.toggle('hidden', !pause);
    document.getElementById('biome-row').classList.toggle('hidden', pause);
    document.getElementById('startat-row').classList.toggle('hidden', pause);
    document.getElementById('menu-settings').classList.add('hidden');
    this.stack.classList.remove('hidden');
    this.footer.classList.remove('hidden');
  }

  _showSettings() {
    if (!this._viewBeforeSettings) this._viewBeforeSettings = this.view;
    this.view = 'settings';
    document.getElementById('menu-settings').classList.remove('hidden');
    this.stack.classList.add('hidden');
    this.footer.classList.add('hidden');
  }

  /** Garage selection — persist the vehicle. */
  setVehicle(id) {
    this.settings.vehicle = id;
    saveSettings(this.settings);
  }

  /** Radio wheel selection — persist the tuned station. */
  setRadioStation(id) {
    this.settings.radioStation = id;
    saveSettings(this.settings);
  }

  _refreshBiome() {
    const b = BIOMES.find((x) => x.id === this.settings.biome);
    const el = document.getElementById('biome-value');
    el.textContent = b.label;
    el.dataset.biome = b.id;
  }

  _refreshStartAt() {
    const x = START_ATS.find((y) => y.id === this.settings.startAt) ?? START_ATS[0];
    document.getElementById('startat-value').textContent = x.label;
  }

  /** Mirror settings onto the UI. `persist=false` skips the localStorage
   * write (used on mount — the initial sync must not re-save defaults). */
  _syncSettings(persist = true) {
    document.querySelectorAll('#menu-settings .seg').forEach((seg) => {
      const key = seg.dataset.setting;
      const val = {
        graphics: this.settings.graphics,
        shadows: this.settings.shadows ? 'on' : 'off',
        traffic: this.settings.traffic ? 'on' : 'off',
        invert: this.settings.invertSteer ? 'on' : 'off',
        density: this.settings.density,
      }[key];
      if (val === undefined) return;
      seg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.value === val));
    });
    const vol = document.getElementById('volume');
    vol.value = this.settings.volume;
    document.getElementById('volume-value').textContent = `${this.settings.volume}%`;
    if (persist) saveSettings(this.settings);
  }

  /** Debounced volume persistence — one write at most per 400 ms of dragging. */
  _persistVolumeSoon() {
    if (this._volTimer) return;
    this._volTimer = setTimeout(() => {
      this._volTimer = null;
      saveSettings(this.settings);
    }, 400);
  }

  _persistVolumeNow() {
    if (this._volTimer) { clearTimeout(this._volTimer); this._volTimer = null; }
    saveSettings(this.settings);
  }
}
