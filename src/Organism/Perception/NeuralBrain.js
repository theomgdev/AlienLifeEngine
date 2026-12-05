// NeuralBrain — an Elman-style recurrent brain whose state vector is part private
// and part shared with every other thinking organism through the CollectiveField.
//
// Replaces the original lookup-table Brain. That table had 8 free variables x 3
// choices = 3^8 = 6561 possible brains, and its default (chase food, flee killers)
// was already the global optimum — so brain evolution was dead on arrival.
//
//   h  = [ shared (from the field) | private (persists in the arena) ]
//   h' = tanh( RMSNorm(W h + Win s + b) * gain )
//   a  = Wout h'                     -> argmax picks the action
//   t  = inertia * t + (1-inertia) * tanh(Wtune h')   -> rounded to a band
//   private part -> written back to the arena
//   shared part  -> contributed back to the organism's band of the local field
//
// The tuning readout `t` is what makes the hive mind a choice. It names one of 21
// bands of the collective field, and the brain reads and writes only that band —
// so a lineage can tune away from a noisy channel, or onto a neighbour's. The
// value is updated BEFORE the shared slice goes in, so the band a brain writes to
// is the band it just decided on, and the next tick reads from there.
//
// `t` is a leaky integral rather than the raw readout, because h' changes every
// tick: taken directly, the band's measured median life was ONE tick, which is
// noise wearing a channel's name. The leak rate is the lineage's own evolved
// inertia, so holding a channel against a momentary spike is a strategy the world
// can discover rather than a constant chosen here.
// Measured in Research/harness/perf/band_stability.js
//
// Senses enter through their own matrix Win and actions leave through Wout. They
// used to share h directly — senses overwriting the leading private channels and
// actions being read off the trailing ones — which made N a three-way budget
// between perception, memory and action. At N=16 with a 0.5 shared fraction that
// left zero surviving memory channels (scrambling the stored state changed the
// output by exactly 0.0) and silently dropped 3 of the 11 senses. Now every
// channel of h is memory, and all senses always arrive.
// Measured in Research/harness/ux_probe/mem_alive.js
//
// RMSNorm per timestep is not optional. Mutation has no upper bound on |W|, so
// evolution inflates weights over generations; measured saturation of tanh at
// weight scale 8.0 was 89.0% without norm vs 0.3% with it, and healthy weight
// scales went from 3/6 to 6/6. Cost is nil (measured slightly faster, since the
// normalised values keep tanh in its cheap range).
// See Research/harness/harness_faz0/rmsnorm_ablation.js
//
// Everything here is evolved. No gradients, no reward signal, no backprop.

const Hyperparams = require('../../Hyperparameters');
const { ACTIONS, brainSigmaFor } = require('./BrainShape');

// What think() tells the organism it wants. Returned instead of a bare boolean
// because a brain can now ask for things that are not "I turned": standing still
// and backing up are decisions, and the caller must be able to tell them from
// indecision — otherwise the fallback logic would rotate a creature that
// deliberately chose to hold position.
const INTENT_NONE    = 0;   // no strong opinion; carry on
const INTENT_TURNED  = 1;   // picked a new heading
const INTENT_HALT    = 2;   // stay put this tick
const INTENT_REVERSE = 3;   // move against the current heading
const INTENT_TURN_L  = 4;   // rotate the body one step left
const INTENT_TURN_R  = 5;   // rotate the body one step right

const RNG = require('../../Utils/RNG');
const Directions = require('../Directions');
const { bandForHeld, BAND_MID, BANDS } = require('../../Collective/CollectiveField');
// BrainArena owns the inertia bounds because it owns the array they live in.
// Acyclic: BrainArena requires only CollectiveField, never this file.
const { INERTIA_DEFAULT, clampInertia } = require('./BrainArena');

const EPS = 1e-8;

