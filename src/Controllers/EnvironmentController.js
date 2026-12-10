const CanvasController = require("./CanvasController");
const Organism = require('../Organism/Organism');
const Modes = require("./ControlModes");
const CellStates = require("../Organism/Cell/CellStates");
const Neighbors = require("../Grid/Neighbors");
const FossilRecord = require("../Stats/FossilRecord");
const WorldConfig = require("../WorldConfig");
const Perlin = require("../Utils/Perlin");

class EnvironmentController extends CanvasController{
    constructor(env, canvas) {
        super(env, canvas);
        this.mode = Modes.FoodDrop;
        this.org_to_clone = null;
        this.defineZoomControls();
        this.scale = 1;
    }

    /**
     * Zoom by changing how many world pixels a screen pixel covers.
     *
     * A CSS transform cannot do this any more: the canvas is a viewport-sized
     * window onto the world, so scaling the element magnifies the window itself
     * rather than showing more world, and shifting top/left fights the camera
     * for the same job. Zoom therefore changes the cell size and re-aims the
     * camera so the world point under the cursor stays under the cursor.
     */
    defineZoomControls() {
          const zoom_speed = 0.7;
          const el = document.querySelector('#env-canvas');
          el.onwheel = function zoom(event) {
            event.preventDefault();
            const renderer = this.env.renderer;
            const old_size = renderer.cell_size;

            // One notch of a wheel is one step; a trackpad's stream of small
            // deltas adds up to the same step instead of one step per event.
            const px = event.deltaMode === 1 ? event.deltaY * 33
                     : event.deltaMode === 2 ? event.deltaY * renderer.height
                     : event.deltaY;
            const steps = Math.max(-1, Math.min(1, px / 100));
            let scale = this.scale * Math.pow(zoom_speed, steps);
            const MAX = 32;
            const MIN = Math.pow(2, -3);
            scale = Math.min(MAX, Math.max(MIN, scale));

            // Cell size must stay a whole number of pixels: a fractional size
            // leaves seams between cells and makes picking disagree with what is
            // drawn. The requested scale is kept so repeated small wheel steps
            // still accumulate into a size change.
            const base = this.base_cell_size || (this.base_cell_size = old_size);
            const new_size = Math.max(1, Math.round(base * scale));
            this.scale = scale;
            if (new_size === old_size) return;

            // The world point under the cursor, before the zoom. Read off the
            // wheel event itself: a wheel before any mousemove has no stored
            // position, and NaN would poison the camera for good.
            const mx = event.offsetX, my = event.offsetY;
            const wx = (renderer.cam_x + mx) / old_size;
            const wy = (renderer.cam_y + my) / old_size;

            this.env.setCellSize(new_size);
            // Put that same world point back under the cursor.
            renderer.moveCameraTo(wx * new_size - mx, wy * new_size - my);

            if (renderer.syncOverlayTransform)
                renderer.syncOverlayTransform();
          }.bind(this);
    }

    /** A resized world's cell size is the new unzoomed size. */
    resetZoom(cell_size) {
        this.base_cell_size = cell_size;
        this.scale = 1;
    }

    /**
     * Put the world's middle in the middle of the viewport.
     *
     * Life begins at the grid's centre (WorldEnvironment.OriginOfLife), so a
     * view parked at the world's origin shows empty space on any world larger
     * than the viewport -- a 1000x10000 grid at 3px puts the organisms 1500px
     * right and 15000px down, entirely off screen, and the user sees a blank
     * canvas and reasonably concludes the simulation is broken.
     */
    resetView() {
        const renderer = this.env.renderer;
        // The canvas is the viewport now, so it carries no transform of its own.
        $('#env-canvas').css('transform', 'scale(1)');
        $('#env-canvas').css('top', '0px');
        $('#env-canvas').css('left', '0px');
        this.scale = 1;
        if (this.base_cell_size && this.base_cell_size !== renderer.cell_size) {
            this.env.setCellSize(this.base_cell_size);
        }
        if (renderer.lookAt) {
            renderer.lookAt(renderer.world_width / 2, renderer.world_height / 2);
            this.env.renderFull();
        }
        if (renderer && renderer.syncOverlayTransform)
            renderer.syncOverlayTransform();
    }

    /*
    Iterate over grid from 0,0 to env.num_cols,env.num_rows and create random walls using perlin noise to create a more organic shape.
    */
    randomizeWalls(thickness=1) {
        this.env.clearWalls();
        const noise_threshold = -0.017;
        let avg_noise = 0;
        let resolution = 20;
        Perlin.seed();

        for (let r = 0; r < this.env.num_rows; r++) {
            for (let c = 0; c < this.env.num_cols; c++) {
                let xval = c/this.env.num_cols*(resolution/this.env.renderer.cell_size*(this.env.num_cols/this.env.num_rows));
                let yval = r/this.env.num_rows*(resolution/this.env.renderer.cell_size*(this.env.num_rows/this.env.num_cols));
                let noise = Perlin.get(xval, yval);
                avg_noise += noise/(this.env.num_rows*this.env.num_cols);
                if (noise > noise_threshold && noise < noise_threshold + thickness/resolution) {
                    let cell = this.env.grid_map.cellAt(c, r);
                    if (cell != null) {
                        if(cell.owner != null) cell.owner.die();
                        this.env.changeCell(c, r, CellStates.wall, null);
                    }
                }
            }
        }
    }

    updateMouseLocation(offsetX, offsetY, clientX, clientY){
        super.updateMouseLocation(offsetX, offsetY, clientX, clientY);
    }

