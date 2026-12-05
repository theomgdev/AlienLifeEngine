// CollectiveField — the shared substrate of the hive mind.
//
// THE CORE IDEA OF AlienLifeEngine
// ---------------------------------
// Every sighted organism carries an NxN recurrent brain whose state
// vector h is split: the first `shared_n` channels (half by default) are NOT private.
// They are read from, and written back into, a coarse spatial field laid over the
// world grid. So half of every mind lives outside the body, in a substrate that
// its neighbours also think with.
//
// Crucially the WEIGHTS are not shared, only the STATE. Each organism interprets the
// collective channels through its own evolved matrix, so there is no common language —
// there is a common *substrate*, and what it means is evolved separately in every
// lineage. That is the alien part: in nature neurons cannot cross the skull.
//
// WHY LOCAL AND NOT GLOBAL
// ------------------------
// A single global mean was measured and it collapses at scale: the shared slice's
// temporal std fell 0.0238 (pop 50) -> 0.0036 (pop 5000), i.e. 1/pop averaging turns
// the collective into a dead constant. Scoping the pool to tiles keeps it alive at
// every population (~20x more signal, measured) at +0.2% cost, and has two bonuses:
//   - it is biologically honest (pheromone / quorum sensing are local)
//   - it is RENDERABLE: regional cultures appear as colour patches on the map
// See Research/harness/harness_faz0/local_vs_global_collective.js
//
// Update rule per band, per tile, per channel:
//   field = leak * field + (1 - leak) * mean(contributions this tick)
// The leak gives the collective memory: a region's "mood" persists across ticks
// instead of being a per-tick average.

// ORGANISM-CENTRED AND CIRCULAR
// -----------------------------
// The field is stored on a tile grid for speed, but organisms do not snap to a tile.
// Each one reads and writes through a circular kernel centred on its own body, with
// influence falling smoothly to zero at `radius` grid cells. A mind's reach is a
// disc around itself, not the square cell it happens to stand in. Two consequences:
//   - no artificial square boundaries: an organism one step away shares almost the
//     same collective state instead of flipping to a different tile's value
//   - the rendered field becomes organic blobs around populations, not a chessboard
// Kernel offsets and weights are precomputed per resize, so a read or write is a
// flat walk over a small offset table with no allocation.

// BANDS — THE SUBSTRATE IS TUNED, NOT GIVEN
// -----------------------------------------
// The field is not one shared space but BANDS of them, and every organism picks
// which one it lives on each tick, from its own brain's tuning output. It reads and
// writes that band alone, so two lineages standing in the same place can be
// entirely deaf to each other, or can deliberately share.
//
// That turns the collective from a fact of life into a decision. A lineage can
// retreat onto a quiet band to escape a crowded one, a species can converge on a
// channel its competitors never read, a predator can tune to the band its prey
// broadcasts on. None of that is implemented as behaviour — all of it is reachable
// by mutating one row of weights.
//
// The band is quantised, and that is what makes it heritable. A continuous tuning
// value would drift with every weight nudge and never settle anywhere; rounding to
// a band makes each one a basin, so a lineage's channel survives mutation until the
// drift is large enough to cross a boundary. The discreteness is the stability.
//
// A band costs nothing until something writes to it: planes are allocated lazily
// and each carries its own live-tile list, so commit() stays proportional to the
// state that exists rather than to BANDS * tiles.

const BANDS = 21;        // -1.0, -0.9, ... 0.9, 1.0
const BAND_MID = 10;     // where a zero tuning signal lands

/**
 * Tuning signal in [-1, 1] -> band index 0..BANDS-1.
 * -1 is band 0, -0.9 band 1, and so on up to +1 at band 20.
 * NaN lands on the middle band rather than propagating: a brain that has blown up
 * should sit somewhere harmless instead of indexing the plane array out of range.
 */
function bandFor(v) {
    if (v !== v) return BAND_MID;
    const b = Math.round((v + 1) * 10);
    if (b < 0) return 0;
    return b > BANDS - 1 ? BANDS - 1 : b;
}

// Half the width of one band: the distance from a band's centre to its boundary.
const BAND_HALF = 0.05;