// Scratch buffers shared by every brain — only one brain runs at a time, so these
// never need to be per-instance. Keeps per-tick allocation at exactly zero.
let _hFull = null;
let _hNext = null;
let _shared = null;
let _scratchN = 0;

function ensureScratch(N) {
    if (_scratchN >= N && _hFull) return;
    _hFull = new Float32Array(N);
    _hNext = new Float32Array(N);
    _shared = new Float32Array(N);
    _scratchN = N;
}

class NeuralBrain {
    constructor(owner) {
        this.owner = owner;
        this.arena = null;      // assigned on attach
        this.slot = -1;
        this.field = null;
        // sensory vector is filled by SensoryVector before each decide()
        this.sense = null;
        this.last_output = 0;
    }

    /**
     * Attach to the world's arena + collective field, taking a fresh slot.
     *
     * `randomize_weights` exists because a newborn with a parent has every weight
     * overwritten by copy() immediately afterwards, so drawing N*N + N*sense +
     * action*N + N gaussians for it is work nothing ever reads. The slot's state
     * still has to be cleared — a recycled slot carries the previous occupant's
     * weights, and skipping the clear would make a child inherit a stranger's
     * mind if the copy never comes.
     */
    attach(arena, field, randomize_weights = true) {
        this.arena = arena;
        this.field = field;
        if (this.slot < 0) {
            this.slot = arena.alloc();
            if (randomize_weights) {
                arena.randomize(this.slot, RNG, Hyperparams.brainInitScale);
            } else {
                arena.blank(this.slot);
            }
        }
        return this;
    }

    detach() {
        if (this.arena && this.slot >= 0) {
            this.arena.release(this.slot);
            this.slot = -1;
        }
    }

    /**
     * Take on the structure of another brain.
     *
     * The parent can live in a DIFFERENT arena than this brain: the editor keeps
     * its own small arena, so inspecting a world organism copies across arenas.
     * Reading the parent's slot index out of this arena is what produced the
     * "RMSNorm gain: NaN" in the editor — slot 150 does not exist in a 4-slot
     * arena, the read returned undefined, and storing undefined into a
     * Float32Array yields NaN. The weights shown were whatever happened to sit
     * at the wrong offsets, so the panel was not describing that organism at all.
     */
    copy(parentBrain) {
        if (!parentBrain || !parentBrain.arena || parentBrain.slot < 0) return false;
        if (!this.arena) this.arena = parentBrain.arena;
        if (!this.field) this.field = parentBrain.field;
        if (this.slot < 0) this.slot = this.arena.alloc();
        if (this.arena === parentBrain.arena) {
            this.arena.copy(parentBrain.slot, this.slot);
            return true;
        }
        // copyFrom refuses a shape it cannot represent. Returning that refusal
        // is what lets a caller notice: a silently refused copy leaves a blanked
        // brain that reads as a real one with every weight at zero.
        return this.arena.copyFrom(parentBrain.arena, parentBrain.slot, this.slot);
    }

    /**
     * Mutate the weights.
     *
     * With evolved rates the strength comes from this organism's own mutation
     * rate, scaled by its lineage's inherited coupling ratio, so the trait that
     * governs how much its body changes governs its mind too -- but how tightly
     * is itself up for evolution. The child's values are read, not the parent's:
     * both drift at birth before this runs, so a lineage stepping either one
     * down fine-tunes from that generation onward rather than one behind.
     */
    mutate() {
        if (!this.arena || this.slot < 0) return;
        const sigma = Hyperparams.useGlobalMutability
            ? Hyperparams.brainMutationSigma
            : brainSigmaFor(this.owner ? this.owner.mutability : 0,
                this.owner ? this.owner.brain_coupling : 1);
        this.arena.mutate(this.slot, RNG, sigma);
    }

