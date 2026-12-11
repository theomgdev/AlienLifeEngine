const Environment = require('./Environment');
const Renderer = require('../Rendering/Renderer');
const GridMap = require('../Grid/GridMap');
const Organism = require('../Organism/Organism');
const CellStates = require('../Organism/Cell/CellStates');
const EnvironmentController = require('../Controllers/EnvironmentController');
const Hyperparams = require('../Hyperparameters.js');
const FossilRecord = require('../Stats/FossilRecord');
const WorldConfig = require('../WorldConfig');
const SerializeHelper = require('../Utils/SerializeHelper');
const Species = require('../Stats/Species');
const BrainArena = require('../Organism/Perception/BrainArena');
const { clampBrainShape, clampFieldParams } = require('../Organism/Perception/BrainShape');
const CollectiveField = require('../Collective/CollectiveField');
const RandomOrganismGenerator = require('../Organism/RandomOrganismGenerator');
const RNG = require("../Utils/RNG");
const Chronicle = require("../Narrative/Chronicle");

// Deaths per tick above which removeOrganisms() compacts in one walk instead of
// splicing each index. Measured crossover, see removeOrganisms().
const COMPACT_REMOVAL_THRESHOLD = 32;

class WorldEnvironment extends Environment{
    constructor(cell_size) {
        super();
        this.renderer = new Renderer('env-canvas', 'env', cell_size, true);
        this.controller = new EnvironmentController(this, this.renderer.canvas);
        this.num_rows = Math.ceil(this.renderer.height / cell_size);
        this.num_cols = Math.ceil(this.renderer.width / cell_size);
        this.renderer.fillShape(this.num_rows * cell_size, this.num_cols * cell_size);
        this.grid_map = new GridMap(this.num_cols, this.num_rows, cell_size);
        // The renderer resolves packed square indices back to cells once per
        // frame. The grid object survives every resize, so this is set once.
        this.renderer.grid_map = this.grid_map;
        this.organisms = [];
        this.walls = [];
        this.total_mutability = 0;
        this.largest_cell_count = 0;
        this.reset_count = 0;
        this.total_ticks = 0;
        this.data_update_rate = 100;

        // --- the hive mind ---
        // One flat weight pool for every brain, and one coarse collective field
        // laid over the grid holding the shared 25% of every thinking organism.
        this.initHiveMind();
        this.chronicle = new Chronicle(this);

        FossilRecord.setEnv(this);
    }

    initHiveMind() {
        // One gate for brain geometry: see BrainShape.clampBrainShape. Reading the
        // shape back into Hyperparams keeps the UI, saved worlds and presets from
        // ever holding a value the engine silently refused.
        const shape = clampBrainShape(Hyperparams.brainN, Hyperparams.brainSharedFrac);
        Hyperparams.brainN = shape.N;
        Hyperparams.brainSharedFrac = shape.frac;
        const field = clampFieldParams(
            Hyperparams.collectiveRadius, Hyperparams.collectiveLeak, Hyperparams.collectiveTileSize);
        Hyperparams.collectiveRadius = field.radius;
        Hyperparams.collectiveLeak = field.leak;
        Hyperparams.collectiveTileSize = field.tile_size;

        this.brain_shape = shape;
        // Both live in the kernel's memory, which nothing collects: the old
        // ones are handed back here or a world that restarts all night leaks.
        if (this.brain_arena) this.brain_arena.dispose();
        if (this.collective_field) this.collective_field.dispose();
        this.brain_arena = new BrainArena(256, shape.N, shape.shared_n, shape.sense_n, shape.action_n);
        this.collective_field = new CollectiveField(
            this.num_cols, this.num_rows,
            field.tile_size, shape.shared_n, field.leak, field.radius
        );
        return shape;
    }

