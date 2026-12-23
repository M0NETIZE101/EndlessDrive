/**
 * HUD.js — loading screen, speedometer, autopilot badge, help panel.
 */

export class HUD {
  constructor() {
    this.loader = document.getElementById('loader');
    this.loaderBar = document.getElementById('loader-bar');
    this.loaderStatus = document.getElementById('loader-status');
    this.hud = document.getElementById('hud');
    this.speedEl = document.getElementById('speed');
    this.odoEl = document.getElementById('odometer');
    this.autoBadge = document.getElementById('autopilot-badge');
    this.snowBadge = document.getElementById('snow-badge');
    this.help = document.getElementById('help');

    this._helpHidden = false;
    setTimeout(() => this._fadeHelp(), 12000);
  }

  setLoadProgress(frac, label) {
    this.loaderBar.style.width = `${Math.round(frac * 100)}%`;
    if (label) this.loaderStatus.textContent = label;
  }

  /** Everything is loaded — swap loader for the HUD. */
  start() {
    this.loader.classList.add('done');
    setTimeout(() => this.loader.remove(), 700);
    this.hud.classList.remove('hidden');
  }

  toggleHelp(force) {
    this._helpHidden = force ?? !this._helpHidden;
    this.help.classList.toggle('hidden', this._helpHidden);
  }

  update(van, autopilot) {
    const kmh = Math.round(Math.abs(van.speed) * 3.6);
    if (kmh !== this._lastKmh) {
      this.speedEl.textContent = kmh;
      this._lastKmh = kmh;
    }
    const km = (van.distance / 1000).toFixed(1);
    if (km !== this._lastKm) {
      this.odoEl.textContent = `${km} km driven`;
      this._lastKm = km;
    }
    this.autoBadge.classList.toggle('hidden', !autopilot);
  }

  /** Snow-biome indicator (fades in above 50% snow weight). */
  setSnow(snowW) {
    this.snowBadge.classList.toggle('hidden', snowW < 0.5);
  }

  _fadeHelp() {
    if (!this._helpHidden) this.help.classList.add('dim');
  }
}