/**
 * How far past a boundary the signal must go before the band actually changes.
 *
 * Quantising a slowly-moving signal is not enough on its own. A creature whose
 * signal parks ON a boundary flips between two adjacent bands every tick, which
 * measured as a median band life of 1-2 ticks however hard the signal is
 * smoothed, with 83% of switches single-band -- the signature of boundary dither
 * rather than of a creature deciding anything. The dead zone makes each band a
 * basin with walls: entering costs nothing, leaving costs a real move.
 *
 * One half-band is not a tuned value, it is the only self-consistent one. The
 * threshold becomes `drift > BAND_HALF + BAND_HALF`, i.e. exactly the distance
 * to the NEXT band's centre: a band changes when the signal has arrived at its
 * neighbour. Anything larger would demand the signal push PAST that centre to
 * leave, so the adjacent band stops being a place a creature can settle and
 * every move overshoots into a further one -- the dial would keep 21 positions
 * while losing the ability to step between them.
 *
 * Measured consequence on a live world: median band life 1 -> 3 ticks, mean 5.3
 * -> 10.6, switch rate per thinker-tick 0.18 -> 0.09, with all 21 bands still
 * reached and only 8% of creatures never moving.
 * Measured in Research/harness/perf/band_hysteresis_sweep.js
 */
const BAND_HYSTERESIS = BAND_HALF;

/**
 * The band a brain should be on, given its signal and the band it is already on.
 *
 * Returns `current` unless the signal has left it by more than the dead zone, so
 * a channel is sticky by construction rather than by how smooth the signal
 * happens to be.
 */
function bandForHeld(v, current) {
    const want = bandFor(v);
    if (want === current) return want;
    if (!(current >= 0 && current < BANDS)) return want;
    const centre = (current - BAND_MID) / 10;
    const drift = v > centre ? v - centre : centre - v;
    return drift > BAND_HALF + BAND_HYSTERESIS ? want : current;
}

class CollectiveField {
    /**
     * @param {number} cols        world grid columns
     * @param {number} rows        world grid rows
     * @param {number} tile_size   grid cells per storage tile (field resolution)
     * @param {number} channels    shared channel count (= shared_n of the brain)
     * @param {number} leak        0..1, how much of the previous value is kept
     * @param {number} radius      influence radius in GRID CELLS (the disc size)
     */
    constructor(cols, rows, tile_size, channels, leak = 0.85, radius = 18) {
        this.leak = leak;
        this.radius = radius;
        this.resize(cols, rows, tile_size, channels);
    }

    resize(cols, rows, tile_size, channels = this.channels, radius = this.radius) {
        this.cols = cols;
        this.rows = rows;
        this.tile_size = Math.max(1, tile_size | 0);
        this.channels = channels;
        this.radius = Math.max(this.tile_size, radius | 0);
        this.tile_cols = Math.max(1, Math.ceil(cols / this.tile_size));
        this.tile_rows = Math.max(1, Math.ceil(rows / this.tile_size));
        this.tiles = this.tile_cols * this.tile_rows;

        // One plane per band, null until something broadcasts there. Holding all 21
        // eagerly would be 21x the memory of the single field it replaces, on a
        // world that typically uses a handful; an unused band costs a null check.
        this.planes = new Array(BANDS).fill(null);

        this._buildKernel();
    }

    /** The storage for one band, allocated on first write. */
    _plane(band) {
        let p = this.planes[band];
        if (p) return p;
        const n = this.tiles * this.channels;
        p = {
            field: new Float32Array(n),            // current collective state
            accum: new Float32Array(n),            // weighted contributions this tick
            weight: new Float32Array(this.tiles),  // weight sum per tile this tick
            // Mean absolute activity per tile, maintained by commit(). The overlay
            // wants it for every tile every frame, and commit() already walks
            // exactly these values, so keeping it there makes the read free.
            inten: new Float32Array(this.tiles),
            // Tiles that hold state or were written this tick. commit() walks this
            // list instead of the whole grid: on a large world most tiles are empty
            // and decaying an exact zero toward zero is work with no result. A tile
            // enters on write() and leaves once it has faded to nothing.
            live: new Int32Array(this.tiles),
            isLive: new Uint8Array(this.tiles),
            liveCount: 0,
        };
        this.planes[band] = p;
        return p;
    }

    /** Mark a tile as holding state, so commit() keeps visiting it. */
    _touch(p, t) {
        if (p.isLive[t]) return;
        p.isLive[t] = 1;
        p.live[p.liveCount++] = t;
    }

