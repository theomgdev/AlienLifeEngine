// SensoryVector — gathers what an organism can actually perceive into a normalised
// vector for NeuralBrain.
//
// The old Brain received only the cell TYPE of the single nearest observation.
// Distance was computed and then thrown away, so a target 1 cell away and one 20
// cells away produced identical behaviour, and extra eyes were worthless because
// only the closest observation ever won. Here every eye contributes its own
// channels and the body's internal state is perceivable too.
//
// Channel layout (default 18 channels):
//   0..3   per-eye threat/food valence   (what the eye sees, signed)
//   4..7   per-eye proximity             (1 = touching, 0 = nothing in range)
//   8      vitality      health / maxHealth()            -> 0..1
//                        health is one bar: hunger, toughness and readiness to
//                        breed are the same number, so one channel carries all
//                        three. Near 1 means both well-fed and about to give
//                        birth; near 0 means starving and one hit from death.
//   9      age           lifetime / lifespan()           -> 0..1
//   10     random drive  stochastic noise in [-1, 1]     -> spontaneous exploration
//   11     own column    position across the world       -> -1 left edge, +1 right
//   12     own row       position down the world         -> -1 top edge, +1 bottom
//   13     touch front   mean valence of what is against the body, ahead
//   14     touch right   ... to its right
//   15     touch rear    ... behind it
//   16     touch left    ... to its left
//
// Valence is a hand-set prior on cell types, NOT a decision: it tells the brain
// *what* is there in one number, and the evolved weights decide what to do about it.
// Sign carries the obvious physics (killer hurts, food feeds); everything else is
// near zero so evolution is free to assign meaning.
//
// Touch uses the SAME valence table as sight, so "killer" means the same thing to
// both senses and a lineage can transfer what a value means from one to the other.
// The difference is range and certainty: an eye reports one ray out to lookRange
// and can be fooled by distance, while touch reports the body's actual perimeter
// at distance zero. Sight is for approach, touch is for contact -- which is
// exactly what a body needs to escape a corner it cannot see out of.
//
// The four readings are body-relative (front = the way the body faces), not
// world-relative, so a weight that means "something solid ahead" keeps meaning
// that after the body turns. World-relative touch would force the brain to learn
// four rotations of the same rule.
//
// One exception is load-bearing: when seeThroughSelf is off, an eye staring into
// its own body reports a mild negative instead of nothing, so an occluded eye is
// a perceivable handicap and body geometry comes under selection.
//
// Position is absolute and world-normalised rather than a distance to the nearest
// edge, because the point of it is agreement between separate minds. Two members
// of a species standing in different places read different values from an
// absolute frame, so a heading they both compute from it points at the same
// region of the world -- a rendezvous. Edge distance cannot do that: it is
// symmetric, so four opposite corners are indistinguishable and any shared
// target it implies is four targets at once. The grid does not wrap, so the
// frame has real fixed ends and the centre is genuinely 0.

const CellStates = require('../Cell/CellStates');
const Hyperparams = require('../../Hyperparameters');
const RNG = require('../../Utils/RNG');

const MAX_EYES = 4;
const CHANNELS = 17;

// Touch channel base, and the four body-relative sides in rotation order:
// front, right, rear, left. Index with ((side + rotation) & 3) to go from a
// body-relative side to a world direction.
const TOUCH_BASE = 13;

// cell type -> valence prior
const VALENCE = {
    empty: 0.0,
    food: 1.0,
    wall: -0.3,
    mouth: -0.2,
    producer: 0.4,
    killer: -1.0,
    armor: -0.15,
    eye: -0.1,
};

// Valence indexed by state id, so touch can score a square straight from the
// grid's typed-array mirror without touching the cell object behind it. Built
// once from the same table sight uses, so the two senses cannot drift apart.
const VALENCE_BY_ID = new Float32Array(CellStates.all.length);
for (let i = 0; i < CellStates.all.length; i++) {
    const v = VALENCE[CellStates.all[i].name];
    VALENCE_BY_ID[i] = v === undefined ? 0 : v;
}

const EMPTY_ID = CellStates.empty.id;

// Stand-in for an unmaterialised square: never owned by anyone.
const EMPTY_CELL = { owner: null };

// Stand-in for a grid carrying no cell map at all.
const EMPTY_CELLS = new Map();

