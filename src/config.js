/**
 * config.js — every gameplay / world tunable in one place.
 * World seed and paint colour can be overridden with URL params:
 *   index.html?seed=42&paint=red
 */

const params = new URLSearchParams(location.search);

export const CONFIG = {
  // ---- session ----
  seed: params.has('seed') ? (parseInt(params.get('seed'), 10) || 1) : (Math.random() * 1e9) | 0,
  paint: (params.get('paint') || 'blue').toLowerCase(), // blue | green | orange | red

  // ---- vehicle (arcade physics, metres & seconds) ----
  van: {
    length: 4.7,          // normalised model length (m)
    wheelbase: 3.0,       // used for the steering model
    maxSpeedRoad: 33,     // ~120 km/h
    maxSpeedOffroad: 12,  // grass slows you down (~43 km/h)
    accel: 5.5,
    brake: 10,
    reverseSpeed: 7.0,
    drag: 0.05,           // linear rolling resistance (1/s)
    dragQuadratic: 0.0035,
    maxSteer: 0.58,       // rad at standstill
    steerFade: 0.055,     // steering authority fades with speed
    steerRate: 3.5,       // how fast the wheel turns (1/s)
    steerProgressive: 0.45, // steering curve: gentle near centre, full
                          //   authority at lock — small corrections stay
                          //   smooth (slowroads-style progressive feel)
    steerCenter: 6.5,     // 1/s: self-centering boost when the wheel is
                          //   released (damps the wheel back to straight)
    yawRateBoost: 0.4,    // low-speed manoeuvrability boost
    turnInSpeed: 3.0,     // crawl speed (m/s): steering authority ramps up to
                          //   it from zero — the van never spins in place
    yawResponse: 4.5,     // yaw rate chases the steering target at this rate
                          //   (1/s) — angular inertia, the four-wheeler feel
    yawResponseOffroad: 4.0, // sluggish, wandering yaw on grass
    grip: 9.0,            // lateral tire grip on tarmac (1/s): how fast
                          //   sideways velocity decays — corners carve
    offroadGrip: 3.2,     // lateral grip on grass (1/s): slides linger
    offroadDrag: 1.6,     // longitudinal grass drag (m/s²) — soft recovery,
                          //   the van never gets stuck off the tarmac
    bodyRoll: 0.01,       // visual lean per m/s² of lateral force (clamped)
    squat: 0.008,         // visual pitch under accel/brake (rad per m/s²)
    bumpOffroad: 0.05,    // chassis noise off the tarmac
    gravity: 9.81,        // m/s² — the slope term accelerates you downhill
                          //   and makes climbs cost speed (road awareness)
    maxDt: 0.05,          // physics dt clamp (s) — spikes after stalls

    // axle tire model (the "heavy van, not a bicycle" upgrade):
    // lateral tire forces saturate with slip instead of decaying forever
    tireStiffness: 14,    // 1/s: lateral force builds at this rate per slip
    tireSaturation: 7,    // m/s²: max lateral acceleration per axle (μ·g)
    understeerBias: 0.82, // rear/front axle grip ratio — front saturates
                          //   first at speed → gentle, safe understeer
    turnInLag: 3.2,       // 1/s: front-axle response delay at speed (the
                          //   wheel loads up before the van commits)
    brakeFrontBoost: 0.5, // braking transfers load to the front axle → more
                          //   front grip (0.5 = +50 % at full brake)
    accelFrontDrop: 0.35, // acceleration unloads the front axle → less grip
    rollSpring: 34,       // chassis roll spring (1/s²) — weighty lean
    rollDamp: 6.4,        // chassis roll damping (1/s)
    pitchSpring: 38,      // chassis pitch spring (1/s²)
    pitchDamp: 6.8,       // chassis pitch damping (1/s)
  },

  // ---- road ----
  road: {
    step: 4,              // metres between centreline samples
    halfWidth: 4.6,       // paved half width (~9 m two lanes)
    blendWidth: 18,       // metres over which terrain merges into the road bed
    curvature: 0.013,     // base heading change per metre (1/≈77 m radius)
    elevationAmp: 13,     // vertical undulation (m)
    maxSlope: 0.085,      // max road gradient
    segPoints: 24,        // road ribbon segments (×step metres long)
    segAhead: 480,        // keep this much road built ahead (m)
    segBehind: 200,       // drop road ribbon this far behind (m)
    textureVariation: true, // tar patches / faded paint / shoulder wear
  },

  // ---- road regimes ("chapters") ----
  // The road crossfades between regimes keyed to arc length: each regime
  // controls curvature character, elevation bias and terrain openness.
  regimes: {
    length: [320, 700],   // chapter length range (m, seed-varied)
    crossfade: 120,       // metres of smooth blend between chapters
    climbBias: 9,         // sustained grade in climb chapters (m per 100 m)
    overlookOpenness: 0.75, // how much the terrain drops away in passes
  },

  // ---- biomes & atmosphere ----
  biomes: {
    scale: 0.0016,        // biome field frequency (≈600 m zones)
    palette: {
      // lush pine valley → golden foothills → rocky alpine → dry meadow →
      // frosted winter (snow biome)
      valley:  { grassA: '#5a7d3c', grassB: '#47682f', rock: '#8a8378',
                 sky: '#4f8fd0', horizon: '#cfe3ee', fog: '#c8dcea', fogNear: 90,  fogFar: 460 },
      golden:  { grassA: '#a8a24f', grassB: '#8a8040', rock: '#94856a',
                 sky: '#5f9bd4', horizon: '#e6e0c8', fog: '#ddd3b4', fogNear: 110, fogFar: 520 },
      alpine:  { grassA: '#6f7a5c', grassB: '#565f47', rock: '#98928a',
                 sky: '#3f74b8', horizon: '#d3dce6', fog: '#ccd8e2', fogNear: 80,  fogFar: 430 },
      meadow:  { grassA: '#7f9a4a', grassB: '#6a8340', rock: '#8f8878',
                 sky: '#5596d6', horizon: '#d8e8dc', fog: '#d0e2d6', fogNear: 130, fogFar: 560 },
      snow:    { grassA: '#eef2f7', grassB: '#d9e2ec', rock: '#9aa6b4',
                 sky: '#a9c3de', horizon: '#eef4fa', fog: '#e2ecf6', fogNear: 55,  fogFar: 340 },
      // demo "city" biome (extremely rare — see CONFIG.city): hazy concrete
      // palette, warmer light for streetlight contrast. NOT in the menu
      // biome ring — it surfaces only where the sparse city field spikes.
      city:    { grassA: '#8f8f8a', grassB: '#7c7c76', rock: '#66665f',
                 sky: '#7f97b3', horizon: '#d8dde2', fog: '#ccd2d8', fogNear: 95, fogFar: 420 },
    },
    spawnBiomeRadius: 650, // metres around the spawn the menu's biome choice locks in
    treeLine: 46,         // altitude (over base 0) above which trees thin out
    treeLineFade: 14,     // metres of fade at the treeline
    sunTintStrength: 0.25, // how strongly the sun colour follows the zone
  },

  // ---- snow biome ambience ----
  snow: {
    spawnBiome: 'snow',   // menu default — it's christmas
    fallCount: 1600,      // snowflake particles
    fallArea: 90,         // horizontal spread around the camera (m)
    fallHeight: 34,       // vertical span (m)
    fallSpeed: 2.1,       // m/s downward base
    drift: 1.6,           // m/s lateral wander
    flakeSize: 0.26,
  },

  // ---- rare demo "city" biome ----
  // Experimental. A sparse, high-threshold noise field decides city zones
  // (a tiny fraction of the world); inside one, buildings from
  // buildings.glb line the road with setback, streetlights + street strips
  // from the traffic GLB appear, and NPC pedestrians spawn (CITY ONLY —
  // never in valleys, passes, or snow wilderness). ?city=1 forces city
  // weight to 1 along the whole road for testing.
  city: {
    debug: params.get('city') === '1',
    fieldScale: 0.0011,   // sparse field frequency (≈900 m zones)
    threshold: 0.9,       // weight = smoothstep(threshold, threshold+0.05, field)
    rowFrontOffset: 13,   // building FRONT face distance from the road centreline
    rowGapMin: 2,         // gap between buildings along a main-street row (m)
    rowGapMax: 6,
    rowTreeOffset: 11.3,  // boulevard tree line (between road and facades)
    lightSpacing: 32,     // metres between streetlights
    lightOffset: 6.4,     // metres from the centreline (just off the tarmac)
    lightHeight: 4.6,     // normalised streetlight pole height (m)
    npcSpacing: 26,       // metres between NPC sidewalk spots
    npcCount: 24,         // instanced NPC pool cap
    streetEvery: 140,     // metres between city street-strip (plaza) slots
    spawnRadius: 750,     // metres around the spawn a city start-biome
                          //   selection forces city weight (fades out)
  },

  // ---- destination city (fixed-layout zone off the highway) ----
  // Step 1: one exit road + a street grid in a flat 260 x 260 m area, at a
  // scanned anchor along the highway. Static — no collisions/NPCs/traffic.
  destination: {
    arcMin: 1200,         // first anchor arc to try (m from the start line)
    arcMax: 2400,         // last anchor arc to try
    arcStep: 100,         // anchor scan step (m)
    offset: 240,          // zone centre distance off the centreline (m)
    half: 130,            // flat area half size (260 x 260 m)
    clearDist: 100,       // min distance every highway point keeps to the area (m)
    blend: 60,            // flatten blend band outside the area (m)
    streetHalf: 4.5,      // street half width (9 m pavements driveable)
    setback: 5.5,         // building front setback from the street edge (m)
    crossVs: [-65, 0, 65],// cross street centres along the main street (m)
    crossHalf: 70,        // cross street half length (140 m)
  },

  // ---- audio ----
  // Radio stations for the GTA-style radio wheel (R). christmas.mp3 is the
  // ONLY auto-loadable track; the biome NO LONGER auto-plays it — Winter FM
  // plays strictly when selected on the wheel. Slots without a src are
  // clearly-labelled placeholders ready to swap for real audio files.
  radio: {
    stations: [
      { id: 'off',      label: 'RADIO OFF' },
      { id: 'winterfm', label: 'WINTER FM', src: 'assets/audio/christmas.mp3' },
      { id: 'lofi',     label: 'LO-FI DRIVE', src: null },  // placeholder
      { id: 'ambient',  label: 'ROAD AMBIENCE', src: null }, // placeholder
    ],
    fadeTime: 1.2,        // station fade time constant (s)
    maxGain: 0.85,        // multiplier applied on top of the volume setting
    slowMo: 0.45,         // game time scale while the wheel is open (0..1)
  },
  // Legacy (snow-biome auto music is retired — Winter FM replaced it).
  music: {
    src: 'assets/audio/christmas.mp3',
    fadeTime: 1.6,        // gain time constant (s) — enter/exit crossfade
    maxGain: 0.85,        // multiplier applied on top of the volume setting
  },

  // ---- terrain ----
  terrain: {
    chunkSize: 64,
    chunkSegments: 32,    // 2 m per quad
    radius: 3,           // (2r+1)² chunks around the player
    hillAmp: 16,
    hillFreq: 0.0028,
    mountainAmp: 26,
    mountainFreq: 0.0007,
    buildsPerFrame: 2,   // chunk builds per frame (avoids hitches)
  },

  // ---- forest ----
  // forest.glb is a merged diorama: compact components become bushes and
  // procedural pines form the treeline. Density also responds to biome and
  // altitude so the road regularly breaks out onto open viewpoints.
  forest: {
    density: 0.42,        // clumps per 100 m² in forested zones
    clumpScale: 0.0045,   // biome noise: forest patches vs open meadows
    clumpThreshold: 0.42,
    keepOffRoad: 6.0,    // min distance between a clump centre and the tarmac (m)
    maxSlope: 0.55,      // no trees on cliffs
    archetypes: 12,      // instanced pools in use
    pineVariants: 7,     // procedural pine shapes (heights / cone counts / greens)
    bushVariants: 4,     // undergrowth components taken from forest.glb
    instancesPerArchetype: 160,
    minTris: 30,          // discard debris components
    maxHeight: 14,       // discard oversized components (m, world scale)
    minHeight: 3.2,
    maxWidth: 10,         // clumps are wide — a clump is several welded trees
    minAspect: 0.6,       // height vs footprint — excludes flat ground patches
    scaleMin: 0.75,
    scaleMax: 1.3,
  },

  // ---- roadside landmarks ----
  landmarks: {
    chevronSpacing: 24,   // metres between chevron posts on sharp bends
    chevronCurvature: 0.008, // heading change / m that qualifies as "sharp"
    guardrailLength: 96,  // guardrail run length on the outside of bends (m)
    guardrailCurvature: 0.010,
    boulderChance: 0.35,  // per 100 m of road, chance of a boulder cluster
    kmMarkerEvery: 1000,  // metres between km marker posts
  },

  // ---- parked cars (from muscle_car_low_poly.glb) ----
  roadsideCars: {
    spacing: 520,         // metres between car slots
    chance: 0.8,          // chance a slot actually rolls a parked car
    offsetMin: 1.2,       // verge offset range past the tarmac edge (m) —
    offsetMax: 2.6,       //   close in, where the road bed keeps ground flat
    length: 4.4,          // normalised car length (m)
    poolPerVariant: 8,    // ring-buffer instances per car colour
    // Muscle_car_* variants used for parked cars (short names resolve
    // through MUSCLE_VARIANTS in carGeometry.js)
    variants: ['red', 'black', 'yellow', 'blue'],
    // chance a parked car gets a broken-down look: an NPC from the
    // characters pack stands at the front bumper, apparently inspecting
    // the engine
    brokenChance: 0.35,
    brokenNpcs: 3,        // distinct characters used for the scenes
  },

  // ---- AI traffic (muscle cars from muscle_car_low_poly.glb +
  //      campervan.glb paint variants) ----
  traffic: {
    length: 4.4,          // normalised car length (m) — matches roadside cars
    vanLength: 4.7,       // traffic campervans match the player van scale
    vanVariants: ['blue', 'green', 'orange'], // paint variants used as traffic
                          //   vans (green exercises the rolled-variant fix)
    // Muscle_car_* variants driving around (short names → MUSCLE_VARIANTS).
    // These REPLACE the old Car1/Car2 cartoon cars.
    carVariants: ['red', 'blue', 'yellow', 'black', 'white', 'green'],
    capPerVariant: 6,     // instances per colour pool (4 van + 6 car pools)
    sameDirCount: 4,      // cruising vehicles kept ahead in the player's lane
    oncomingCount: 4,     // oncoming vehicles kept ahead in the other lane
    // Traffic density setting (Settings → Traffic Density): scales the
    // target counts + spawn spacing live, no reload needed.
    density: 'medium',    // 'low' | 'medium' | 'high'
    densityLevels: { low: 0.5, medium: 1, high: 1.75 },
    speedMin: 12,         // cruise speed range (m/s)
    speedMax: 18,
    spawnAheadMin: 170,   // spawn window ahead of the player (m of road arc)
    spawnAheadMax: 300,
    despawnBehind: 100,   // drop vehicles this far behind the player (m)
    headway: 1.8,         // seconds of following distance to the vehicle ahead
    laneOffset: 0.45,     // lane centre as a fraction of road.halfWidth
                          //   (same convention as the van / autopilot)
  },

  // ---- camera ----
  camera: {
    fov: 62,
    near: 0.3,
    far: 1400,
    chaseDistance: 9.5,
    chaseHeight: 3.0,
    chaseLag: 4.2,        // position smoothing (1/s)
    speedFov: 9,          // extra FOV degrees at top speed
    velSwing: 3.0,        // chase camera swings toward the travel direction
                          //   (m per rad of body/velocity slip angle)
    // GTA-style orbit look (C cycles chase → orbit → hood; the mouse also
    // drops you into orbit while pointer-locked or dragging)
    orbitDist: 9.0,       // orbit radius (m) — wheel/pinch zooms this
    orbitDistMin: 4.5,
    orbitDistMax: 18,
    orbitZoomStep: 0.9,   // metres of radius per wheel notch
    orbitPitchMin: -0.45, // rad — lowest camera pitch (near ground level)
    orbitPitchMax: 1.15,  // rad — top-down-ish limit
    orbitSens: 0.0028,    // rad per px of mouse travel
    orbitIdle: 2.5,       // s of no mouse input before yaw re-centers behind
                          //   the vehicle while driving
    orbitRecenter: 2.2,   // 1/s: idle re-center damp (yaw/pitch)
    orbitLag: 10,         // orbit position smoothing (1/s)
  },

  // ---- look & feel ----
  view: {
    skyTop: '#4f8fd0',
    skyHorizon: '#cfe3ee',
    fog: '#c8dcea',
    fogNear: 90,
    fogFar: 460,
    sunElevation: 42,     // degrees
    sunAzimuth: -55,      // degrees
    shadowSize: 2048,
    shadowRange: 60,
  },

  // ---- autopilot ----
  autopilot: {
    cruise: 21,           // target speed m/s
    lookahead: 1.5,       // seconds of road ahead to aim at
    steerGain: 2.2,       // P gain on the heading error — the old hardcoded
                          //   3.0 with no damping made the demo zigzag
    steerDamp: 0.45,      // D term: yaw-rate damping, opposes steer while the
                          //   nose is already swinging toward the target
    steerErrDamp: 0.12,   // D term 2: low-passed heading-error derivative —
                          //   damps the lane weave without dulling the turn
    // ?debug=ap — log + visualise the lookahead target vs heading error
    debug: params.get('debug') === 'ap',
  },
};