    /**
     * Precompute the circular kernel: tile offsets within `radius` grid cells of a
     * centre, each with a smooth falloff weight. Computing this once turns every
     * read and write into a short loop over a flat table.
     */
    _buildKernel() {
        const rTiles = Math.max(1, Math.round(this.radius / this.tile_size));
        const dx = [], dy = [], w = [];
        for (let ty = -rTiles; ty <= rTiles; ty++) {
            for (let tx = -rTiles; tx <= rTiles; tx++) {
                const d = Math.sqrt(tx * tx + ty * ty);
                if (d > rTiles + 0.0001) continue;          // outside the disc
                // cosine window: 1 at the centre, 0 at the rim
                const weight = 0.5 * (1 + Math.cos(Math.PI * (d / (rTiles + 0.0001))));
                if (weight <= 0.0001) continue;
                dx.push(tx); dy.push(ty); w.push(weight);
            }
        }
        this._kdx = Int32Array.from(dx);
        this._kdy = Int32Array.from(dy);
        this._kw = Float32Array.from(w);
        this._kn = w.length;
        this.kernel_tiles = w.length;
    }

    /** Drop every band's state. A dropped plane reallocates on its next write. */
    clear() {
        this.planes = new Array(BANDS).fill(null);
    }

    tileIndex(col, row) {
        let tx = (col / this.tile_size) | 0;
        let ty = (row / this.tile_size) | 0;
        if (tx < 0) tx = 0; else if (tx >= this.tile_cols) tx = this.tile_cols - 1;
        if (ty < 0) ty = 0; else if (ty >= this.tile_rows) ty = this.tile_rows - 1;
        return ty * this.tile_cols + tx;
    }

    /**
     * Read the collective state on `band` in the disc around a world position,
     * distance weighted, into `out[0..channels)`.
     *
     * A band nobody broadcasts on reads as silence and allocates nothing: tuning
     * away from the crowd is the cheapest move an organism has, which is what lets
     * it be an escape from noise rather than a cost.
     */
    read(col, row, band, out) {
        const channels = this.channels;
        const p = this.planes[band];
        if (p === null || p === undefined) {
            for (let i = 0; i < channels; i++) out[i] = 0;
            return;
        }
        const { tile_cols, tile_rows, _kdx, _kdy, _kw, _kn } = this;
        const field = p.field;
        const cx = (col / this.tile_size) | 0;
        const cy = (row / this.tile_size) | 0;
        for (let i = 0; i < channels; i++) out[i] = 0;
        let wsum = 0;
        for (let k = 0; k < _kn; k++) {
            const tx = cx + _kdx[k];
            if (tx < 0 || tx >= tile_cols) continue;
            const ty = cy + _kdy[k];
            if (ty < 0 || ty >= tile_rows) continue;
            const wk = _kw[k];
            const base = (ty * tile_cols + tx) * channels;
            for (let i = 0; i < channels; i++) out[i] += field[base + i] * wk;
            wsum += wk;
        }
        if (wsum > 0) {
            const inv = 1 / wsum;
            for (let i = 0; i < channels; i++) out[i] *= inv;
        }
    }

    /**
     * Deposit this organism's post-step shared channels into the disc around it on
     * `band`, distance weighted. Averaged at commit() against every other
     * contributor that tuned to the same band.
     */
    write(col, row, band, values) {
        const channels = this.channels;
        if (channels === 0) return;
        const p = this._plane(band);
        const { tile_cols, tile_rows, _kdx, _kdy, _kw, _kn } = this;
        const accum = p.accum, weight = p.weight;
        const cx = (col / this.tile_size) | 0;
        const cy = (row / this.tile_size) | 0;
        for (let k = 0; k < _kn; k++) {
            const tx = cx + _kdx[k];
            if (tx < 0 || tx >= tile_cols) continue;
            const ty = cy + _kdy[k];
            if (ty < 0 || ty >= tile_rows) continue;
            const wk = _kw[k];
            const t = ty * tile_cols + tx;
            const base = t * channels;
            for (let i = 0; i < channels; i++) accum[base + i] += values[i] * wk;
            weight[t] += wk;
            this._touch(p, t);
        }
    }

