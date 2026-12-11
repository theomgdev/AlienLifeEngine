const Cell = require('../Organism/Cell/GridCell');
const CellStates = require('../Organism/Cell/CellStates');

// Squares up to which owners are kept in a flat array rather than a Map.
// Every move rewrites an organism's squares, and as Map entries that churn
// measured 107 -> 79 ms per tick on a 1000x1000 world with 6k organisms. The
// array costs a pointer per square, 64-128 MB at this limit, so beyond it the
// Map, which costs only what is occupied, keeps the largest worlds openable.
const DENSE_BODIES_MAX = 1 << 24;

/** The Map surface the grid uses, over a flat array. */
class BodyIndex {
    constructor(n) { this.a = new Array(n).fill(null); }
    get(i) { const b = this.a[i]; return b === null ? undefined : b; }
    set(i, b) { this.a[i] = b; }
    delete(i) { this.a[i] = null; }
    clear() { this.a.fill(null); }
}

class GridMap {
    constructor(cols, rows, cell_size) {
        this.resize(cols, rows, cell_size);
    }

    resize(cols, rows, cell_size) {
        this.cols = cols;
        this.rows = rows;
        this.cell_size = cell_size;
        // Parallel state mirror, row-major. Reading what occupies a square is by
        // far the most frequent question the engine asks, and answering it from
        // the cell object means two pointer hops into millions of objects, which
        // gets steadily worse as the world grows. Every write goes through
        // setCellType/changeState so this cannot drift; Research/harness/perf/
        // grid_mirror_check.js asserts it against the objects.
        this.state_ids = new Uint8Array(cols * rows);
        this.state_ids.fill(CellStates.empty.id);
        // Cell objects are materialised on demand. A square's col/row/x/y/index
        // are functions of its position and its type lives in the mirror above,
        // so an untouched square needs no object -- which is nearly every square
        // in a large world. Allocating one per square up front cost ~107 bytes
        // and one object each: 10 million objects and 1 GB for a 1000x10000
        // world, enough to hang the tab during resize.
        //
        // The materialised ones live in a Map keyed by index rather than a dense
        // array, because a dense array still reserves a pointer per square (8
        // bytes, 800 MB at 100M squares) to hold mostly nulls. A Map costs only
        // what is actually occupied, which is what makes a 10000x10000 world
        // openable at all.
        this.cells = new Map();
        // The body cell occupying each square that a living organism covers.
        // Organism squares are the only ones with an owner; everything else
        // reads as unowned. See BodyIndex for why it is dense on most worlds.
        this.bodies = cols * rows <= DENSE_BODIES_MAX ? new BodyIndex(cols * rows) : new Map();
    }

    /**
     * The cell object for a square, created on first use.
     *
     * Callers needing only the type must use stateIdAt: materialising a cell to
     * ask what occupies a square would defeat the mirror's purpose.
     */
    cellObjAt(col, row) {
        const idx = row * this.cols + col;
        let cell = this.cells.get(idx);
        if (cell === undefined) {
            cell = new Cell(this, idx, col, row, col * this.cell_size, row * this.cell_size);
            this.cells.set(idx, cell);
        }
        return cell;
    }

    fillGrid(state, ignore_walls=false) {
        const wall_id = CellStates.wall.id;
        const n = this.cols * this.rows;
        for (let idx = 0; idx < n; idx++) {
            if (ignore_walls && this.state_ids[idx] === wall_id) continue;
            this.state_ids[idx] = state.id;
        }
        this.bodies.clear();
    }

    cellAt(col, row) {
        if (!this.isValidLoc(col, row)) {
            return null;
        }
        return this.cellObjAt(col, row);
    }

    /**
     * What occupies (col, row), as a state id, or -1 off the grid.
     *
     * The answer for callers that only need to know the type: one typed-array
     * read, no object touched. Compare ids, or CellStates.by_id[id] for the
     * state itself.
     */
    stateIdAt(col, row) {
        if (col < 0 || row < 0 || col >= this.cols || row >= this.rows) return -1;
        return this.state_ids[row * this.cols + col];
    }

    /** The organism covering square `idx`, or null. */
    ownerAtIndex(idx) {
        const body = this.bodies.get(idx);
        return body === undefined ? null : body.org;
    }

    setCellType(col, row, state) {
        if (!this.isValidLoc(col, row)) {
            return;
        }
        this.state_ids[row * this.cols + col] = state.id;
    }

    setCellOwner(col, row, cell_owner) {
        if (!this.isValidLoc(col, row)) {
            return;
        }
        const idx = row * this.cols + col;
        if (cell_owner != null) this.bodies.set(idx, cell_owner);
        else this.bodies.delete(idx);
    }

    isValidLoc(col, row){
        return col<this.cols && row<this.rows && col>=0 && row>=0;
    }

    getCenter(){
        return [Math.floor(this.cols/2), Math.floor(this.rows/2)]
    }

    /** Unclamped: a point beside the world is off the grid, not on its edge. */
    xyToColRow(x, y) {
        return [Math.floor(x/this.cell_size), Math.floor(y/this.cell_size)];
    }

    serialize() {
        // Rather than store every single cell, we will store non organism cells (food+walls)
        // and assume everything else is empty. Organism cells will be set when the organism
        // list is loaded. This reduces filesize and complexity.
        let grid = {cell_size:this.cell_size, cols:this.cols, rows:this.rows};
        grid.food = [];
        grid.walls = [];
        const food_id = CellStates.food.id, wall_id = CellStates.wall.id;
        const cols = this.cols, n = cols * this.rows;
        for (let idx = 0; idx < n; idx++) {
            const id = this.state_ids[idx];
            if (id !== food_id && id !== wall_id) continue;
            const c = { c: idx % cols, r: (idx / cols) | 0 }; // no need to store state
            if (id === food_id) grid.food.push(c);
            else grid.walls.push(c);
        }

        return grid;
    }

    loadRaw(grid) {
        for (let f of grid.food)
            this.setCellType(f.c, f.r, CellStates.food);
        for (let w of grid.walls)
            this.setCellType(w.c, w.r, CellStates.wall);
    }
}

module.exports = GridMap;
