/**
 * Garage.js — vehicle selector overlay.
 *
 * Lists the campervan paint variants (Blue / Geen→Green / Orange / Red)
 * and the muscle car paints (Red / Blue) extracted through carGeometry.js
 * from muscle_car_low_poly.glb (the old Car1/Car2 cartoon cars are
 * retired). Preview = the LIVE vehicle: opening the garage seeds the orbit
 * camera on the player van, and hovering/selecting a card swaps the van's
 * body immediately (onPreview), so you see exactly what you'll drive — a
 * live turntable rather than a static render. "Drive" confirms + persists.
 */
export const VEHICLES = [
  { id: 'blue',   name: 'Campervan',  paint: 'Blue',   kind: 'van' },
  { id: 'green',  name: 'Campervan',  paint: 'Green',  kind: 'van' },  // GLB node: "Geen"
  { id: 'orange', name: 'Campervan',  paint: 'Orange', kind: 'van' },
  { id: 'red',    name: 'Campervan',  paint: 'Red',    kind: 'van' },
  { id: 'muscle-red',  name: 'Muscle Car', paint: 'Red',  kind: 'car' },
  { id: 'muscle-blue', name: 'Muscle Car', paint: 'Blue', kind: 'car' },
];

export class Garage {
  constructor(callbacks) {
    this.cb = callbacks; // { onPreview(vehicleId), onSelect(vehicleId), onOpenChange(open) }
    this.isOpen = false;
    this.selected = 'blue';
    this.grid = document.getElementById('garage-grid');
    this.root = document.getElementById('garage');
    this._buildCards();

    document.getElementById('garage-close').addEventListener('click', () => {
      // cancel: restore whatever was selected before previewing
      this.cb.onSelect?.(this.selected, { previewRestore: true });
      this.close();
    });
  }

  _buildCards() {
    this.grid.innerHTML = '';
    this.cards = VEHICLES.map((v) => {
      const el = document.createElement('button');
      el.className = 'garage-card';
      el.type = 'button';
      el.innerHTML = `
        <span class="g-swatch ${v.kind === 'van' ? `van-${v.id}` : v.id}"></span>
        <span class="g-name">${v.name}</span>
        <span class="g-kind">${v.paint ? `paint · ${v.paint}` : 'traffic GLB'}</span>
        <span class="g-drive">Drive ▸</span>`;
      // hover previews live; click drives
      el.addEventListener('mouseenter', () => this._preview(v.id));
      el.addEventListener('focus', () => this._preview(v.id));
      el.addEventListener('click', () => this.select(v.id));
      this.grid.appendChild(el);
      return el;
    });
    this._paint();
  }

  _preview(id) {
    if (!this.isOpen || id === this._previewed) return;
    this._previewed = id;
    this._paint();
    this.cb.onPreview?.(id);
  }

  select(id) {
    this.selected = id;
    this._previewed = id;
    this._paint();
    this.cb.onSelect?.(id);
    this.close();
  }

  _paint() {
    this.cards.forEach((el, i) => el.classList.toggle('active', VEHICLES[i].id === this._previewed));
  }

  open(currentId) {
    if (this.isOpen) return;
    this.isOpen = true;
    this.selected = currentId || this.selected;
    this._previewed = this.selected;
    this._paint();
    this.root.classList.remove('hidden');
    this.cb.onOpenChange?.(true);
  }

  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.root.classList.add('hidden');
    this._previewed = undefined;
    this.cb.onOpenChange?.(false);
  }
}