    /**
     * Fold this tick's contributions into every band. Call once per world tick,
     * after every thinking organism has run.
     */
    commit() {
        const channels = this.channels;
        const keep = this.leak;
        const take = 1 - keep;
        // A quiet region should fade fast: at leak=0.85 a tile nothing thinks in any
        // more would hold a visible ghost for hundreds of ticks, which reads on
        // screen as a culture outliving its thinkers. Decay harder when empty.
        const emptyKeep = keep * keep * keep;
        const invCh = channels > 0 ? 1 / channels : 0;

        for (let band = 0; band < BANDS; band++) {
            const p = this.planes[band];
            if (p === null || p.liveCount === 0) continue;
            const field = p.field, accum = p.accum, weight = p.weight,
                  inten = p.inten, live = p.live, isLive = p.isLive;
            let write = 0;
            for (let idx = 0; idx < p.liveCount; idx++) {
                const t = live[idx];
                const w = weight[t];
                const base = t * channels;
                let alive = false;
                let mag = 0;
                if (w <= 0) {
                    for (let i = 0; i < channels; i++) {
                        const v = field[base + i] * emptyKeep;
                        if (v > -1e-4 && v < 1e-4) {
                            field[base + i] = 0;
                        } else {
                            field[base + i] = v;
                            // Read back rather than using `v`: the store rounds to
                            // float32, and the cached intensity has to describe
                            // what the field holds, not the double on the way in.
                            const s = field[base + i];
                            mag += s < 0 ? -s : s;
                            alive = true;
                        }
                    }
                } else {
                    const invw = 1 / w;
                    for (let i = 0; i < channels; i++) {
                        const j = base + i;
                        field[j] = keep * field[j] + take * (accum[j] * invw);
                        const s = field[j];
                        mag += s < 0 ? -s : s;
                        // Cleared inline rather than with a per-tile fill(): the loop
                        // is already here, and 40k short fill() calls cost several
                        // times the whole sweep they were meant to tidy up.
                        accum[j] = 0;
                    }
                    weight[t] = 0;
                    alive = true;
                }
                inten[t] = mag * invCh;
                // A tile that has decayed to exact zero holds nothing and contributes
                // nothing, so it leaves the list until something writes to it again.
                if (alive) {
                    live[write++] = t;
                } else {
                    isLive[t] = 0;
                }
            }
            p.liveCount = write;
        }
    }

    // ---- introspection, for rendering and for the Chronicle ----------------

    /** Mean absolute activity of a tile on one band — the culture patch strength. */
    tileIntensity(t, band) {
        const p = this.planes[band];
        return (p === null || p === undefined) ? 0 : p.inten[t];
    }

    /** Raw channel values of a tile on one band, or null if nothing broadcasts there. */
    tileVector(t, band) {
        const p = this.planes[band];
        if (p === null || p === undefined) return null;
        const base = t * this.channels;
        return p.field.subarray(base, base + this.channels);
    }

    /** Live tile count on a band — how much of the world that channel occupies. */
    bandLoad(band) {
        const p = this.planes[band];
        return (p === null || p === undefined) ? 0 : p.liveCount;
    }

    /** The band carrying the most live tiles: the world's dominant channel. */
    busiestBand() {
        let best = BAND_MID, load = 0;
        for (let b = 0; b < BANDS; b++) {
            const p = this.planes[b];
            if (p !== null && p.liveCount > load) { load = p.liveCount; best = b; }
        }
        return best;
    }

    /** How many bands currently carry any state at all. */
    bandsOccupied() {
        let n = 0;
        for (let b = 0; b < BANDS; b++) {
            const p = this.planes[b];
            if (p !== null && p.liveCount > 0) n++;
        }
        return n;
    }

    /**
     * How evenly thought is spread across the bands, 0..1.
     *
     * Normalised Shannon entropy over live tiles per band: 0 when the whole world
     * broadcasts on one channel, 1 when every channel carries equal traffic. A
     * plain count of occupied bands cannot say this — one stray mutant occupies a
     * band as surely as half the population does — and the question the feature
     * poses is whether tuning is being *used*, which is a distribution.
     */
    bandEntropy() {
        let total = 0;
        for (let b = 0; b < BANDS; b++) {
            const p = this.planes[b];
            if (p !== null) total += p.liveCount;
        }
        if (total === 0) return 0;
        let h = 0;
        for (let b = 0; b < BANDS; b++) {
            const p = this.planes[b];
            if (p === null || p.liveCount === 0) continue;
            const frac = p.liveCount / total;
            h -= frac * Math.log(frac);
        }
        return h / Math.log(BANDS);
    }