// Body-relative side offsets per rotation, flattened as
// [frontC, frontR, rightC, rightR, rearC, rearR, leftC, leftR].
// Row index is the body's rotation (Directions.up..left), so the facing-to-world
// mapping is a table lookup instead of arithmetic per square.
const TOUCH_OFFSETS = [
    [0, -1, 1, 0, 0, 1, -1, 0],   // facing up:    front=N right=E rear=S left=W
    [1, 0, 0, 1, -1, 0, 0, -1],   // facing right: front=E right=S rear=W left=N
    [0, 1, -1, 0, 0, -1, 1, 0],   // facing down:  front=S right=W rear=N left=E
    [-1, 0, 0, -1, 1, 0, 0, 1],   // facing left:  front=W right=N rear=E left=S
];

// Your own body blocking your own eye, when seeThroughSelf is off. It is not a
// threat, it is a wasted eye: mildly negative so evolution feels a reason to
// keep sightlines clear and shape a better body geometry, but far weaker than a
// killer so a self-occluded eye is a handicap rather than a death sentence.
const SELF_OCCLUSION_VALENCE = -0.25;

const SensoryVector = {
    CHANNELS,
    MAX_EYES,
    TOUCH_BASE,

    // Measurement hook: lets the controlled cost harness exercise build() with
    // the touch walk on and off over ONE fixed population, which is the only way
    // to price it without the ecology moving underneath the number. Always true
    // in the running engine.
    TOUCH_ENABLED: true,

    _buf: new Float32Array(CHANNELS),

    /**
     * Build the sensory vector for an organism.
     * @param {Organism} org
     * @param {Array<Observation>} observations  this tick's eye reports
     * @returns {Float32Array} length CHANNELS, values roughly in [-1, 1]
     */
    build(org, observations) {
        const v = this._buf;
        v.fill(0);

        const range = Hyperparams.lookRange || 20;
        const n = Math.min(observations.length, MAX_EYES);
        for (let i = 0; i < n; i++) {
            const obs = observations[i];
            if (!obs || !obs.cell) continue;

            const proximity = Math.max(0, 1 - obs.distance / range);

            if (obs.cell.owner === org) {
                // Own body in the sightline. With seeThroughSelf on, the ray
                // already skipped past it, so reaching here at all means the
                // switch is off and this eye is genuinely occluded. Report that
                // as a real percept instead of silence: reporting zero made
                // blindness indistinguishable from open space, so evolution got
                // no signal at all and self-blinding eyes drifted in for free.
                if (!Hyperparams.seeThroughSelf) {
                    v[i] = SELF_OCCLUSION_VALENCE;
                    v[MAX_EYES + i] = proximity;
                }
                continue;
            }

            const name = obs.cell.state ? obs.cell.state.name : 'empty';
            const valence = VALENCE[name] !== undefined ? VALENCE[name] : 0;

            v[i] = valence;
            v[MAX_EYES + i] = proximity;
        }

        // internal state — an organism that cannot feel its own hunger cannot
        // trade off foraging against fleeing. One bar covers it: health is
        // hunger, toughness and breeding readiness at once.
        const cap = org.maxHealth();
        v[8] = cap > 0 ? Math.min(1, Math.max(0, org.health / cap)) : 0;
        const span = org.lifespan();
        v[9] = span > 0 ? Math.min(1, org.lifetime / span) : 0;

        // Endogenous stochastic signal in [-1, 1].
        // Gives evolution a random drive: if Win connects to this channel,
        // the creature can generate spontaneous exploratory wander, break
        // deadlocks or symmetries, or produce randomized patrol paths without
        // needing external stimulus. If Win evolves to 0, it is ignored.
        v[10] = RNG.random() * 2 - 1;

        // Where the body is, in a frame every mind shares. Scaled to [-1, 1]
        // across the world rather than given in cells, so the same weights mean
        // the same place on any grid size -- a lineage carrying an evolved
        // preference for the north-west keeps it when the world is resized, and
        // a saved brain stays meaningful in a world that is not the one it
        // evolved in.
        const grid = org.env && org.env.grid_map;
        if (grid && grid.cols > 1 && grid.rows > 1) {
            v[11] = (org.c / (grid.cols - 1)) * 2 - 1;
            v[12] = (org.r / (grid.rows - 1)) * 2 - 1;
        }

        if (grid && this.TOUCH_ENABLED && grid.state_ids) this._touch(org, grid, v);

        return v;
    },

    /**
     * Fill the four body-relative touch channels.
     *
     * Walks the body once and, for each cell, scores the four orthogonal squares
     * around it, accumulating into the side those squares lie on relative to the
     * body's facing. Squares covered by this organism's own cells are skipped --
     * the inside of a body is not something it can touch, and counting it would
     * drown the signal in self-contact for anything bigger than one cell.
     *
     * Cost is why it reads the state-id mirror: an empty square is one
     * typed-array read and one table lookup with no GridCell dereference, which
     * is the common case (measured 75% of perimeter squares). Only an occupied
     * square costs a pointer hop, and only to ask whether we own it -- cheaper
     * than an anatomy-local lookup, which is a linear scan over the body and
     * would make the whole sense quadratic in cell count.
     *
     * The four sides are unrolled rather than looped over a direction index. The
     * loop form measured 103 ns/call against a 16 ns body walk, so nearly all of
     * it was per-square branching and side dispatch rather than the grid reads;
     * unrolling hoists the rotation-dependent offsets and the side bindings out
     * of the inner work entirely.
     */
    _touch(org, grid, v) {
        const cells = org.anatomy.cells;
        const n = cells.length;
        const rotation = org.rotation;
        const cols = grid.cols, rows = grid.rows;
        const ids = grid.state_ids;
        // The grid materialises cell objects lazily, so a square with no object
        // has never been occupied and cannot be ours. Reading the sparse map
        // directly keeps the empty case free of any dereference. A caller may
        // supply a grid with no cell map at all (the invariant stubs do), in
        // which case nothing is owned.
        const cellObjs = grid.cells || EMPTY_CELLS;
        const empty_id = EMPTY_ID;

        // Body-relative side -> world offset, resolved once for this rotation.
        // Row r of TOUCH_OFFSETS holds [frontC, frontR, rightC, rightR, ...].
        const off = TOUCH_OFFSETS[rotation];
        const fc = off[0], fr = off[1], rc = off[2], rr = off[3];
        const bc_ = off[4], br_ = off[5], lc = off[6], lr = off[7];

        let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
        let c0 = 0, c1 = 0, c2 = 0, c3 = 0;

        for (let i = 0; i < n; i++) {
            const cell = cells[i];
            const lcol = cell.loc_col, lrow = cell.loc_row;
            // Inline rotation: the same mapping BodyCell.rotatedCol/Row apply,
            // without two method calls per cell.
            let dc, dr;
            if (rotation === 0) { dc = lcol; dr = lrow; }
            else if (rotation === 1) { dc = -lrow; dr = lcol; }
            else if (rotation === 2) { dc = -lcol; dr = -lrow; }
            else { dc = lrow; dr = -lcol; }
            const bc = org.c + dc, br = org.r + dr;

            let tc, tr, id;

            tc = bc + fc; tr = br + fr;
            if (tc >= 0 && tr >= 0 && tc < cols && tr < rows) {
                id = ids[tr * cols + tc];
                if (id === empty_id || (cellObjs.get(tr * cols + tc) || EMPTY_CELL).owner !== org) {
                    s0 += VALENCE_BY_ID[id]; c0++;
                }
            }

            tc = bc + rc; tr = br + rr;
            if (tc >= 0 && tr >= 0 && tc < cols && tr < rows) {
                id = ids[tr * cols + tc];
                if (id === empty_id || (cellObjs.get(tr * cols + tc) || EMPTY_CELL).owner !== org) {
                    s1 += VALENCE_BY_ID[id]; c1++;
                }
            }

            tc = bc + bc_; tr = br + br_;
            if (tc >= 0 && tr >= 0 && tc < cols && tr < rows) {
                id = ids[tr * cols + tc];
                if (id === empty_id || (cellObjs.get(tr * cols + tc) || EMPTY_CELL).owner !== org) {
                    s2 += VALENCE_BY_ID[id]; c2++;
                }
            }

            tc = bc + lc; tr = br + lr;
            if (tc >= 0 && tr >= 0 && tc < cols && tr < rows) {
                id = ids[tr * cols + tc];
                if (id === empty_id || (cellObjs.get(tr * cols + tc) || EMPTY_CELL).owner !== org) {
                    s3 += VALENCE_BY_ID[id]; c3++;
                }
            }
        }

        v[TOUCH_BASE] = c0 > 0 ? s0 / c0 : 0;
        v[TOUCH_BASE + 1] = c1 > 0 ? s1 / c1 : 0;
        v[TOUCH_BASE + 2] = c2 > 0 ? s2 / c2 : 0;
        v[TOUCH_BASE + 3] = c3 > 0 ? s3 / c3 : 0;
    },
};

module.exports = SensoryVector;