    update() {
        var to_remove = [];
        // Indexed rather than for-in: for-in over an array materialises string
        // keys and walks the prototype chain, which V8 cannot compile to a
        // counted loop. Measured 18-28x slower at 2k-20k organisms on the outer
        // loop of every tick, and it also pushed STRINGS into to_remove.
        // See Research/harness/perf/list_churn.js
        const orgs = this.organisms;
        for (let i = 0, n = orgs.length; i < n; i++) {
            const org = orgs[i];
            if (!org.living || !org.update()) {
                to_remove.push(i);
            }
        }
        // Fold this tick's shared-state contributions into the collective field.
        // Must run after every organism has thought, so that all of them read the
        // same substrate during a tick and the field advances once per tick.
        if (this.collective_field) {
            this.collective_field.commit();
        }
        this.removeOrganisms(to_remove);
        if (Hyperparams.foodDropProb > 0) {
            this.generateFood();
        }
        this.total_ticks ++;
        if (this.total_ticks % this.data_update_rate == 0) {
            FossilRecord.updateData();
        }
        // The chronicle reads the stats layer, so it runs after updateData. It
        // throttles itself internally; calling it every tick is intentional so
        // nothing short-lived is missed between sweeps.
        if (this.chronicle) {
            this.chronicle.observe(FossilRecord);
        }
    }

    render() {
        if (WorldConfig.headless) {
            this.renderer.cells_to_render.clear();
            return;
        }
        // A camera move invalidates the whole surface, not individual cells: the
        // dirty-cell path repaints squares that changed, which after a pan is
        // none of them while every pixel on screen is wrong.
        if (this.renderer.view_dirty) {
            this.renderer.view_dirty = false;
            this.renderer.cells_to_render.clear();
            this.renderFull();
        } else {
            this.renderer.renderCells();
        }
        this.renderer.renderHighlights();
        // The collective overlay lives on its own canvas stacked above the grid, so
        // the dirty-cell fast path below stays untouched. Repainting the whole grid
        // every frame to clear the patches cost ~28k fillRects and froze the tab.
        if (WorldConfig.show_collective_field && this.collective_field) {
            this.renderer.renderCollectiveOverlay(this.collective_field);
        } else {
            this.renderer.clearCollectiveOverlay();
        }
    }

    renderFull() {
        this.renderer.renderFullGrid(this.grid_map);
    }

    /**
     * Drop the organisms at `org_indeces`, which must be ascending.
     *
     * Two paths, because the right algorithm depends on how many are dying.
     * splice() moves its tail with native memmove, so a single removal beats any
     * JS loop; k splices repeat that memmove k times and go quadratic, which is
     * exactly what a famine does -- measured 3.4 ms for 6000 deaths out of 20000
     * against 59 us for one compacting walk. The crossover sits at ~32 deaths and
     * barely moves with population, so it is a constant rather than a share.
     * See Research/harness/perf/list_churn.js
     */
    removeOrganisms(org_indeces) {
        let start_pop = this.organisms.length;
        const k = org_indeces.length;
        if (k > 0) {
            const orgs = this.organisms;
            for (let j = 0; j < k; j++) this.total_mutability -= orgs[org_indeces[j]].mutability;
            if (k < COMPACT_REMOVAL_THRESHOLD) {
                for (let j = k - 1; j >= 0; j--) orgs.splice(org_indeces[j], 1);
            } else {
                // One walk: survivors slide down over the gaps, each moved once.
                // Everything before the first death is already in place.
                let w = org_indeces[0];
                let j = 0;
                for (let r = w, n = orgs.length; r < n; r++) {
                    if (j < k && org_indeces[j] === r) { j++; continue; }
                    orgs[w++] = orgs[r];
                }
                orgs.length = w;
            }
        }
        if (this.organisms.length === 0 && start_pop > 0) {
            // Record the extinction BEFORE anything restarts the world: reset()
            // wipes total_ticks and the species record, so a chronicle entry
            // written afterwards cannot know how long this life lasted.
            if (this.chronicle) this.chronicle.extinction(this.total_ticks);
            if (WorldConfig.auto_pause)
                $('.pause-button')[0].click();
            else if(WorldConfig.auto_reset) {
                this.reset_count++;
                this.reset(false);
            }
        }
    }

