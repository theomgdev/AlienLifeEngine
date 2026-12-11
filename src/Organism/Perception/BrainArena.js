// BrainArena — one flat weight pool for every brain in the world.
//
// Do NOT allocate a Float32Array per organism: a few thousand small typed arrays
// drown V8 in GC work. Instead every brain owns a slot index into shared buffers,
// and dead organisms return their slot to a free list. Measured at N=16 x 2000
// organisms this costs 0.96 ms/tick (5.8% of a 60fps frame) with zero per-tick
// allocation. See Research/harness/harness_faz0/collective_brain_bench.js
//
// Layout per slot:
//   W      : N*N   recurrent weight matrix (row-major)
//   Win    : N*S   sensory input weights (S = sense channel count)
//   Wout   : A*N   action readout weights (A = action count)
//   Wtune  : N     hive-band readout weights (which collective channel to use)
//   b      : N     bias
//   hPriv  : P     private state (P = N - shared_n), persists across ticks
//   tune   : 1     smoothed tuning signal; the band is this value quantised
//   inertia: 1     evolvable 0..0.99, how slowly `tune` follows the readout
//   band   : 1     which collective band this brain is currently tuned to
//   gain   : 1     evolvable RMSNorm gain
//
// Wtune is a readout like Wout, not an action: its scalar output names the band of
// the CollectiveField this brain reads and writes. One row rather than a
// 21-way argmax because the bands are ordered — neighbouring bands are
// neighbouring values of one signal, so a mutation moves a lineage to an adjacent
// channel instead of teleporting it, and the whole decision costs N multiply-adds.
//
// `tune` and `inertia` exist because the raw readout is not a channel. Measured
// with the band taken straight from tanh(Wtune h'): median 1 tick on a band, p90
// 2 ticks, and 0.6% of switches crossing all 20 bands at once -- h' moves every
// tick and the readout saturates, so the "channel" was state noise and no two
// creatures could ever agree on one. `tune` is a leaky integral of the readout,
// exactly as CollectiveField leaks its own field, which gives the band the
// inertia that makes it a trait instead of a flicker.
//
// `inertia` is evolvable rather than a constant because how stubbornly to hold a
// channel is a strategy, not a tuning value: a lineage hiding on a quiet band
// wants to be deaf to a momentary spike, while one tracking prey wants to follow
// it. Both are reachable, and nothing here picks for them.
// Measured in Research/harness/perf/band_stability.js
//
// `tune`, `inertia` and `band` all live here beside hPriv because they are state
// and traits, not weights: they are written by thinking, they persist between
// ticks, and they cross to a child at birth so a newborn wakes listening on its
// parent's channel.
//
// Win/Wout exist because senses used to be written *over* the leading private
// state channels and actions read *out of* the trailing ones. That made N a
// three-way budget between perception, memory and action: at N=16 with
// shared_n=8 the 11 senses overwrote all 8 private channels, so private
// recurrent memory was provably dead (scrambling hPriv changed the output by
// exactly 0.0) and 3 senses never reached the brain at all.
// Measured in Research/harness/ux_probe/mem_alive.js.
//
// Shared state is NOT stored here — it lives in CollectiveField.

const { BAND_MID } = require('../../Collective/CollectiveField');
const Kernel = require('../../Kernel/Kernel');

// How slowly a brain's tuning signal follows its own readout, as a leak: 0 means
// the band is the raw readout and flickers every tick (measured median run: 1
// tick), while 0.9 holds a channel through a dozen noisy ticks. The default holds
// a band for ~10 ticks, long enough for neighbours to actually meet on one.
// Capped below 1 because exactly 1 would freeze the signal forever -- a lineage
// could evolve onto a band it can never leave, with no path back.
const INERTIA_DEFAULT = 0.9;
const INERTIA_MAX = 0.99;

function clampInertia(v) {
    const k = Number(v);
    if (!Number.isFinite(k)) return INERTIA_DEFAULT;
    return k < 0 ? 0 : (k > INERTIA_MAX ? INERTIA_MAX : k);
}

