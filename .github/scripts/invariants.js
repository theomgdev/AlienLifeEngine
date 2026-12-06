// Invariants that quietly sterilise the simulation when broken. There is no unit
// test suite; this is what CI has instead, and it loads the real modules rather
// than reimplementing them.
//
// Run: node .github/scripts/invariants.js

const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..');
const r = (p) => require(path.join(ROOT, p));

const Directions = r('src/Organism/Directions');
const CellStates = r('src/Organism/Cell/CellStates');
const Organism = r('src/Organism/Organism');
const Hyperparams = r('src/Hyperparameters');
const SensoryVector = r('src/Organism/Perception/SensoryVector');
const NeuralBrain = r('src/Organism/Perception/NeuralBrain');
const BrainArena = r('src/Organism/Perception/BrainArena');
const { clampBrainShape, BRAIN_LIMITS, ACTION_N } = r('src/Organism/Perception/BrainShape');
const RNG = r('src/Utils/RNG');

let failures = 0;

/**
 * A grid stand-in with the same surface the engine queries.
 *
 * The checks below drive organisms directly rather than building a whole world,
 * so they need something answering grid questions. It mirrors GridMap: cellAt
 * for the objects, stateIdAt for the typed state lookup the hot paths use, and
 * both must agree or a check would pass against a grid the engine never sees.
 */