    mouseMove() {
        this.performModeAction();
    }

    mouseDown() {
        // anchor the drag in the same coordinate space dragScreen() measures in
        this.start_x = this.view_x;
        this.start_y = this.view_y;
        // Refresh the clone template once per press, not per mousemove: the
        // workbench stays editable while Drop is armed, so a template captured
        // when the mode was chosen would plant the creature as it was before
        // those edits.
        if (this.mode === Modes.Clone && this.control_panel && this.control_panel.engine) {
            const editor = this.control_panel.engine.organism_editor;
            if (editor) this.org_to_clone = editor.getCopyOfOrg();
        }
        this.performModeAction();
    }

    mouseUp() {

    }

    performModeAction() {
        if (WorldConfig.headless && this.mode != Modes.Drag)
            return;
        var mode = this.mode;
        var right_click = this.right_click;
        var left_click = this.left_click;
        if (mode != Modes.None && (right_click || left_click)) {
            var cell = this.cur_cell;
            if (cell == null){
                return;
            }
            switch(mode) {
                case Modes.FoodDrop:
                    if (left_click){
                        this.dropCellType(cell.col, cell.row, CellStates.food, false, CellStates.wall);
                    }
                    else if (right_click){
                        this.dropCellType(cell.col, cell.row, CellStates.empty, false, CellStates.wall);
                    }
                    break;
                case Modes.WallDrop:
                        if (left_click){
                            this.dropCellType(cell.col, cell.row, CellStates.wall, true);
                        }
                        else if (right_click){
                            this.dropCellType(cell.col, cell.row, CellStates.empty, false, CellStates.food);
                        }
                        break;
                case Modes.ClickKill:
                    this.killNearOrganisms();
                    break;

                case Modes.Select:
                    if (this.cur_org == null) {
                        this.cur_org = this.findNearOrganism();
                    }
                    if (this.cur_org != null){
                        this.control_panel.setEditorOrganism(this.cur_org);
                    }
                    break;

                case Modes.Clone:
                    if (this.org_to_clone != null){
                        this.dropOrganism(this.org_to_clone, this.mouse_c, this.mouse_r);
                    }
                    break;
                case Modes.Drag:
                    this.dragScreen();
                    break;
            }
        }
        else if (this.middle_click) {
            //drag on middle click
            this.dragScreen();
        }
    }

    dragOutside() {
        if (this.middle_click || (this.mode === Modes.Drag && (this.left_click || this.right_click)))
            this.dragScreen();
    }

    dragScreen() {
        // Viewport coords, not canvas offsets: see CanvasController.updateMouseLocation.
        if (this.view_x === undefined) return;
        if (this.start_x === undefined) { this.start_x = this.view_x; this.start_y = this.view_y; }
        const dx = this.view_x - this.start_x;
        const dy = this.view_y - this.start_y;
        if (dx === 0 && dy === 0) return;
        // Dragging right must reveal what is to the LEFT, so the camera moves
        // opposite the cursor. Screen pixels are world pixels here because zoom
        // changes the cell size rather than scaling the surface, so there is no
        // scale factor to apply.
        this.env.renderer.panBy(-dx, -dy);
        this.start_x = this.view_x;
        this.start_y = this.view_y;
        if (this.env.renderer && this.env.renderer.syncOverlayTransform)
            this.env.renderer.syncOverlayTransform();
    }

    dropOrganism(organism, col, row) {

        // close the organism and drop it in the world
        var new_org = new Organism(col, row, this.env, organism);

        if (new_org.isClear(col, row)) {
            let new_species = !FossilRecord.speciesIsExtant(new_org.species.name);
            if (new_org.species.extinct) {
                FossilRecord.resurrect(new_org.species);
            }
            else if (new_species) {
                FossilRecord.addSpeciesObj(new_org.species);
                new_org.species.start_tick = this.env.total_ticks;
                new_org.species.population = 0;
            }

            this.env.addOrganism(new_org);
            new_org.species.addPop();
            return true;
        }
        return false;
    }

    dropCellType(col, row, state, killBlocking=false, ignoreState=null) {
        for (var loc of Neighbors.inRange(WorldConfig.brush_size)){
            var c=col + loc[0];
            var r=row + loc[1];
            var cell = this.env.grid_map.cellAt(c, r);
            if (cell == null)
                continue;
            if (killBlocking && cell.owner != null){
                cell.owner.die();
            }
            else if (cell.owner != null) {
                continue;
            }
            if (ignoreState != null && cell.state == ignoreState)
                continue;
            this.env.changeCell(c, r, state, null);
        }
    }

    findNearOrganism() {
        let closest = null;
        let closest_dist = 100;
        for (let loc of Neighbors.inRange(WorldConfig.brush_size)){
            let c = this.cur_cell.col + loc[0];
            let r = this.cur_cell.row + loc[1];
            let cell = this.env.grid_map.cellAt(c, r);
            let dist = Math.abs(loc[0]) + Math.abs(loc[1]);
            if (cell != null && cell.owner != null) { 
                if (closest === null || dist < closest_dist) {
                    closest = cell.owner;
                    closest_dist = dist;
                }
            }
        }
        return closest;
    }

    killNearOrganisms() {
        for (var loc of Neighbors.inRange(WorldConfig.brush_size)){
            var c = this.cur_cell.col + loc[0];
            var r = this.cur_cell.row + loc[1];
            var cell = this.env.grid_map.cellAt(c, r);
            if (cell != null && cell.owner != null)
                cell.owner.die();
        }
    }


}

module.exports = EnvironmentController;