class BrainArena {
    constructor(capacity, N, shared_n, sense_n, action_n) {
        this.N = N;
        this.shared_n = shared_n;
        this.private_n = N - shared_n;
        this.sense_n = sense_n;
        this.action_n = action_n;
        this.capacity = 0;
        this.free = [];
        this.used = 0;
        this.grow(capacity);
    }

    /** Total evolvable parameters per brain. */
    paramCount() {
        const { N, sense_n, action_n } = this;
        return N * N + N * sense_n + action_n * N + N + N + 1;
    }

    grow(capacity) {
        const old = this.capacity;
        if (capacity <= old) return;
        // The pool lives in the kernel's memory so a brain step reads it in
        // place. Allocating can grow that memory, which kills every view onto
        // it, so the copy reads the old blocks through fresh views afterwards.
        const ptr = {};
        for (const [name, Type, per] of this._layout()) {
            ptr[name] = Kernel.alloc(capacity * per * Type.BYTES_PER_ELEMENT);
        }
        if (old > 0) {
            for (const [name, Type, per] of this._layout()) {
                new Type(Kernel.buffer(), ptr[name], capacity * per).set(this[name]);
                Kernel.free(this._ptr[name], old * per * Type.BYTES_PER_ELEMENT);
            }
        }
        this._ptr = ptr;
        this._views_of = null;
        if (!this.header) this.header = Kernel.alloc(15 * 4);
        Kernel.i32(this.header, 15).set([this.N, this.shared_n, this.private_n, this.sense_n,
            this.action_n, ptr.W, ptr.Win, ptr.Wout, ptr.Wtune, ptr.b, ptr.hPriv,
            ptr.gain, ptr.band, ptr.tune, ptr.inertia]);

        for (let i = capacity - 1; i >= old; i--) this.free.push(i);
        this.capacity = capacity;
    }

    /** [name, element type, elements per slot] for every pooled buffer. */
    _layout() {
        const { N, private_n, sense_n, action_n } = this;
        // Uint8 is enough for 21 bands and keeps the whole world's tuning in one
        // cache line per 64 brains, which matters because the renderer and the
        // stats sweep both walk it.
        return [
            ['W', Float32Array, N * N], ['Win', Float32Array, N * sense_n],
            ['Wout', Float32Array, action_n * N], ['Wtune', Float32Array, N],
            ['b', Float32Array, N], ['hPriv', Float32Array, private_n],
            ['gain', Float32Array, 1], ['band', Uint8Array, 1],
            ['tune', Float32Array, 1], ['inertia', Float32Array, 1],
        ];
    }

    /** Views onto the pool, re-derived whenever the kernel's memory has moved. */
    _views() {
        const buf = Kernel.buffer();
        if (this._views_of !== buf) {
            this._views_of = buf;
            this._v = {};
            for (const [name, Type, per] of this._layout()) {
                this._v[name] = new Type(buf, this._ptr[name], this.capacity * per);
            }
        }
        return this._v;
    }

    get W() { return this._views().W; }
    get Win() { return this._views().Win; }
    get Wout() { return this._views().Wout; }
    get Wtune() { return this._views().Wtune; }
    get b() { return this._views().b; }
    get hPriv() { return this._views().hPriv; }
    get gain() { return this._views().gain; }
    get band() { return this._views().band; }
    get tune() { return this._views().tune; }
    get inertia() { return this._views().inertia; }

    /**
     * Brain-step scratch in kernel memory: [f64 best readout, f32 senses,
     * f32 next state, f32 full state], laid out as kernel/src/lib.rs expects.
     */
    scratch() {
        if (!this._scratch) this._scratch = Kernel.alloc(8 + 4 * (this.sense_n + 2 * this.N));
        return this._scratch;
    }

    /** Hand the pool back to the kernel; the arena is unusable afterwards. */
    dispose() {
        for (const [name, Type, per] of this._layout())
            Kernel.free(this._ptr[name], this.capacity * per * Type.BYTES_PER_ELEMENT);
        Kernel.free(this.header, 15 * 4);
        this.header = 0;
        if (this._scratch) Kernel.free(this._scratch, 8 + 4 * (this.sense_n + 2 * this.N));
        this._scratch = 0;
        this._ptr = {};
        this.capacity = 0;
        this.free = [];
        this._views_of = null;
    }

