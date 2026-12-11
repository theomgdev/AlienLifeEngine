const CellStates = require("./CellStates");

// A square of a grid map, as an object for the UI and the editor.
//
// It holds no state of its own: type and occupant are read from the grid's
// typed mirror and occupant map, so a cell object can never disagree with the
// world and the tick loop never has to materialise one to change a square.
class Cell{
    constructor(grid, index, col, row, x, y){
        this.grid = grid;
        this.index = index;
        this.col = col;
        this.row = row;
        this.x = x;
        this.y = y;
    }

    get state() { return CellStates.by_id[this.grid.state_ids[this.index]]; }

    setType(state) { this.grid.state_ids[this.index] = state.id; }

    // specific body cell of the owner organism that occupies this grid cell
    get cell_owner() {
        const body = this.grid.bodies.get(this.index);
        return body === undefined ? null : body;
    }

    get owner() {
        const body = this.grid.bodies.get(this.index);
        return body === undefined ? null : body.org;
    }
}

module.exports = Cell;