    /**
     * One forward step. Returns true if the brain actively steered this tick.
     *
     * @param {Float32Array} senses  normalised sensory channels (see SensoryVector)
     */
    think(senses) {
        const arena = this.arena;
        if (!arena || this.slot < 0) return false;

        const N = arena.N;
        const shared_n = arena.shared_n;
        const private_n = arena.private_n;
        const sense_n = arena.sense_n;
        const action_n = arena.action_n;
        ensureScratch(N);

        const W = arena.W, Win = arena.Win, Wout = arena.Wout, Wtune = arena.Wtune;
        const b = arena.b, hPriv = arena.hPriv;
        const wOff = arena.wOffset(this.slot);
        const inOff = arena.winOffset(this.slot);
        const outOff = arena.woutOffset(this.slot);
        const tuneOff = arena.wtuneOffset(this.slot);
        const bOff = arena.bOffset(this.slot);
        const pOff = arena.pOffset(this.slot);
        const gain = arena.gain[this.slot];

        const org = this.owner;

        // --- assemble h = [shared | private] ---------------------------------
        // Every channel of h is state. Senses no longer overwrite any of it, and
        // actions are no longer read out of it: both go through their own weight
        // matrices, so N is a pure memory budget.
        //
        // The shared half arrives from the band this brain was tuned to last tick,
        // which is also the band it broadcast on, so a mind hears what it said and
        // what anyone else on that channel said -- and nothing at all from the
        // channels it is not listening to.
        if (this.field) {
            this.field.read(org.c, org.r, arena.band[this.slot], _shared);
            for (let i = 0; i < shared_n; i++) _hFull[i] = _shared[i];
        } else {
            for (let i = 0; i < shared_n; i++) _hFull[i] = 0;
        }
        for (let i = 0; i < private_n; i++) _hFull[shared_n + i] = hPriv[pOff + i];

        // --- h' = tanh(RMSNorm(W h + Win s + b) * gain) -----------------------
        let ms = 0;
        for (let r = 0; r < N; r++) {
            let sum = b[bOff + r];
            const rowOff = wOff + r * N;
            for (let c = 0; c < N; c++) sum += W[rowOff + c] * _hFull[c];
            if (senses && sense_n > 0) {
                const sRowOff = inOff + r * sense_n;
                const lim = senses.length < sense_n ? senses.length : sense_n;
                for (let c = 0; c < lim; c++) sum += Win[sRowOff + c] * senses[c];
            }
            _hNext[r] = sum;
            ms += sum * sum;
        }
        const inv = gain / Math.sqrt(ms / N + EPS);
        for (let r = 0; r < N; r++) _hNext[r] = Math.tanh(_hNext[r] * inv);

        // --- write back -------------------------------------------------------
        for (let i = 0; i < private_n; i++) hPriv[pOff + i] = _hNext[shared_n + i];
        if (this.field) {
            // Retune first, then broadcast: the band is a decision taken from this
            // tick's state, so the deposit belongs on the newly chosen channel. A
            // creature that has just decided to leave a noisy band should not shout
            // into it one last time.
            //
            // The readout is leaked into a held signal rather than used directly.
            // h' moves every tick, so the raw readout gave a band with a measured
            // median life of ONE tick -- noise, not a channel, and nothing can
            // coordinate on it. The leak is this lineage's own evolved inertia, so
            // how stubbornly to hold a channel is itself under selection.
            //
            // Smoothing alone was still not enough: a signal parked on a band
            // boundary dithers across it every tick however slowly it moves. The
            // band therefore comes from bandForHeld, which keeps the current band
            // until the signal has genuinely left it.
            let tune = 0;
            for (let c = 0; c < N; c++) tune += Wtune[tuneOff + c] * _hNext[c];
            const k = arena.inertia[this.slot];
            const held = k * arena.tune[this.slot] + (1 - k) * Math.tanh(tune);
            arena.tune[this.slot] = held;
            arena.band[this.slot] = bandForHeld(held, arena.band[this.slot]);
            for (let i = 0; i < shared_n; i++) _shared[i] = _hNext[i];
            this.field.write(org.c, org.r, arena.band[this.slot], _shared);
        }

        // --- action readout: a = Wout h' --------------------------------------
        // The whole of h' feeds every action, so memory and perception both reach
        // the decision. Channels: 0-3 headings, 4 hold, 5 halt, 6 reverse, 7-8 body turns.
        let best = -Infinity, bestIdx = -1;
        for (let a = 0; a < action_n; a++) {
            let sum = 0;
            const rowOff = outOff + a * N;
            for (let c = 0; c < N; c++) sum += Wout[rowOff + c] * _hNext[c];
            if (sum > best) { best = sum; bestIdx = a; }
        }
        this.last_output = best;
        this.last_action = bestIdx;

        // Below threshold the brain has no strong opinion: carry on as before.
        if (best < Hyperparams.brainActionThreshold) return INTENT_NONE;

        switch (bestIdx) {
            case ACTIONS.HALT:
                return INTENT_HALT;
            case ACTIONS.REVERSE:
                return INTENT_REVERSE;
            case ACTIONS.TURN_L:
                return INTENT_TURN_L;
            case ACTIONS.TURN_R:
                return INTENT_TURN_R;
            case ACTIONS.HOLD:
                return INTENT_NONE;
            default:
                org.changeDirection(bestIdx);   // 0..3 map onto Directions.up..left
                return INTENT_TURNED;
        }
    }