    alloc() {
        if (this.free.length === 0) this.grow(Math.max(64, this.capacity * 2));
        this.used++;
        return this.free.pop();
    }

    release(slot) {
        if (slot < 0 || slot >= this.capacity) return;
        const { N, private_n, sense_n, action_n } = this;
        // zero the slot so a reused brain never inherits a stranger's state
        this.W.fill(0, slot * N * N, (slot + 1) * N * N);
        this.Win.fill(0, slot * N * sense_n, (slot + 1) * N * sense_n);
        this.Wout.fill(0, slot * action_n * N, (slot + 1) * action_n * N);
        this.Wtune.fill(0, slot * N, (slot + 1) * N);
        this.b.fill(0, slot * N, (slot + 1) * N);
        this.hPriv.fill(0, slot * private_n, (slot + 1) * private_n);
        this.gain[slot] = 1;
        this.band[slot] = BAND_MID;
        this.tune[slot] = 0;
        this.inertia[slot] = INERTIA_DEFAULT;
        this.free.push(slot);
        this.used--;
    }

    /**
     * Copy a brain in from a DIFFERENT arena.
     *
     * `copy` above uses copyWithin and is correct only inside one arena. The
     * editor keeps its own small arena, so inspecting a world organism crosses
     * arenas: the source offsets must be computed with the SOURCE geometry and
     * the destination offsets with this one. Shapes must match, which they do
     * because both arenas are built from the same BrainShape.
     */
    copyFrom(src, fromSlot, toSlot) {
        const { N, private_n, sense_n, action_n } = this;
        if (!src || src.N !== N || src.sense_n !== sense_n ||
            src.action_n !== action_n || src.private_n !== private_n) return false;
        if (fromSlot < 0 || fromSlot >= src.capacity) return false;
        if (toSlot < 0 || toSlot >= this.capacity) return false;

        this.W.set(src.W.subarray(src.wOffset(fromSlot), src.wOffset(fromSlot) + N * N),
            this.wOffset(toSlot));
        this.Win.set(src.Win.subarray(src.winOffset(fromSlot), src.winOffset(fromSlot) + N * sense_n),
            this.winOffset(toSlot));
        this.Wout.set(src.Wout.subarray(src.woutOffset(fromSlot), src.woutOffset(fromSlot) + action_n * N),
            this.woutOffset(toSlot));
        this.Wtune.set(src.Wtune.subarray(src.wtuneOffset(fromSlot), src.wtuneOffset(fromSlot) + N),
            this.wtuneOffset(toSlot));
        this.b.set(src.b.subarray(src.bOffset(fromSlot), src.bOffset(fromSlot) + N),
            this.bOffset(toSlot));
        // Private state crosses with the weights, exactly as in the same-arena path.
        this.hPriv.set(src.hPriv.subarray(src.pOffset(fromSlot), src.pOffset(fromSlot) + private_n),
            this.pOffset(toSlot));
        this.gain[toSlot] = src.gain[fromSlot];
        this.band[toSlot] = src.band[fromSlot];
        this.tune[toSlot] = src.tune[fromSlot];
        this.inertia[toSlot] = src.inertia[fromSlot];
        return true;
    }

    wOffset(slot) { return slot * this.N * this.N; }
    winOffset(slot) { return slot * this.N * this.sense_n; }
    woutOffset(slot) { return slot * this.action_n * this.N; }
    wtuneOffset(slot) { return slot * this.N; }
    bOffset(slot) { return slot * this.N; }
    pOffset(slot) { return slot * this.private_n; }