    /**
     * Seed a fresh world.
     *
     * By default a single static plant, which evolves movement and sight on its own
     * at the default mutation rate.
     *
     * With randomStart the world is instead seeded with a crowd scaled to its area:
     * a 100x100 grid gets ~100 organisms, 10x the area gets 10x the founders. More
     * founders means more independent lineages, so regional cultures form
     * immediately. The crowd is random rather than a thinking ancestor because a
     * lone mover+eye founder starves before its first birth (measured: 5 food
     * collected of the 5 needed) — movers cannot produce food, while a crowd
     * contains static producers that feed the ecosystem for the mobile ones.
     * See Research/harness/harness_faz0/ancestor_diagnosis.js
     */
    OriginOfLife() {
        if (Hyperparams.randomStart) {
            this.seedRandomOrganisms(this.defaultStartPopulation());
            if (this.chronicle) this.chronicle.genesis(this.organisms.length);
            // A crowd can fail to place every founder; fall back to the classic
            // single ancestor rather than leaving a dead world.
            if (this.organisms.length > 0) return;
        }
        var center = this.grid_map.getCenter();
        var org = new Organism(center[0], center[1], this);
        org.anatomy.addDefaultCell(CellStates.producer, 0, 0);
        org.anatomy.addDefaultCell(CellStates.mouth, 1, 1);
        org.anatomy.addDefaultCell(CellStates.mouth, -1, -1);
        this.addOrganism(org);
        FossilRecord.addSpecies(org, null);
        if (this.chronicle) this.chronicle.genesis(1);
    }

    /**
     * Founder count for this world size: ~1 organism per 100 grid cells, so the
     * sequence runs 100 -> 1000 -> 10000 as the world grows by 10x in area.
     */
    defaultStartPopulation() {
        const cells = this.grid_map.cols * this.grid_map.rows;
        const n = Math.round(cells / 100);
        return Math.max(10, Math.min(Hyperparams.maxStartPopulation, n));
    }

    /**
     * Scatter `count` randomly generated organisms across empty space.
     * Returns how many actually found room.
     */
    seedRandomOrganisms(count) {
        const margin = 8;
        const cols = this.grid_map.cols, rows = this.grid_map.rows;
        if (cols <= margin * 2 || rows <= margin * 2) return 0;
        let placed = 0;
        for (let i = 0; i < count; i++) {
            const org = RandomOrganismGenerator.generate(this);
            if (!org) continue;
            org.species = new Species(org.anatomy, null, this.total_ticks);
            const c = Math.floor(margin + RNG.random() * (cols - margin * 2));
            const r = Math.floor(margin + RNG.random() * (rows - margin * 2));
            org.c = c; org.r = r;
            if (org.isClear(c, r, org.rotation, true) && this.canAddOrganism()) {
                this.addOrganism(org);
                org.updateGrid();
                FossilRecord.addSpeciesObj(org.species);
                placed++;
            } else if (org.brain && org.brain.detach) {
                org.brain.detach();   // never placed: hand the arena slot back
            }
        }
        return placed;
    }

    addOrganism(organism) {
        // Every organism enters the world through here, so this is the one place
        // that can guarantee a body arrives with health. The constructor cannot:
        // it runs before any cell is added, so the cell count it would read is
        // zero. A child already has its floor from inherit(), and a loaded world
        // its saved value, so only a freshly built body needs filling in --
        // hence the zero test rather than an unconditional assignment, which
        // would wipe the health a saved organism was mid-life with.
        if (!organism.health) organism.health = organism.baseHealth();
        organism.updateGrid();
        this.total_mutability += organism.mutability;
        this.organisms.push(organism);
        if (organism.anatomy.cells.length > this.largest_cell_count) 
            this.largest_cell_count = organism.anatomy.cells.length;
    }

    canAddOrganism() {
        return this.organisms.length < Hyperparams.maxOrganisms || Hyperparams.maxOrganisms < 0;
    }