    /** Snapshot of live activations, for the brain inspector UI. */
    inspect() {
        const arena = this.arena;
        if (!arena || this.slot < 0) return null;
        const N = arena.N, shared_n = arena.shared_n, private_n = arena.private_n;
        const band = arena.band[this.slot];
        const sharedVals = new Float32Array(shared_n);
        if (this.field) this.field.read(this.owner.c, this.owner.r, band, sharedVals);
        const pOff = arena.pOffset(this.slot);
        const weights = Array.from(
            arena.W.subarray(arena.wOffset(this.slot), arena.wOffset(this.slot) + N * N));
        // A blank slot is a brain that was never randomised or whose inheritance
        // was refused. It is indistinguishable from a real brain in every other
        // field, so the viewer is told rather than left to draw an empty grid.
        const blank = weights.every((w) => w === 0);
        return {
            N, shared_n, private_n,
            sense_n: arena.sense_n,
            action_n: arena.action_n,
            params: arena.paramCount(),
            shared: Array.from(sharedVals),
            private: Array.from(arena.hPriv.subarray(pOff, pOff + private_n)),
            weights,
            blank,
            gain: arena.gain[this.slot],
            band,
            bands: BANDS,
            // The held signal, not the band's nominal centre: it says how close
            // the creature is to crossing into the next channel, which is the
            // thing a band number alone cannot show.
            tuning: arena.tune[this.slot],
            inertia: arena.inertia[this.slot],
        };
    }

    serialize() {
        const arena = this.arena;
        if (!arena || this.slot < 0) return null;
        const N = arena.N;
        const sense_n = arena.sense_n, action_n = arena.action_n;
        return {
            type: 'neural',
            N,
            shared_n: arena.shared_n,
            sense_n,
            action_n,
            gain: arena.gain[this.slot],
            band: arena.band[this.slot],
            tune: arena.tune[this.slot],
            inertia: arena.inertia[this.slot],
            W: Array.from(arena.W.subarray(arena.wOffset(this.slot), arena.wOffset(this.slot) + N * N)),
            Win: Array.from(arena.Win.subarray(arena.winOffset(this.slot), arena.winOffset(this.slot) + N * sense_n)),
            Wout: Array.from(arena.Wout.subarray(arena.woutOffset(this.slot), arena.woutOffset(this.slot) + action_n * N)),
            Wtune: Array.from(arena.Wtune.subarray(arena.wtuneOffset(this.slot), arena.wtuneOffset(this.slot) + N)),
            b: Array.from(arena.b.subarray(arena.bOffset(this.slot), arena.bOffset(this.slot) + N)),
        };
    }