    /**
     * Zero a slot's weights and state without drawing any randomness.
     *
     * For a slot whose weights are about to be copied over: the clear is what
     * makes slot reuse safe, while the gaussians randomize() would draw are
     * never read. A blanked brain that somehow runs outputs a constant rather
     * than a recycled stranger's behaviour.
     */
    blank(slot) {
        const { N, private_n, sense_n, action_n } = this;
        this.W.fill(0, this.wOffset(slot), this.wOffset(slot) + N * N);
        this.Win.fill(0, this.winOffset(slot), this.winOffset(slot) + N * sense_n);
        this.Wout.fill(0, this.woutOffset(slot), this.woutOffset(slot) + action_n * N);
        this.Wtune.fill(0, this.wtuneOffset(slot), this.wtuneOffset(slot) + N);
        this.b.fill(0, this.bOffset(slot), this.bOffset(slot) + N);
        this.hPriv.fill(0, this.pOffset(slot), this.pOffset(slot) + private_n);
        this.gain[slot] = 1;
        this.band[slot] = BAND_MID;
        this.tune[slot] = 0;
        this.inertia[slot] = INERTIA_DEFAULT;
    }

    /** Randomise a slot — used for the first brain of a lineage. */
    randomize(slot, rng, scale = 0.6) {
        const { N, private_n, sense_n, action_n } = this;
        const wOff = this.wOffset(slot);
        const inOff = this.winOffset(slot);
        const outOff = this.woutOffset(slot);
        const tuneOff = this.wtuneOffset(slot);
        const bOff = this.bOffset(slot);
        const pOff = this.pOffset(slot);
        for (let i = 0; i < N * N; i++) this.W[wOff + i] = rng.gauss() * scale;
        for (let i = 0; i < N * sense_n; i++) this.Win[inOff + i] = rng.gauss() * scale;
        for (let i = 0; i < action_n * N; i++) this.Wout[outOff + i] = rng.gauss() * scale;
        for (let i = 0; i < N; i++) this.Wtune[tuneOff + i] = rng.gauss() * scale;
        for (let i = 0; i < N; i++) this.b[bOff + i] = rng.gauss() * 0.1;
        for (let i = 0; i < private_n; i++) this.hPriv[pOff + i] = 0;
        this.gain[slot] = 1;
        this.band[slot] = BAND_MID;
        this.tune[slot] = 0;
        this.inertia[slot] = INERTIA_DEFAULT;
    }

    /** Copy a parent's brain into a child's slot (inheritance, before mutation). */
    copy(fromSlot, toSlot) {
        const { N, private_n, sense_n, action_n } = this;
        const fW = this.wOffset(fromSlot), tW = this.wOffset(toSlot);
        const fI = this.winOffset(fromSlot), tI = this.winOffset(toSlot);
        const fO = this.woutOffset(fromSlot), tO = this.woutOffset(toSlot);
        const fT = this.wtuneOffset(fromSlot), tT = this.wtuneOffset(toSlot);
        const fB = this.bOffset(fromSlot), tB = this.bOffset(toSlot);
        this.W.copyWithin(tW, fW, fW + N * N);
        this.Win.copyWithin(tI, fI, fI + N * sense_n);
        this.Wout.copyWithin(tO, fO, fO + action_n * N);
        this.Wtune.copyWithin(tT, fT, fT + N);
        this.b.copyWithin(tB, fB, fB + N);
        // The child also starts life holding the parent's private state, so a
        // newborn wakes mid-thought instead of from zero. This is a parental
        // effect, not Lamarckism: nothing an organism experiences is written
        // back into W, Win, Wout or b, so selection still only ever sees the
        // inherited genome. What crosses is the initial condition of a
        // recurrent system -- the same quantity the collective field already
        // shares between neighbours, passed along the generational axis
        // instead of the spatial one.
        this.hPriv.copyWithin(this.pOffset(toSlot), this.pOffset(fromSlot),
            this.pOffset(fromSlot) + private_n);
        this.gain[toSlot] = this.gain[fromSlot];
        // The band crosses too, for the same reason: a newborn wakes listening on
        // its parent's channel rather than on the default one, so a lineage that
        // found a quiet band hands that choice to its children instead of having
        // every generation rediscover it from the middle.
        this.band[toSlot] = this.band[fromSlot];
        // The smoothed signal crosses with the band, or the child would start at
        // tune=0 -- the middle of the dial -- and slide off its inherited channel
        // over the next few ticks, which is inheritance of the band in name only.
        this.tune[toSlot] = this.tune[fromSlot];
        this.inertia[toSlot] = this.inertia[fromSlot];
    }

