/**
 * DeliveryQuest.js — pizza delivery in the destination city.
 *
 * Three standing pedestrians on the pavements of the destination zone:
 * one in front of the pizza shop, two in front of other buildings. The
 * pizza NPC hands out a delivery to one of the other two; talking to the
 * target completes it ("Delivered") and it can be taken again.
 *
 * People are the SAME procedural low-poly pedestrians the endless city
 * biome uses (City._makeNPC) — but as three static meshes instead of the
 * instanced walking pool, because they never move. Placement reads the
 * destination's building footprints (DestinationCity.placed): an NPC
 * stands 2 m in front of a facade — always between the street edge and
 * the building, so never in a street or inside a building (a SAT test
 * against every other footprint backs that up).
 *
 * Interaction: van within 6 m of an NPC and slower than 5 km/h shows
 * "Press E to talk" (plus a touch button on phones). No timer, money,
 * saving or on-foot walking — the van is always the player.
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';

const D = CONFIG.destination;
const TALK_RANGE = 6;         // m, van centre → NPC
const TALK_MAX_KMH = 5;       // slower than this to talk
const PAVEMENT_GAP = 2;       // m in front of the facade
const DELIVERED_MS = 3000;    // "Delivered" toast time

// quest cast: characters from the NPC pack (indices 5-7; 0-1 are the
// roadside bystanders, 2-4 the city walkers, 10+ the traffic drivers).
// `shirt` is the procedural fallback when the pack asset didn't load.
const CAST = [
  { id: 'chef', npc: 5, shirt: '#c94f4f', label: 'the pizza chef' },
  { id: 'mia', npc: 6, shirt: '#4f7ec9', label: 'Mia' },
  { id: 'leo', npc: 7, shirt: '#d8a13c', label: 'Leo' },
];

export class DeliveryQuest {
  constructor(world) {
    this.world = world;
    this.enabled = false;      // false: no city assets / no pizza shop found
    this.npcs = [];            // [{ id, label, x, z, y, yaw, mesh }]
    this.state = 'idle';       // idle → active → delivered → idle …
    this.target = null;        // CAST id while active
    this._deliveredUntil = 0;

    // HUD elements (fail-soft: missing DOM only loses the text layer)
    this.el = {
      quest: document.getElementById('quest'),
      questText: document.getElementById('quest-text'),
      questDist: document.getElementById('quest-dist'),
      prompt: document.getElementById('talk-prompt'),
      toast: document.getElementById('delivered'),
      touchTalk: document.getElementById('t-talk'),
    };

    this._build();

    // marker: a floating yellow cone above the current target
    this.marker = new THREE.Mesh(
      new THREE.ConeGeometry(0.3, 0.55, 4),
      new THREE.MeshBasicMaterial({ color: 0xffd166 }),
    );
    this.marker.rotation.x = Math.PI; // point down at the person
    this.marker.visible = false;
    world.destination?.group.add(this.marker);

    this.el.touchTalk?.addEventListener('click', (e) => {
      e.preventDefault();
      this.tryTalk();
    });
  }

  // ------------------------------------------------------------ setup

  _build() {
    const city = this.world.city;
    const dest = this.world.destination;
    if (!city || !dest?.built || !dest.placed.length) {
      console.warn('[quest] destination city not ready — pizza delivery disabled');
      return;
    }

    // pick the pizza shop: first 'pizza' footprint, else any building
    const pizza = dest.placed.find((b) => b.name === 'pizza')
      ?? dest.placed.find((b) => b.name === 'restaurant')
      ?? dest.placed[0];
    const spots = [this._pavementSpot(pizza, dest)];
    if (!spots[0]) {
      console.warn('[quest] no safe pavement spot at the pizza shop — delivery disabled');
      return;
    }

    // two customers at OTHER buildings, nearest to the shop first
    const others = dest.placed
      .filter((b) => b !== pizza)
      .sort((a, b) =>
        (a.x - spots[0].x) ** 2 + (a.z - spots[0].z) ** 2
        - ((b.x - spots[0].x) ** 2 + (b.z - spots[0].z) ** 2));
    for (const b of others) {
      if (spots.length >= 3) break;
      const s = this._pavementSpot(b, dest);
      if (s) spots.push(s);
    }
    if (spots.length < 3) {
      console.warn('[quest] fewer than 3 pavement spots — delivery disabled');
      return;
    }

    // build the three people (NPC pack characters via City's shared cache)
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 });
    CAST.forEach((c, i) => {
      const s = spots[i];
      const mesh = new THREE.Mesh(city.npcGeometry(5 + i, c.shirt), mat);
      mesh.position.set(s.x, s.y, s.z);
      mesh.rotation.y = s.yaw; // face the street
      mesh.castShadow = true;
      dest.group.add(mesh);
      this.npcs.push({ ...c, ...s, mesh });
    });

    this.enabled = true;
    console.log('[quest] pizza delivery ready — chef + 2 customers on the pavements');
  }

  /**
   * Standing spot in front of a building footprint: PAVEMENT_GAP metres
   * off the facade, on the street side. The setback (5.5 m) keeps this
   * strictly between facade and street edge — never in the street, never
   * inside a building. A SAT test against every OTHER footprint rejects
   * plots whose pavement is shared with a neighbouring wall.
   */
  _pavementSpot(b, dest) {
    const proto = this.world.city.extractProto(b.name);
    if (!proto) return null;
    // facade direction + centre→face distance straight off the footprint
    // axes: tryPlace stores the toward-street facade axis as a1 (frontAxis
    // 'X', half-extent e1) or a2 (frontAxis 'Z', half-extent e2)
    const frontX = proto.frontAxis === 'X';
    const fx = frontX ? b.a1x : b.a2x;
    const fz = frontX ? b.a1z : b.a2z;
    const face = frontX ? b.e1 : b.e2;
    const t = face + PAVEMENT_GAP;
    const x = b.x + fx * t, z = b.z + fz * t;
    // reject if the spot (with a 0.6 m body radius) touches another building
    const body = {
      x, z,
      a1x: fx, a1z: fz, e1: 0.6,
      a2x: -fz, a2z: fx, e2: 0.6,
    };
    for (const o of dest.placed) {
      if (o === b) continue;
      if (dest._boxesOverlap(o, body)) return null;
    }
    return { x, z, y: dest.cityY, yaw: Math.atan2(fx, fz) };
  }

  // ------------------------------------------------------------ interaction

  /** Nearest NPC the player can currently talk to, or null. */
  _nearest(van) {
    if (!this.enabled) return null;
    const kmh = Math.abs(van.speed) * 3.6;
    if (kmh >= TALK_MAX_KMH) return null;
    let best = null, bestD = TALK_RANGE;
    for (const n of this.npcs) {
      const d = Math.hypot(van.position.x - n.x, van.position.z - n.z);
      if (d < bestD) { best = n; bestD = d; }
    }
    return best;
  }

  /**
   * E key / touch button: talk to whoever is in range. Idle + chef → a
   * delivery to a random customer. Active + target → delivered. Talking
   * to the wrong person does nothing.
   */
  tryTalk() {
    const van = this.world.van;
    if (!van) return;
    const n = this._nearest(van);
    if (!n) return;
    if (this.state === 'idle' && n.id === 'chef') {
      const customers = this.npcs.filter((c) => c.id !== 'chef');
      this.target = customers[Math.floor(Math.random() * customers.length)];
      this.state = 'active';
      this.el.questText.textContent = `Deliver the pizza to ${this.target.label}`;
      this.el.quest?.classList.remove('hidden');
      this.marker.visible = true;
      console.log(`[quest] delivery accepted → ${this.target.label}`);
    } else if (this.state === 'active' && n.id === this.target?.id) {
      this.state = 'delivered';
      this._deliveredUntil = performance.now() + DELIVERED_MS;
      this.el.toast?.classList.remove('hidden');
      this.el.quest?.classList.add('hidden');
      this.marker.visible = false;
      console.log('[quest] delivered — talk to the chef to take another');
    }
  }

  // ------------------------------------------------------------ per-frame

  /** HUD prompt + distance, marker bob. Called once per frame in play. */
  update(van, input) {
    if (!this.enabled) return;

    // delivered → back to idle after the toast (can be taken again)
    if (this.state === 'delivered' && performance.now() >= this._deliveredUntil) {
      this.state = 'idle';
      this.target = null;
      this.el.toast?.classList.add('hidden');
    }

    // "Press E to talk" while stopped next to someone
    const near = this.state !== 'delivered' ? this._nearest(van) : null;
    this.el.prompt?.classList.toggle('hidden', !near);
    this.el.touchTalk?.classList.toggle('hidden', !near);
    if (near && input?.pressed('KeyE')) this.tryTalk();

    // objective distance readout
    if (this.state === 'active' && this.target) {
      const d = Math.hypot(van.position.x - this.target.x, van.position.z - this.target.z);
      const text = `${Math.round(d)} m`;
      if (this.el.questDist && this.el.questDist.textContent !== text) {
        this.el.questDist.textContent = text;
      }
      // marker above the target's head, gentle bob
      const bob = Math.sin(performance.now() * 0.003) * 0.08;
      this.marker.position.set(this.target.x, this.target.y + 2.35 + bob, this.target.z);
    }
  }

  /** Release meshes (teardown/tests). */
  dispose() {
    for (const n of this.npcs) {
      n.mesh.parent?.remove(n.mesh);
      // NOT disposing n.mesh.geometry: City.npcGeometry caches and shares
      // it with the city pools — releasing it would corrupt their meshes
    }
    this.npcs = [];
    this.marker?.parent?.remove(this.marker);
    this.marker?.geometry.dispose();
    this.enabled = false;
  }
}
