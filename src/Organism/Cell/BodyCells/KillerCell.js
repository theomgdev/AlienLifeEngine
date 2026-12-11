const CellStates = require("../CellStates");
const BodyCell = require("./BodyCell");
const Hyperparams = require("../../../Hyperparameters");

// The neighbour under attack, refilled for each one rather than materialised.
const target = { owner: null, state: null };

class KillerCell extends BodyCell{
    constructor(org, loc_col, loc_row){
        super(CellStates.killer, org, loc_col, loc_row);
    }

    performFunction() {
        var env = this.org.env;
        var grid = env.grid_map;
        var c = this.getRealCol();
        var r = this.getRealRow();
        // Screened through the state mirror first. A killer only harms a living
        // body cell that is not armour, and most neighbours are empty ground or
        // food, so the mirror answers the common case without a cell object.
        var empty_id = CellStates.empty.id, food_id = CellStates.food.id;
        var wall_id = CellStates.wall.id, armor_id = CellStates.armor.id;
        for (var loc of Hyperparams.killableNeighbors) {
            var nc = c + loc[0], nr = r + loc[1];
            var id = grid.stateIdAt(nc, nr);
            if (id < 0 || id === empty_id || id === food_id || id === wall_id || id === armor_id) continue;
            target.owner = grid.ownerAtIndex(nr * grid.cols + nc);
            target.state = CellStates.by_id[id];
            this.killNeighbor(target);
        }
    }

    killNeighbor(n_cell) {
        if(n_cell == null || n_cell.owner == null || n_cell.owner == this.org || !n_cell.owner.living || n_cell.state == CellStates.armor) 
            return;
        if (Hyperparams.kinHarmImmunity && isKin(this.org, n_cell.owner))
            return;
        var is_hit = n_cell.state == CellStates.killer; // has to be calculated before death
        n_cell.owner.harm();
        if (Hyperparams.instaKill && is_hit) {
            this.org.harm();
        }
    }
}

/**
 * Are these two organisms the same species?
 *
 * Compared by the species object, which is the engine's own answer to that
 * question: a child inherits its parent's species and only gets a new one when a
 * mutation actually changes its anatomy, so kinship here means exactly "no
 * anatomical divergence since our common ancestor". That makes speciation the
 * event that splits a family -- the moment a lineage's body changes, it can be
 * attacked by the relatives it just left, which is what keeps the immunity from
 * freezing the whole world into one untouchable family.
 *
 * Both organisms must actually have a species. A missing species is unknown
 * ancestry, not shared ancestry, and treating two unknowns as kin would make
 * organisms placed by hand in the editor immune to each other for no reason the
 * simulation can justify.
 */
function isKin(a, b) {
    const sa = a.species;
    if (!sa) return false;
    return sa === b.species;
}

module.exports = KillerCell;