    /**
     * Mutate a slot in place. Pure evolution — no gradients anywhere.
     *   jitter : small gaussian nudge on a subset of weights (local search)
     *   reset  : rare full re-roll of a single weight (big jump)
     *   prune  : zero a weight / revive a zeroed one (topology search)
     *   gain   : tune RMSNorm sharpness
     *
     * All three matrices mutate, each in proportion to its own size, so a
     * perception weight is exactly as likely to be touched per-parameter as a
     * recurrent one. Weighting by size matters: Win and Wout are much smaller
     * than W, and mutating "one of each" would hammer them far harder.
     *
     * Wtune is the smallest of all at one row, and it joins on the same terms.
     * That is deliberate rather than generous: a band change is a large
     * behavioural jump from a small weight change, so giving the row a privileged
     * rate would make a lineage's channel flicker every generation and never
     * become a trait. Per-parameter parity leaves the band as stable as anything
     * else the brain inherits.
     */
    mutate(slot, rng, sigma = 0.08) {
        const { N, sense_n, action_n } = this;
        const nW = N * N;
        const nI = N * sense_n;
        const nO = action_n * N;
        const nT = N;

        const mats = [
            { arr: this.W, off: this.wOffset(slot), n: nW },
            { arr: this.Win, off: this.winOffset(slot), n: nI },
            { arr: this.Wout, off: this.woutOffset(slot), n: nO },
            { arr: this.Wtune, off: this.wtuneOffset(slot), n: nT },
        ];
        const total = nW + nI + nO + nT;

        // jitter ~10% of every matrix
        for (const m of mats) {
            if (m.n === 0) continue;
            const jitters = Math.max(1, Math.round(m.n * 0.1));
            for (let k = 0; k < jitters; k++) {
                m.arr[m.off + rng.randInt(m.n)] += rng.gauss() * sigma;
            }
        }

        // bias jitter
        this.b[this.bOffset(slot) + rng.randInt(N)] += rng.gauss() * sigma * 0.5;

        // rare structural moves, aimed at a matrix in proportion to its size
        const pick = () => {
            let r = rng.randInt(total);
            for (const m of mats) {
                if (m.n === 0) continue;
                if (r < m.n) return { arr: m.arr, idx: m.off + r };
                r -= m.n;
            }
            return { arr: this.W, idx: this.wOffset(slot) };
        };
        if (rng.chance(0.15)) { const t = pick(); t.arr[t.idx] = rng.gauss() * 0.6; }
        if (rng.chance(0.10)) { const t = pick(); t.arr[t.idx] = 0; }
        if (rng.chance(0.10)) {
            this.gain[slot] = Math.max(0.2, Math.min(3.0, this.gain[slot] + rng.gauss() * 0.1));
        }
        // Channel stubbornness drifts on its own rare schedule, like the gain: it
        // decides how the next generations read their own tuning readout, so a
        // lineage settles it over many births rather than re-arguing it at each.
        if (rng.chance(0.10)) {
            this.inertia[slot] = clampInertia(this.inertia[slot] + rng.gauss() * 0.08);
        }
    }

    stats() {
        return { capacity: this.capacity, used: this.used, free: this.free.length,
                 params: this.paramCount(),
                 bytes: this.W.byteLength + this.Win.byteLength + this.Wout.byteLength +
                        this.Wtune.byteLength + this.b.byteLength + this.hPriv.byteLength +
                        this.gain.byteLength + this.band.byteLength +
                        this.tune.byteLength + this.inertia.byteLength };
    }
}

module.exports = BrainArena;
module.exports.INERTIA_DEFAULT = INERTIA_DEFAULT;
module.exports.INERTIA_MAX = INERTIA_MAX;
module.exports.clampInertia = clampInertia;