    loadRaw(raw) {
        if (!raw || !this.arena) return;
        if (this.slot < 0) this.slot = this.arena.alloc();
        const arena = this.arena;
        const N = arena.N;
        const sense_n = arena.sense_n, action_n = arena.action_n;

        // A saved brain may have been built at a different N, sense count or
        // action count. Copy row by row where the shapes overlap and leave the
        // rest at whatever the slot already holds, rather than copying a flat
        // run that would smear one row's weights across the next.
        const rawN = raw.N || N;
        const rawS = raw.sense_n || 0;
        const rawA = raw.action_n || 0;

        const wOff = arena.wOffset(this.slot);
        if (raw.W) {
            const rows = Math.min(N, rawN), cols = Math.min(N, rawN);
            for (let r = 0; r < rows; r++)
                for (let c = 0; c < cols; c++)
                    arena.W[wOff + r * N + c] = raw.W[r * rawN + c];
        }

        if (raw.Win && sense_n > 0 && rawS > 0) {
            const inOff = arena.winOffset(this.slot);
            const rows = Math.min(N, rawN), cols = Math.min(sense_n, rawS);
            for (let r = 0; r < rows; r++)
                for (let c = 0; c < cols; c++)
                    arena.Win[inOff + r * sense_n + c] = raw.Win[r * rawS + c];
        }

        if (raw.Wout && action_n > 0 && rawA > 0) {
            const outOff = arena.woutOffset(this.slot);
            const rows = Math.min(action_n, rawA), cols = Math.min(N, rawN);
            for (let r = 0; r < rows; r++)
                for (let c = 0; c < cols; c++)
                    arena.Wout[outOff + r * N + c] = raw.Wout[r * rawN + c];
        }

        const bOff = arena.bOffset(this.slot);
        const nB = Math.min(N, raw.b ? raw.b.length : 0);
        for (let i = 0; i < nB; i++) arena.b[bOff + i] = raw.b[i];

        // A pre-band save has no tuning row, and the slot it is loading into was
        // randomised by attach(). Leaving it would give every creature in an old
        // world a random channel while that world's single saved field sits on the
        // middle band -- the hive would come back broken. Zeroed, the readout is
        // silent, so the whole population loads onto the middle band where its
        // field is, and evolution moves it from there.
        const tuneOff = arena.wtuneOffset(this.slot);
        if (raw.Wtune) {
            const nT = Math.min(N, raw.Wtune.length);
            for (let i = 0; i < nT; i++) arena.Wtune[tuneOff + i] = raw.Wtune[i];
            for (let i = nT; i < N; i++) arena.Wtune[tuneOff + i] = 0;
        } else {
            arena.Wtune.fill(0, tuneOff, tuneOff + N);
        }
        arena.band[this.slot] = raw.band !== undefined
            && raw.band >= 0 && raw.band < BANDS ? raw.band | 0 : BAND_MID;
        // The held signal has to arrive with the band or the creature slides off
        // its own channel within a few ticks of the world loading. A pre-band save
        // has neither, and zero is the middle band -- consistent with where that
        // save's single field lands.
        arena.tune[this.slot] = Number.isFinite(raw.tune) ? raw.tune : 0;
        arena.inertia[this.slot] = clampInertia(
            raw.inertia !== undefined ? raw.inertia : INERTIA_DEFAULT);

        arena.gain[this.slot] = raw.gain !== undefined ? raw.gain : 1;
    }
}

module.exports = NeuralBrain;
module.exports.INTENT_NONE = INTENT_NONE;
module.exports.INTENT_TURNED = INTENT_TURNED;
module.exports.INTENT_HALT = INTENT_HALT;
module.exports.INTENT_REVERSE = INTENT_REVERSE;
module.exports.INTENT_TURN_L = INTENT_TURN_L;
module.exports.INTENT_TURN_R = INTENT_TURN_R;