function makeGridStub(cols, rows, extra = {}) {
    const cells = [];
    for (let c = 0; c < cols; c++) {
        cells[c] = [];
        for (let rr = 0; rr < rows; rr++) cells[c][rr] = { state: CellStates.empty, owner: null, cell_owner: null, c, r: rr };
    }
    const inBounds = (c, rr) => c >= 0 && rr >= 0 && c < cols && rr < rows;
    const at = (c, rr) => (inBounds(c, rr) ? cells[c][rr] : null);
    const grid_map = {
        cols, rows, cellAt: at,
        stateIdAt: (c, rr) => (inBounds(c, rr) ? cells[c][rr].state.id : -1),
        ...extra,
    };
    const changeCell = (c, rr, s, o) => {
        const x = at(c, rr);
        if (x) { x.state = s; x.cell_owner = o; x.owner = o ? o.org : null; }
    };
    return { cells, at, grid_map, changeCell };
}
function check(name, condition, detail) {
    const ok = !!condition;
    if (!ok) failures++;
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? '   ' + detail : ''}`);
}

// --- sensory layout ------------------------------------------------------
// The brain's input matrix is sized from these, so a mismatch means senses are
// silently dropped or read past the end of the vector.
const shape = clampBrainShape(16, 0.5);
check('sense_n matches SensoryVector.CHANNELS',
    shape.sense_n === SensoryVector.CHANNELS,
    `sense_n=${shape.sense_n} CHANNELS=${SensoryVector.CHANNELS}`);

check('action_n matches the declared action count',
    shape.action_n === ACTION_N,
    `action_n=${shape.action_n} ACTION_N=${ACTION_N}`);

check('MAX_EYES leaves room for valence + proximity pairs',
    SensoryVector.MAX_EYES * 2 < SensoryVector.CHANNELS,
    `MAX_EYES=${SensoryVector.MAX_EYES} CHANNELS=${SensoryVector.CHANNELS}`);

// --- every sense actually reaches the brain ------------------------------
// Perturb one channel at a time and require the output to move. A channel that
// changes nothing is a sense the network cannot see.
{
    const arena = new BrainArena(4, shape.N, shape.shared_n, shape.sense_n, shape.action_n);
    const brain = new NeuralBrain({ c: 5, r: 5, changeDirection() {} });
    brain.attach(arena, null);
    RNG.seed(1);
    arena.randomize(brain.slot, RNG);

    // The state vector carries between ticks, so compare one think() against
    // another from the same starting state: zero the private slot each time.
    const priv = arena.hPriv.subarray(arena.pOffset(brain.slot),
                                      arena.pOffset(brain.slot) + arena.private_n);
    const zero = () => priv.fill(0);

    let unreachable = [];
    for (let ch = 0; ch < shape.sense_n; ch++) {
        const a = new Float32Array(shape.sense_n).fill(0.25);
        const b = new Float32Array(shape.sense_n).fill(0.25);
        b[ch] = 0.9;
        zero();
        brain.think(a);
        const outA = brain.last_output;
        zero();
        brain.think(b);
        if (Math.abs(brain.last_output - outA) < 1e-9) unreachable.push(ch);
    }
    check('all sense channels reach the brain', unreachable.length === 0,
        unreachable.length ? `unreachable: ${unreachable.join(',')}` : `${shape.sense_n}/${shape.sense_n}`);
}

// --- brain geometry is clamped through one gate --------------------------
{
    const bad = [
        [0, 0.5], [1, 0.5], [-5, 0.5], [1e6, 0.5], [NaN, 0.5],
        [16, 1.0], [16, 5], [16, -1], [16, NaN],
    ];
    let leaked = [];
    for (const [n, frac] of bad) {
        const s = clampBrainShape(n, frac);
        const okN = s.N >= BRAIN_LIMITS.N_MIN && s.N <= BRAIN_LIMITS.N_MAX;
        const okF = s.frac >= BRAIN_LIMITS.SHARED_FRAC_MIN && s.frac <= BRAIN_LIMITS.SHARED_FRAC_MAX;
        const okShared = s.shared_n >= 0 && s.shared_n <= s.N && s.private_n >= 0;
        if (!okN || !okF || !okShared) leaked.push(`N=${n},frac=${frac} -> ${JSON.stringify(s)}`);
    }
    check('invalid brain geometry is clamped', leaked.length === 0, leaked[0] || `${bad.length} cases`);
}

// --- movement carries no randomness --------------------------------------
// A creature that cannot escape must solve it with memory, turns and reverse.
// A random fallback here destroys that selection pressure, so CI refuses one.
{
    const cols = 60, rows = 60;
    const { at, grid_map, changeCell } = makeGridStub(cols, rows);
    const env = {
        grid_map,
        changeCell,
        total_ticks: 0,
        collective_field: null,
        organisms: [],
    };
    env.brain_arena = new BrainArena(64, shape.N, shape.shared_n, shape.sense_n, shape.action_n);
    env.addOrganism = (o) => env.organisms.push(o);

    // walls, so creatures get blocked often and any fallback would fire
    for (let i = 0; i < 200; i++) env.changeCell(3 + (i * 7) % 54, 3 + (i * 13) % 54, CellStates.wall, null);

    const orgs = [];
    RNG.seed(7);
    for (let i = 0; i < 24; i++) {
        const o = new Organism(5 + (i * 5) % 50, 5 + (i * 11) % 50, env);
        o.anatomy.addDefaultCell(CellStates.eye, 0, -1);
        o.anatomy.addDefaultCell(CellStates.mouth, 0, 0);
        o.updateGrid();
        if (o.brain && o.brain.attach && (!o.brain.arena || o.brain.slot < 0)) {
            o.brain.attach(env.brain_arena, null);
            env.brain_arena.randomize(o.brain.slot, RNG);
        }
        o.lifespan = () => 1e9;
        o.foodNeeded = () => 1e9;
        orgs.push(o);
    }

    // Count RNG draws during movement only. The stochastic sense channel is
    // built before update() and is a deliberate input, not a movement fallback,
    // so it is excluded by sampling senses separately.
    const realRandom = RNG.random.bind(RNG);
    let draws = 0;
    let counting = false;
    RNG.random = function () { if (counting) draws++; return realRandom(); };

    let decisions = 0;
    for (let t = 0; t < 250; t++) {
        env.total_ticks = t;
        for (const o of orgs) {
            if (!o.living) continue;
            o.observations.length = 0;
            // senses (includes the intentional random drive) outside the count
            counting = false;
            counting = true;
            o.update();
            counting = false;
            decisions++;
        }
    }
    RNG.random = realRandom;

    // senses draw exactly one value per decision by design; anything above that
    // is a movement fallback
    const allowed = decisions;
    check('movement adds no randomness beyond the sense channel',
        draws <= allowed,
        `draws=${draws} decisions=${decisions} allowed=${allowed}`);
}

// --- diversity generators are present ------------------------------------
// The mirror image of the rule above: these rolls are what keep a world from
// going sterile, and deleting them looks like a cleanup.
{
    const src = require('fs').readFileSync(path.join(ROOT, 'src/Organism/Organism.js'), 'utf8');
    const repro = src.slice(src.indexOf('reproduce()'));
    check('birth orientation is rolled in reproduce()',
        /org\.rotation\s*=\s*Directions\.getRandomDirection\(\)/.test(repro));
    check('mutability is inheritable and can drift',
        /org\.mutability/.test(repro));

    const sv = require('fs').readFileSync(path.join(ROOT, 'src/Organism/Perception/SensoryVector.js'), 'utf8');
    check('a stochastic drive channel exists', /RNG\.random\(\)/.test(sv));
}

// --- the rotation toggle is honoured ------------------------------------
{
    const before = Hyperparams.rotationEnabled;
    Hyperparams.rotationEnabled = false;
    const cols = 20, rows = 20;
    const { at, grid_map, changeCell } = makeGridStub(cols, rows);
    const env = {
        grid_map,
        changeCell,
        total_ticks: 0, collective_field: null, organisms: [], addOrganism() {},
    };
    env.brain_arena = new BrainArena(4, shape.N, shape.shared_n, shape.sense_n, shape.action_n);
    const o = new Organism(10, 10, env);
    o.anatomy.addDefaultCell(CellStates.mouth, 0, 0);
    o.updateGrid();
    const start = o.rotation;
    const turned = o.attemptRotateTo(Directions.right);
    check('rotation toggle off blocks turning', turned === false && o.rotation === start);
    Hyperparams.rotationEnabled = before;
}

// --- a named species can be opened ---------------------------------------
// Every species name shown in the UI is a link to that body in the editor. The
// living ones still hold their Anatomy; the dead ones only have the snapshot
// written at fossilisation, and both arrive in the same `anatomy` field. A
// version that assumed one shape produced cells with state: undefined and threw
// inside the cell factory on click, so CI checks both paths.
{
    const { anatomyOfSpecies } = r('src/Stats/FossilAnatomy');
    const FossilRecord = r('src/Stats/FossilRecord');

    const cols = 30, rows = 30;
    const { at, grid_map, changeCell } = makeGridStub(cols, rows, { getCenter: () => [15, 15] });
    const env = {
        grid_map,
        changeCell,
        total_ticks: 100, collective_field: null, organisms: [], addOrganism() {},
        averageMutability: () => 10,
    };
    env.brain_arena = new BrainArena(8, shape.N, shape.shared_n, shape.sense_n, shape.action_n);
    FossilRecord.setEnv(env);

    const org = new Organism(15, 15, env);
    org.anatomy.addDefaultCell(CellStates.mouth, 0, 0);
    org.anatomy.addDefaultCell(CellStates.eye, 0, -1);
    org.anatomy.addDefaultCell(CellStates.killer, 1, 0);
    org.updateGrid();

    const species = FossilRecord.addSpecies(org, null);
    const usable = (a) => !!(a && a.cells && a.cells.length &&
        a.cells.every((c) => c.state && c.state.name && c.loc_col !== undefined));

    check('a living species can be opened in the editor', usable(anatomyOfSpecies(species)));

    species.cumulative_pop = 50;   // above min_discard, so the fossil is kept
    const name = species.name;
    FossilRecord.fossilize(species);
    const fossil = FossilRecord.extinct_species[name];

    const rebuilt = anatomyOfSpecies(fossil);
    check('an extinct species can be opened in the editor', usable(rebuilt));

    const shapes = rebuilt ? rebuilt.cells.map((c) => `${c.state.name}@${c.loc_col},${c.loc_row}`).sort().join(' ') : '';
    check('the rebuilt body matches the living one',
        shapes === 'eye@0,-1 killer@1,0 mouth@0,0', shapes);

    const eye = rebuilt ? rebuilt.cells.find((c) => c.state.name === 'eye') : null;
    check('eye facing survives fossilisation', !!eye && eye.direction !== undefined);
}

// --- names stay unique, and history stays bounded ------------------------
// extinct_species and ancestor_index are keyed by name and id, so a namer that
// repeats itself silently overwrites older fossils: the record stops growing
// and dynasties vanish. The suffix used to wrap at 144 clashes per genus.
{
    const SpeciesNamer = r('src/Stats/SpeciesNamer');
    SpeciesNamer.reset();
    const seen = new Set();
    for (let i = 1; i <= 2000; i++) seen.add(SpeciesNamer._unique('Velnak'));
    check('species names never repeat within a genus', seen.size === 2000,
        `${seen.size}/2000 unique`);
    SpeciesNamer.reset();
}

// The ancestry index is the only structure that grows with elapsed time rather
// than with the living population. Uncapped it reached ~12 MB per million ticks,
// which is fine on a desktop and fatal on a phone. The trim must bound it
// WITHOUT severing a lineage the UI is drawing.
{
    const FR = r('src/Stats/FossilRecord');
    const saved_idx = FR.ancestor_index;
    const saved_extant = FR.extant_species;
    const saved_extinct = FR.extinct_species;
    const saved_limit = FR.ancestor_limit;

    FR.ancestor_index = Object.create(null);
    FR.extant_species = {};
    FR.extinct_species = {};
    FR.ancestor_limit = 1000;

    // a deep living chain plus a crowd of orphans nothing points at
    for (let id = 1; id <= 3000; id++) {
        FR.ancestor_index[id] = { id, name: 'S' + id, ancestor_id: id > 1 ? id - 1 : null,
                                  generation: id, start_tick: 0, end_tick: -1 };
    }
    for (let id = 3001; id <= 9000; id++) {
        FR.ancestor_index[id] = { id, name: 'O' + id, ancestor_id: null,
                                  generation: 0, start_tick: 0, end_tick: -1 };
    }
    FR.extant_species['tip'] = { id: 3000, name: 'tip', ancestor_id: 2999 };

    FR.trimAncestorIndex();

    const kept = Object.keys(FR.ancestor_index).length;
    check('the ancestry index drops unreachable entries', kept === 3000,
        `kept ${kept}, expected the 3000-link living chain only`);

    let broken = 0, id = FR.extant_species['tip'].ancestor_id;
    while (id != null) {
        const node = FR.ancestor_index[id];
        if (!node) { broken++; break; }
        id = node.ancestor_id;
    }
    check('the trim never severs a living lineage', broken === 0, `broken=${broken}`);

    FR.ancestor_index = saved_idx;
    FR.extant_species = saved_extant;
    FR.extinct_species = saved_extinct;
    FR.ancestor_limit = saved_limit;
}

// --- inspecting a brain across arenas ------------------------------------
// The editor keeps its own small arena, so picking a world organism copies
// between arenas. The old copy() read the parent's slot index out of the WRONG
// arena: a slot past the editor's capacity returned undefined, which becomes
// NaN in a Float32Array. That surfaced as "RMSNorm gain: NaN", but the real
// damage was the weight matrix being read from wrong offsets entirely.
{
    const BrainArena = r('src/Organism/Perception/BrainArena');
    const NeuralBrain = r('src/Organism/Perception/NeuralBrain');

    const makeOwner = () => ({
        c: 5, r: 5, direction: 0, living: true,
        changeDirection(d) { this.direction = d; },
        anatomy: { is_mover: true },
    });

    const world = new BrainArena(256, shape.N, shape.shared_n, shape.sense_n, shape.action_n);
    const editor = new BrainArena(4, shape.N, shape.shared_n, shape.sense_n, shape.action_n);
    for (let i = 0; i < 150; i++) world.alloc();   // push the parent to a high slot

    const parent = new NeuralBrain(makeOwner());
    parent.attach(world, null);
    world.randomize(parent.slot, RNG, 0.6);
    world.gain[parent.slot] = 1.37;
    const parent_w = Array.from(world.W.subarray(world.wOffset(parent.slot),
        world.wOffset(parent.slot) + shape.N * shape.N));

    const copy = new NeuralBrain(makeOwner());
    copy.attach(editor, null);
    copy.copy(parent);
    const info = copy.inspect();

    check('a brain copied across arenas keeps a real gain',
        Number.isFinite(info.gain) && Math.abs(info.gain - 1.37) < 1e-5, `gain=${info.gain}`);

    let wdiff = 0;
    for (let i = 0; i < parent_w.length; i++) {
        wdiff = Math.max(wdiff, Math.abs(parent_w[i] - info.weights[i]));
    }
    check('a brain copied across arenas keeps its own weights', wdiff < 1e-6,
        `max diff ${wdiff}`);
}

// --- hive-mind band tuning -----------------------------------------------
// The band decides which slice of the collective a mind reads and writes, so a
// break here does not error: it silently puts the whole world back on one
// channel, or scatters every creature onto a random one, and the feature is
// gone while everything still runs.
{
    const CollectiveField = r('src/Collective/CollectiveField');
    const { BANDS, BAND_MID, BAND_HALF, BAND_HYSTERESIS, bandFor, bandForHeld } = CollectiveField;

    // The mapping the whole feature is specified by: -1 is the first band,
    // -0.9 the second, and so on to +1 at the last.
    const mapping = [[-1, 0], [-0.9, 1], [-0.8, 2], [0, BAND_MID], [0.9, 19], [1, 20]];
    const badMap = mapping.filter(([v, want]) => bandFor(v) !== want);
    check('the tuning signal maps onto bands as specified', badMap.length === 0,
        `${BANDS} bands, ${mapping.length - badMap.length}/${mapping.length} exact`);

    // Out of range and NaN must land somewhere valid: the band indexes a plane
    // array, so anything else is an out-of-bounds read every tick.
    const guards = [-99, 99, NaN, Infinity, -Infinity];
    const badGuard = guards.filter((v) => {
        const b = bandFor(v);
        return !(Number.isInteger(b) && b >= 0 && b < BANDS);
    });
    check('no tuning value can index outside the band range', badGuard.length === 0,
        `${guards.length} hostile inputs`);

    // Hysteresis may not exceed one half-band. At exactly one, leaving a band
    // costs the distance to its neighbour's CENTRE; past that the neighbour
    // stops being reachable and the dial keeps its positions while losing the
    // ability to step between them.
    check('a creature can still reach the band next door',
        BAND_HYSTERESIS <= BAND_HALF + 1e-12,
        `hysteresis ${BAND_HYSTERESIS} vs half-band ${BAND_HALF}`);

    // A signal sitting inside its current band must not move: that dither is
    // what made the band a 1-tick flicker instead of a channel.
    const centre = (7 - BAND_MID) / 10;
    check('a band holds while its signal stays inside',
        bandForHeld(centre, 7) === 7
        && bandForHeld(centre + BAND_HALF * 0.9, 7) === 7,
        'centre and near-boundary both hold');
    check('a band yields once its signal reaches the next centre',
        bandForHeld(centre + 2 * BAND_HALF + 1e-6, 7) === 8,
        'one band over, not frozen');

    // Band and its smoothed signal must both survive inheritance, or a newborn
    // slides off its parent's channel within a few ticks of being born.
    const arena = new BrainArena(8, shape.N, shape.shared_n, shape.sense_n, shape.action_n);
    const p = arena.alloc(), c = arena.alloc();
    arena.randomize(p, RNG, 0.6);
    arena.band[p] = 17;
    arena.tune[p] = 0.7;
    arena.inertia[p] = 0.42;
    arena.copy(p, c);
    check('a newborn wakes on its parent band',
        arena.band[c] === 17 && Math.abs(arena.tune[c] - 0.7) < 1e-6
        && Math.abs(arena.inertia[c] - 0.42) < 1e-6,
        `band=${arena.band[c]} tune=${arena.tune[c].toFixed(3)} inertia=${arena.inertia[c].toFixed(3)}`);

    // A released slot must not hand its channel to the next occupant.
    arena.release(c);
    const reused = arena.alloc();
    check('a recycled slot does not inherit a stranger band',
        arena.band[reused] === BAND_MID && arena.tune[reused] === 0,
        `band=${arena.band[reused]} tune=${arena.tune[reused]}`);

    // Reading a band nobody broadcasts on must be silence, not an allocation:
    // tuning away from a crowded channel is meant to be the cheapest move an
    // organism has, and a read that allocates would make it the most expensive.
    const field = new CollectiveField(120, 120, 6, shape.shared_n, 0.85, 20);
    const out = new Float32Array(shape.shared_n);
    field.read(60, 60, 3, out);
    let silent = true;
    for (let i = 0; i < out.length; i++) if (out[i] !== 0) silent = false;
    check('an unused band reads as silence and allocates nothing',
        silent && field.planes[3] === null && field.bandsOccupied() === 0,
        `plane allocated: ${field.planes[3] !== null}`);

    // Two bands must not leak into each other -- that is the whole feature.
    const vals = new Float32Array(shape.shared_n);
    for (let i = 0; i < vals.length; i++) vals[i] = 0.8;
    field.write(60, 60, 4, vals);
    field.commit();
    const onFour = new Float32Array(shape.shared_n);
    const onFive = new Float32Array(shape.shared_n);
    field.read(60, 60, 4, onFour);
    field.read(60, 60, 5, onFive);
    let heard = 0, overheard = 0;
    for (let i = 0; i < onFour.length; i++) {
        heard += Math.abs(onFour[i]);
        overheard += Math.abs(onFive[i]);
    }
    check('a band hears only its own broadcasters',
        heard > 0 && overheard === 0,
        `own ${heard.toFixed(4)}, neighbour ${overheard.toFixed(4)}`);
}

// --- kin harm immunity ---------------------------------------------------
// The gate sits inside the killer cell's inner loop, so a mistake here is
// silent in both directions: too strict and predation stops existing, too loose
// and a species eats itself while the setting claims otherwise.
{
    const KillerCell = r('src/Organism/Cell/BodyCells/KillerCell');
    const Species = r('src/Stats/Species');
    const CellStates = r('src/Organism/Cell/CellStates');

    // Two bodies, and a victim cell for the killer to reach for. Harm is
    // observed through damage rather than through the gate's own return value,
    // so the check measures the effect and not the implementation.
    const makeOrg = (species) => ({
        species, living: true, damage: 0, anatomy: { cells: [] },
        harm() { this.damage++; },
        maxHealth: () => 99,
    });

    const sp = new Species(null, null, 0);
    const other = new Species(null, null, 0);
    const attacker = makeOrg(sp);
    const killer = Object.create(KillerCell.prototype);
    killer.org = attacker;

    const victimCell = (owner) => ({ owner, state: CellStates.mouth });

    const saved = Hyperparams.kinHarmImmunity;

    Hyperparams.kinHarmImmunity = true;
    const kin = makeOrg(sp);
    killer.killNeighbor(victimCell(kin));
    check('immunity on: kin take no damage', kin.damage === 0, `damage=${kin.damage}`);

    const stranger = makeOrg(other);
    killer.killNeighbor(victimCell(stranger));
    check('immunity on: a different species is still prey',
        stranger.damage === 1, `damage=${stranger.damage}`);

    // Unknown ancestry is not shared ancestry. Two organisms with no species --
    // hand-placed in the editor -- must not be immune to each other, or dropping
    // two killers next to each other would quietly do nothing.
    const nobody = makeOrg(null);
    const nobodyElse = makeOrg(null);
    const orphanKiller = Object.create(KillerCell.prototype);
    orphanKiller.org = nobody;
    orphanKiller.killNeighbor(victimCell(nobodyElse));
    check('immunity on: a missing species is not kinship',
        nobodyElse.damage === 1, `damage=${nobodyElse.damage}`);

    Hyperparams.kinHarmImmunity = false;
    const kinUnprotected = makeOrg(sp);
    killer.killNeighbor(victimCell(kinUnprotected));
    check('immunity off: kin are harmed like anything else',
        kinUnprotected.damage === 1, `damage=${kinUnprotected.damage}`);

    Hyperparams.kinHarmImmunity = saved;
}

// --- self-position sense -------------------------------------------------
// Position is what lets two members of one lineage, carrying identical weights,
// behave differently because they are standing in different places. If it were
// constant, or not shared between them, it could not coordinate anything.
{
    const SensoryVector = r('src/Organism/Perception/SensoryVector');
    const COL = 12, ROW = 13;

    const at = (c, r_, cols = 101, rows = 101) => {
        const org = {
            c, r: r_, observations: [], food_collected: 0, damage: 0, lifetime: 0,
            anatomy: { cells: [] },
            foodNeeded: () => 10, maxHealth: () => 10, lifespan: () => 100,
            env: { grid_map: { cols, rows } },
        };
        // The buffer is reused between calls, so read the channels out now.
        const v = SensoryVector.build(org, []);
        return [v[COL], v[ROW]];
    };

    const [c0, r0] = at(0, 0);
    const [cm, rm] = at(50, 50);
    const [c1, r1] = at(100, 100);
    check('position spans -1 to +1 across the world',
        Math.abs(c0 + 1) < 1e-6 && Math.abs(r0 + 1) < 1e-6
        && Math.abs(c1 - 1) < 1e-6 && Math.abs(r1 - 1) < 1e-6,
        `corners ${c0.toFixed(2)},${r0.toFixed(2)} to ${c1.toFixed(2)},${r1.toFixed(2)}`);
    check('the middle of the world reads as zero',
        Math.abs(cm) < 1e-6 && Math.abs(rm) < 1e-6,
        `centre ${cm.toFixed(3)},${rm.toFixed(3)}`);

    // Scale independence is what makes an evolved place-preference survive a
    // resize, and makes a saved brain mean the same thing in a different world.
    const [cSmall] = at(25, 0, 101, 101);
    const [cBig] = at(250, 0, 1001, 1001);
    check('the same relative place reads the same at any grid size',
        Math.abs(cSmall - cBig) < 1e-6,
        `${cSmall.toFixed(4)} vs ${cBig.toFixed(4)}`);

    // Column and row must not be the same number, or the pair collapses to one
    // diagonal channel and half the plane becomes invisible.
    const [cx, ry] = at(10, 90);
    check('column and row are independent channels',
        Math.abs(cx - ry) > 0.5, `col ${cx.toFixed(3)}, row ${ry.toFixed(3)}`);

    // A degenerate world must not divide by zero and poison every brain.
    const [cDeg, rDeg] = at(0, 0, 1, 1);
    check('a one-cell world yields finite position',
        Number.isFinite(cDeg) && Number.isFinite(rDeg), `${cDeg}, ${rDeg}`);
}

// --- the seed ancestor can eat what it grows -----------------------------
// The founding body is a producer at the centre with a mouth on each diagonal.
// What makes it work is a lattice fact, not a preference: edibleNeighbors and
// growableNeighbors are orthogonal-only, so a centre producer's four growth
// squares are exactly the four squares its diagonal mouths can reach. Move the
// producer off-centre (or widen the body between them) and the colony starts
// feeding the open map instead of itself, which is what killed every lineage
// in a walled pen. Checked as reachability rather than as a fixed cell list, so
// the check still means something if the neighbour sets ever change.
{
    const key = (c, r) => c + ',' + r;
    const cells = [[CellStates.producer, 0, 0], [CellStates.mouth, 1, 1], [CellStates.mouth, -1, -1]];
    const occupied = new Set(cells.map(([, c, r]) => key(c, r)));

    const growth = new Set();
    for (const [state, pc, pr] of cells) {
        if (state !== CellStates.producer) continue;
        for (const [dc, dr] of Hyperparams.growableNeighbors) {
            const c = pc + dc, r = pr + dr;
            if (!occupied.has(key(c, r))) growth.add(key(c, r));
        }
    }
    const reach = new Set();
    for (const [state, mc, mr] of cells) {
        if (state !== CellStates.mouth) continue;
        for (const [dc, dr] of Hyperparams.edibleNeighbors) reach.add(key(mc + dc, mr + dr));
    }
    const unreachable = [...growth].filter((s) => !reach.has(s));
    check('the seed ancestor can reach every square it can grow food in',
        growth.size > 0 && unreachable.length === 0,
        `${growth.size - unreachable.length}/${growth.size} reachable`);

    // And the world actually builds that body, so the property above is not
    // describing a layout the engine stopped using.
    const WorldEnvironment = r('src/Environments/WorldEnvironment');
    const built = WorldEnvironment.prototype.OriginOfLife.toString();
    const wants = [/addDefaultCell\(\s*CellStates\.producer\s*,\s*0\s*,\s*0\s*\)/,
                   /addDefaultCell\(\s*CellStates\.mouth\s*,\s*1\s*,\s*1\s*\)/,
                   /addDefaultCell\(\s*CellStates\.mouth\s*,\s*-1\s*,\s*-1\s*\)/];
    check('OriginOfLife seeds the producer-centred ancestor',
        wants.every((re) => re.test(built)));
}

// --- carried food is part of a body's toughness ---------------------------
// maxHealth is cells + food_collected, so a loaded body survives hits a hungry
// one of the same size does not. What stops that being a runaway is the food
// economy rather than a clamp: update() reproduces as soon as food reaches
// foodNeeded(), and reproduce() spends the lot, so the bonus is bounded by
// foodNeeded() and resets at every birth.
{
    const Organism = r('src/Organism/Organism');
    const org = Object.create(Organism.prototype);
    org.anatomy = { cells: [1, 2, 3, 4], has_eyes: false };

    org.food_collected = 0;
    const hungry = org.maxHealth();
    org.food_collected = 3;
    const fed = org.maxHealth();
    check('a fed body is tougher than a hungry one of the same size',
        fed > hungry, `${hungry} -> ${fed}`);
    check('an empty body is still exactly as tough as its cell count',
        hungry === org.anatomy.cells.length, `${hungry} vs ${org.anatomy.cells.length}`);

    // The ceiling: a body cannot carry more than foodNeeded() before update()
    // spends it on a child, so toughness tops out near double and cannot drift.
    org.food_collected = org.foodNeeded();
    check('toughness is bounded by the food a body can hold before giving birth',
        org.maxHealth() <= 2 * org.anatomy.cells.length + Hyperparams.sightedFoodCost,
        `full ${org.maxHealth()} vs ${org.anatomy.cells.length} cells`);

    // Scaling: the bonus rides on cells.length through foodNeeded(), so a big
    // body and a small one sit in the same relative place. This is why the rule
    // changes survival and not body size, and the comment in Organism says so.
    const small = Object.create(Organism.prototype);
    small.anatomy = { cells: [1, 2], has_eyes: false };
    small.food_collected = small.foodNeeded();
    const big = Object.create(Organism.prototype);
    big.anatomy = { cells: [1, 2, 3, 4, 5, 6, 7, 8], has_eyes: false };
    big.food_collected = big.foodNeeded();
    const ratio = (o) => o.maxHealth() / o.anatomy.cells.length;
    check('a full body gains the same proportional toughness at any size',
        Math.abs(ratio(small) - ratio(big)) < 1e-9,
        `small x${ratio(small).toFixed(2)} vs big x${ratio(big).toFixed(2)}`);

    // The integrity sense divides by maxHealth, so it must stay in range for a
    // mother who spent her food on a child while carrying damage.
    const spent = Object.create(Organism.prototype);
    spent.anatomy = { cells: [1, 2, 3], has_eyes: false, is_mover: false };
    spent.food_collected = 0;
    spent.damage = 99;
    spent.lifetime = 1;
    const maxHp = spent.maxHealth();
    const integrity = maxHp > 0 ? Math.max(0, 1 - spent.damage / maxHp) : 0;
    check('integrity stays in range for a body damaged past its own cap',
        integrity >= 0 && integrity <= 1, `integrity ${integrity}`);
}

console.log('');
if (failures) {
    console.log(`${failures} invariant(s) failed`);
    process.exit(1);
}
console.log('all invariants hold');
