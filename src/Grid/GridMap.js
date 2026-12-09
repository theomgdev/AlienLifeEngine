const Cell = require('../Organism/Cell/GridCell');
const CellStates = require('../Organism/Cell/CellStates');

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
            cell = new Cell(CellStates.by_id[this.state_ids[idx]],
                col, row, col * this.cell_size, row * this.cell_size);
            cell.grid = this;
            cell.index = idx;
            this.cells.set(idx, cell);
        }
        return cell;
    }

    fillGrid(state, ignore_walls=false) {
        const wall_id = CellStates.wall.id;
        const n = this.cols * this.rows;
        for (let idx = 0; idx < n; idx++) {
            if (ignore_walls && this.state_ids[idx] === wall_id) continue;
            const cell = this.cells.get(idx);
            if (cell !== undefined) {
                cell.setType(state);
                cell.owner = null;
                cell.cell_owner = null;
            } else {
                this.state_ids[idx] = state.id;
            }
        }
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

    setCellType(col, row, state) {
        if (!this.isValidLoc(col, row)) {
            return;
        }
        this.cellObjAt(col, row).setType(state);
    }

    setCellOwner(col, row, cell_owner) {
        if (!this.isValidLoc(col, row)) {
            return;
        }
        const cell = this.cellObjAt(col, row);
        cell.cell_owner = cell_owner;
        cell.owner = cell_owner != null ? cell_owner.org : null;
    }

    isValidLoc(col, row){
        return col<this.cols && row<this.rows && col>=0 && row>=0;
    }

    getCenter(){
        return [Math.floor(this.cols/2), Math.floor(this.rows/2)]
    }

    xyToColRow(x, y) {
        var c = Math.floor(x/this.cell_size);
        var r = Math.floor(y/this.cell_size);
        if (c >= this.cols)
            c = this.cols-1;
        else if (c < 0)
            c = 0;
        if (r >= this.rows)
            r = this.rows-1;
        else if (r < 0)
            r = 0;
        return [c, r];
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