    /**
     * Mean activity across the whole field — "how loudly the world is thinking".
     *
     * Summed over bands then divided by tiles, so it stays comparable with the
     * single-band version: a world whose thinkers split across two channels is not
     * thinking half as loudly as one that keeps them together.
     */
    meanIntensity() {
        if (this.tiles === 0) return 0;
        let s = 0;
        for (let b = 0; b < BANDS; b++) {
            const p = this.planes[b];
            if (p === null) continue;
            for (let idx = 0; idx < p.liveCount; idx++) s += p.inten[p.live[idx]];
        }
        return s / this.tiles;
    }

    /**
     * How differentiated the world's collective is: mean distance from each tile
     * vector to the global mean, summed over bands. High = regional cultures or
     * several channels in use; low = one monoculture on one channel.
     *
     * Walks only live tiles. The silent majority is not skipped but solved: a tile
     * holding exact zero sits at distance |mean| from the mean, so all of them
     * together contribute (tiles - live) * |mean| in closed form. Identical result
     * to the dense sweep, at the cost of what is actually alive.
     */
    spatialDivergence() {
        const { tiles, channels } = this;
        if (tiles < 2 || channels === 0) return 0;
        let out = 0;
        const mean = new Float64Array(channels);

        for (let b = 0; b < BANDS; b++) {
            const p = this.planes[b];
            if (p === null || p.liveCount === 0) continue;
            const field = p.field;
            mean.fill(0);
            for (let idx = 0; idx < p.liveCount; idx++) {
                const base = p.live[idx] * channels;
                for (let i = 0; i < channels; i++) mean[i] += field[base + i];
            }
            let meanNorm = 0;
            for (let i = 0; i < channels; i++) {
                mean[i] /= tiles;
                meanNorm += mean[i] * mean[i];
            }
            meanNorm = Math.sqrt(meanNorm);

            let total = (tiles - p.liveCount) * meanNorm;
            for (let idx = 0; idx < p.liveCount; idx++) {
                const base = p.live[idx] * channels;
                let d = 0;
                for (let i = 0; i < channels; i++) {
                    const diff = field[base + i] - mean[i];
                    d += diff * diff;
                }
                total += Math.sqrt(d);
            }
            out += total / tiles;
        }
        return out;
    }

    serialize() {
        const bands = {};
        for (let b = 0; b < BANDS; b++) {
            const p = this.planes[b];
            if (p !== null && p.liveCount > 0) bands[b] = Array.from(p.field);
        }
        return {
            tile_size: this.tile_size,
            channels: this.channels,
            leak: this.leak,
            radius: this.radius,
            tile_cols: this.tile_cols,
            tile_rows: this.tile_rows,
            bands,
        };
    }

    loadRaw(raw) {
        this.tile_size = raw.tile_size;
        this.channels = raw.channels;
        this.leak = raw.leak;
        if (raw.radius) this.radius = raw.radius;
        this.tile_cols = raw.tile_cols;
        this.tile_rows = raw.tile_rows;
        this.tiles = this.tile_cols * this.tile_rows;
        this.planes = new Array(BANDS).fill(null);

        // A save carrying one flat field predates bands; its state belongs on the
        // middle band, which is also where a brain with a zero tuning row lands.
        const bands = raw.bands || (raw.field ? { [BAND_MID]: raw.field } : {});
        const invCh = this.channels > 0 ? 1 / this.channels : 0;
        for (const key in bands) {
            const values = bands[key];
            if (!values || !values.length) continue;
            const band = Number(key) | 0;
            if (band < 0 || band >= BANDS) continue;
            const p = this._plane(band);
            const n = Math.min(values.length, p.field.length);
            for (let i = 0; i < n; i++) p.field[i] = values[i];
            // A loaded field arrives mid-decay, so every tile carrying state has to
            // re-enter the live list: commit() only visits what is listed, and a
            // tile left out would hold its culture frozen for the world's whole life.
            for (let t = 0; t < this.tiles; t++) {
                const base = t * this.channels;
                let mag = 0;
                for (let i = 0; i < this.channels; i++) {
                    const v = p.field[base + i];
                    mag += v < 0 ? -v : v;
                }
                if (mag !== 0) {
                    p.inten[t] = mag * invCh;
                    this._touch(p, t);
                }
            }
        }
        this._buildKernel();
    }
}

module.exports = CollectiveField;
module.exports.BANDS = BANDS;
module.exports.BAND_MID = BAND_MID;
module.exports.BAND_HALF = BAND_HALF;
module.exports.BAND_HYSTERESIS = BAND_HYSTERESIS;
module.exports.bandFor = bandFor;
module.exports.bandForHeld = bandForHeld;