    averageMutability() {
        if (this.organisms.length < 1)
            return 0;
        if (Hyperparams.useGlobalMutability) {
            return Hyperparams.globalMutability;
        }
        return this.total_mutability / this.organisms.length;
    }

    /**
     * Average coupling across thinking organisms only.
     *
     * Restricted to brains on purpose: the ratio is inherited by everything but
     * only ever read when a brain mutates, so averaging over a world of plants
     * would report a number nothing in it acts on. Walked on demand rather than
     * kept as a running total -- it is read once per panel open, not per tick,
     * and a lineage's eyes come and go, which a running total cannot track.
     */
    averageBrainCoupling() {
        let sum = 0, n = 0;
        for (const org of this.organisms) {
            if (org.anatomy && org.anatomy.has_eyes) {
                sum += org.brain_coupling;
                n++;
            }
        }
        return n > 0 ? sum / n : 0;
    }

    changeCell(c, r, state, owner) {
        super.changeCell(c, r, state, owner);
        // Marked by position: materialising the cell object here allocated on
        // every write in the tick loop, which the headless path skipped and the
        // browser paid. The object is only needed where it is actually painted.
        if (!WorldConfig.headless) {
            this.renderer.addIndexToRender(c, r);
        }
        if(state == CellStates.wall)
            this.walls.push(this.grid_map.cellAt(c, r));
    }

    clearWalls() {
        for(var wall of this.walls){
            let wcell = this.grid_map.cellAt(wall.col, wall.row);
            if (wcell && wcell.state == CellStates.wall)
                this.changeCell(wall.col, wall.row, CellStates.empty, null);
        }
    }

    clearOrganisms() {
        for (var org of this.organisms)
            org.die();
        this.organisms = [];
    }
    
    clearDeadOrganisms() {
        let to_remove = [];
        const orgs = this.organisms;
        for (let i = 0, n = orgs.length; i < n; i++) {
            if (!orgs[i].living) to_remove.push(i);
        }
        this.removeOrganisms(to_remove);
    }

    generateFood() {
        var num_food = Math.max(Math.floor(this.grid_map.cols*this.grid_map.rows*Hyperparams.foodDropProb/50000), 1)
        var prob = Hyperparams.foodDropProb;
        for (var i=0; i<num_food; i++) {
            if (RNG.random() <= prob){
                var c=Math.floor(RNG.random() * this.grid_map.cols);
                var r=Math.floor(RNG.random() * this.grid_map.rows);

                if (this.grid_map.cellAt(c, r).state == CellStates.empty){
                    this.changeCell(c, r, CellStates.food, null);
                }
            }
        }
    }

    reset(confirm_reset=true, reset_life=true) {
        if (confirm_reset && !confirm('The current environment will be lost. Proceed?'))
            return false;

        // Detach every living brain before dropping the list so the arena starts empty
        for (var org of this.organisms) {
            if (org.brain && org.brain.detach) org.brain.detach();
        }
        this.organisms = [];
        this.grid_map.fillGrid(CellStates.empty, !WorldConfig.clear_walls_on_reset);
        this.renderer.renderFullGrid(this.grid_map);
        this.total_mutability = 0;
        // A world's own clock restarts, but its history does not: the chronicle
        // keeps a monotonic clock so entries from before an extinction stay in
        // order, and auto_reset is recorded as the end of an epoch rather than
        // silently rewinding every timestamp to zero.
        if (this.chronicle) this.chronicle.endEpoch(this.total_ticks);
        this.total_ticks = 0;
        // A fresh world gets a fresh hive mind: no weights and no culture survive.
        this.initHiveMind();
        FossilRecord.clear_record();
        if (reset_life)
            this.OriginOfLife();
        return true;
    }

