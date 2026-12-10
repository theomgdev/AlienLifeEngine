

class CanvasController{
    constructor(env, canvas) {
        this.env = env;
        this.canvas = canvas;
        this.mouse_x;
        this.mouse_y;
        this.mouse_c;
        this.mouse_r;
        this.left_click = false;
        this.middle_click = false;
        this.right_click = false;
        this.cur_cell = null;
        this.cur_org = null;
        this.highlight_org = true;
        this.defineEvents();
    }

    setControlPanel(panel){
        this.control_panel = panel;
    }

    defineEvents() {
        this.canvas.addEventListener('mousemove', e => {
            this.updateMouseLocation(e.offsetX, e.offsetY, e.clientX, e.clientY)
            this.mouseMove();
        });

        this.canvas.addEventListener('mouseup', function(evt) {
            evt.preventDefault();
            this.updateMouseLocation(evt.offsetX, evt.offsetY, evt.clientX, evt.clientY)
            this.mouseUp();
            this.releaseButton(evt);
        }.bind(this));

        this.canvas.addEventListener('mousedown', function(evt) {
            evt.preventDefault();
            this.updateMouseLocation(evt.offsetX, evt.offsetY, evt.clientX, evt.clientY)
            if (evt.button == 0) 
                this.left_click = true;
            if (evt.button == 1) 
                this.middle_click = true;
            if (evt.button == 2) 
                this.right_click = true;
            this.pressed_here = true;
            this.mouseDown();
        }.bind(this));

        this.canvas.addEventListener('contextmenu', function(evt) {
            evt.preventDefault();
        });

        // Leaving keeps the buttons as they are: a drag that crosses a panel or
        // the window edge carries on through the window listeners below, and
        // mouseenter re-reads the buttons in case they were released out there.
        this.canvas.addEventListener('mouseleave', function(){
            this.env.renderer.clearAllHighlights(true);
        }.bind(this));

        window.addEventListener('mousemove', evt => {
            if (evt.target === this.canvas || !this.pressed_here) return;
            this.view_x = evt.clientX;
            this.view_y = evt.clientY;
            this.dragOutside();
        });

        window.addEventListener('mouseup', evt => {
            if (evt.target !== this.canvas) this.releaseButton(evt);
        });

        this.canvas.addEventListener('mouseenter', function(evt) {

            this.left_click   = !!(evt.buttons & 1);
            this.right_click  = !!(evt.buttons & 2);
            this.middle_click = !!(evt.buttons & 4);

            this.updateMouseLocation(evt.offsetX, evt.offsetY, evt.clientX, evt.clientY);
            this.start_x = this.view_x;
            this.start_y = this.view_y;


        }.bind(this))

    }

    /**
     * @param offsetX/offsetY  canvas-relative, for picking cells
     * @param clientX/clientY  viewport-relative, for dragging
     *
     * Dragging must not use the offset coords: panning moves the canvas, which
     * changes offsetX for a cursor that never moved, so the measured delta feeds
     * back into itself and alternates 0, d, 0, d — the canvas travels half the
     * distance and visibly twitches left/right.
     * Measured in Research/harness/ux_probe/pan_feedback.js
     */
    updateMouseLocation(offsetX, offsetY, clientX, clientY) {
        var prev_cell = this.cur_cell;
        var prev_org = this.cur_org;

        this.mouse_x = offsetX;
        this.mouse_y = offsetY;
        if (clientX !== undefined) {
            this.view_x = clientX;
            this.view_y = clientY;
        }
        var colRow = this.env.grid_map.xyToColRow(
            this.mouse_x + (this.env.renderer.cam_x || 0),
            this.mouse_y + (this.env.renderer.cam_y || 0));
        this.mouse_c = colRow[0];
        this.mouse_r = colRow[1];
        this.cur_cell = this.env.grid_map.cellAt(this.mouse_c, this.mouse_r);
        // Null over the space around the world.
        this.cur_org = this.cur_cell !== null ? this.cur_cell.owner : null;

        if (this.cur_org != prev_org || this.cur_cell != prev_cell) {
            this.env.renderer.clearAllHighlights(true);
            if (this.cur_org != null && this.highlight_org) {
                this.env.renderer.highlightOrganism(this.cur_org);
            }
            else if (this.cur_cell != null) {
                this.env.renderer.highlightCell(this.cur_cell, true);
            }
        }
    }

    releaseButton(evt) {
        if (evt.button == 0)
            this.left_click = false;
        if (evt.button == 1)
            this.middle_click = false;
        if (evt.button == 2)
            this.right_click = false;
        if (!evt.buttons) this.pressed_here = false;
    }

    /** The pointer moved off the canvas with a button still held from a press on it. */
    dragOutside() {}

    mouseMove() {
        alert("mouse move must be overridden");
    }

    mouseDown() {
        alert("mouse down must be overridden");
    }

    mouseUp(){
        alert("mouse up must be overridden")
    }
}

module.exports = CanvasController;