    /**
     * Change how many pixels a cell occupies, keeping the world intact.
     *
     * Zoom goes through here rather than through a CSS transform, because the
     * canvas is a viewport onto the world rather than a picture of it. The grid
     * keeps its contents: only the pixel coordinates derived from cell size
     * change, so any already-materialised cell object has to be re-derived.
     */
    setCellSize(cell_size) {
        if (cell_size === this.renderer.cell_size) return;
        this.renderer.cell_size = cell_size;
        this.grid_map.cell_size = cell_size;
        // Materialised cells cache their pixel position, which has just moved.
        for (const cell of this.grid_map.cells.values()) {
            cell.x = cell.col * cell_size;
            cell.y = cell.row * cell_size;
        }
        // The world's pixel extent changed, so the camera's limits did too.
        this.renderer.fillShape(this.num_rows * cell_size, this.num_cols * cell_size);
    }

    resizeGridColRow(cell_size, cols, rows) {
        this.controller.resetZoom(cell_size);
        this.renderer.cell_size = cell_size;
        this.renderer.fillShape(rows*cell_size, cols*cell_size);
        this.grid_map.resize(cols, rows, cell_size);
        this.num_cols = cols;
        this.num_rows = rows;
        if (this.collective_field)
            this.collective_field.resize(cols, rows, Hyperparams.collectiveTileSize,
                undefined, Hyperparams.collectiveRadius);
    }

    resizeFillWindow(cell_size) {
        this.controller.resetZoom(cell_size);
        this.renderer.cell_size = cell_size;
        this.renderer.fillWindow('env');
        this.num_cols = Math.ceil(this.renderer.width / cell_size);
        this.num_rows = Math.ceil(this.renderer.height / cell_size);
        this.renderer.fillShape(this.num_rows * cell_size, this.num_cols * cell_size);
        this.grid_map.resize(this.num_cols, this.num_rows, cell_size);
        if (this.collective_field)
            this.collective_field.resize(this.num_cols, this.num_rows, Hyperparams.collectiveTileSize,
                undefined, Hyperparams.collectiveRadius);
    }

    serialize() {
        this.clearDeadOrganisms();
        let env = SerializeHelper.copyNonObjects(this);
        env.grid = this.grid_map.serialize();
        env.organisms = [];
        for (let org of this.organisms){
            env.organisms.push(org.serialize());
        }
        env.fossil_record = FossilRecord.serialize();
        env.controls = Hyperparams;
        return env;
    }

    loadRaw(env) { // species name->stats map, evolution controls, 
        this.organisms = [];
        FossilRecord.clear_record();
        let cell_size = env.grid.cell_size ? env.grid.cell_size : this.grid_map.cell_size;
        this.resizeGridColRow(cell_size, env.grid.cols, env.grid.rows)
        this.grid_map.loadRaw(env.grid);
        for (let wall of env.grid.walls) {
            this.walls.push(this.grid_map.cellAt(wall.c, wall.r));
        }

        // create species map
        let species = {};
        for (let name in env.fossil_record.species) {
            let s = new Species(null, null, 0);
            SerializeHelper.overwriteNonObjects(env.fossil_record.species[name], s)
            species[name] = s; // the species needs an anatomy obj still
        }

        for (let orgRaw of env.organisms) {
            let org = new Organism(orgRaw.col, orgRaw.row, this);
            org.loadRaw(orgRaw);
            this.addOrganism(org);
            let s = species[orgRaw.species_name];
            if (!s){ // ideally, every organisms species should exists, but there is a bug that misses some species sometimes
                s = new Species(org.anatomy, null, env.total_ticks);
                species[orgRaw.species_name] = s;
            }
            if (!s.anatomy) {
                //if the species doesn't have anatomy we need to initialize it
                s.anatomy = org.anatomy;
                s.calcAnatomyDetails();
            }
            s.name = orgRaw.species_name;
            org.species = s;
        }
        for (let name in species)
            FossilRecord.addSpeciesObj(species[name]);
        FossilRecord.loadRaw(env.fossil_record);
        SerializeHelper.overwriteNonObjects(env, this);
        if ($('#override-controls').is(':checked'))
            Hyperparams.loadJsonObj(env.controls)
        this.renderer.renderFullGrid(this.grid_map);
    }
}

module.exports = WorldEnvironment;

