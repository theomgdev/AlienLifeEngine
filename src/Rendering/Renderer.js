// const CellTypes = require("../Organism/Cell/CellTypes");
const CellStates = require("../Organism/Cell/CellStates");
const Directions = require("../Organism/Directions");

// Renderer controls access to a canvas. There is one renderer for each canvas
class Renderer {
    /**
     * @param viewport  the canvas always fills its container and the world moves
     *                  inside it, so the empty space around a small or zoomed-out
     *                  world still takes the pointer. The editor's fixed-size
     *                  workbench leaves this off.
     */
    constructor(canvas_id, container_id, cell_size, viewport=false) {
        this.cell_size = cell_size;
        this.container_id = container_id;
        this.viewport = viewport;
        this.canvas = document.getElementById(canvas_id);
        this.ctx = this.canvas.getContext("2d");
        this.fillWindow(container_id)
		this.height = this.canvas.height;
        this.width = this.canvas.width;
        this.cells_to_render = new Set();
        // Squares marked for repaint by position rather than by object, so a grid
        // write in the tick loop costs one integer instead of a materialised cell.
        this.indices_to_render = new Set();
        // The grid being drawn. Packing an index needs its column count, and
        // keeping a copy of that count here would be a second source of truth
        // that every resize path has to remember to update.
        this.grid_map = null;
        this.cells_to_highlight = new Set();
        this.highlighted_cells = new Set();
        // With a GpuGrid the squares are drawn under this canvas, which then
        // holds only highlights; hl_drawn says which squares carry one, so a
        // square that changes can drop its stale highlight like a 2D repaint
        // would, without a clearRect for every square that moved.
        this.gpu = null;
        this.gpu_dirty = false;
        this.hl_drawn = new Set();
        if (viewport && typeof window !== 'undefined')
            window.addEventListener('resize', () => this.fitViewport());
    }

    /** Follow the container's size without touching the world. */
    fitViewport() {
        this.view_height = $('#'+this.container_id).height();
        this.view_width = $('#'+this.container_id).width();
        this.fillShape(this.world_height, this.world_width);
    }

    fillWindow(container_id) {
        // The container is the viewport, and it caps the canvas: fillShape is
        // also called with world dimensions by resizeGridColRow, and a canvas
        // sized to a large world cannot be allocated at all.
        this.view_height = $('#'+container_id).height();
        this.view_width = $('#'+container_id).width();
        this.fillShape(this.view_height, this.view_width);
    }

    /**
     * Size the canvas to the VIEWPORT, not to the world.
     *
     * A world-sized canvas is what put large worlds out of reach: 1000x10000 at
     * 3px is 90 Mpx and 343 MB, which the compositor then moves every frame, and
     * 10000x10000 would need 3.4 GB and simply fails to allocate. A viewport
     * canvas is 2.9 MB whatever the world measures, so cost follows what is on
     * screen instead of what exists.
     *
     * The world is reached through the camera offset below rather than by making
     * the surface big enough to hold it.
     */
    /** Hand square drawing to a GpuGrid. */
    useGpu(gpu) {
        this.gpu = gpu;
        this.renderFullGrid(this.grid_map);
    }

    /** Back to 2D, e.g. when the GPU device is lost. */
    dropGpu() {
        if (!this.gpu) return;
        this.gpu.canvas.remove();
        this.gpu = null;
        this.hl_drawn.clear();
        if (this.grid_map) this.renderFullGrid(this.grid_map);
    }

    /**
     * Ask for a GPU frame. Scheduled on the display rather than drawn by the
     * caller, because the grid changes many times between two frames and a
     * zoom while paused has no render tick to piggyback on.
     */
    _markGpu() {
        this.gpu_dirty = true;
        if (!this._raf) this._raf = requestAnimationFrame(() => { this._raf = 0; this.present(); });
    }

    /** Push this frame's squares to the GPU, if it draws them and they changed. */
    present() {
        if (this.gpu && this.gpu_dirty && this.grid_map) {
            this.gpu_dirty = false;
            this.gpu.draw(this.grid_map);
        }
    }

    fillShape(height, width) {
        const max_w = Math.floor(this.viewport ? this.view_width : Math.min(width, this.view_width || width));
        const max_h = Math.floor(this.viewport ? this.view_height : Math.min(height, this.view_height || height));
        // Assigning a canvas dimension wipes it even when the value is unchanged.
        if (this.canvas.width !== max_w) this.canvas.width = max_w;
        if (this.canvas.height !== max_h) this.canvas.height = max_h;
        this.height = this.canvas.height;
        this.width = this.canvas.width;
        // World extent in pixels, which the camera clamps panning against.
        this.world_width = width;
        this.world_height = height;
        if (this.cam_x === undefined) { this.cam_x = 0; this.cam_y = 0; }
        this.view_dirty = true;
        this.clampCamera();
    }

    /**
     * Top-left world pixel the viewport is showing.
     *
     * A viewport canvas lets the world travel until half of it, or half the
     * screen, is still showing: a hard stop at the world's edge would make a
     * cursor-anchored zoom slide sideways near an edge and leave a zoomed-out
     * world pinned in place. Otherwise the camera stays inside the world.
     *
     * Always a whole pixel. A fractional camera puts every square on a
     * half-covered pixel edge, and repainting a square then leaves the blended
     * edge of what was there before as a faint one-pixel outline.
     */
    clampCamera() {
        const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
        if (this.viewport) {
            const keep_x = Math.min(this.world_width, this.width) / 2;
            const keep_y = Math.min(this.world_height, this.height) / 2;
            this.cam_x = clamp(this.cam_x, keep_x - this.width, this.world_width - keep_x);
            this.cam_y = clamp(this.cam_y, keep_y - this.height, this.world_height - keep_y);
        } else {
            const slack_x = this.world_width - this.width;
            const slack_y = this.world_height - this.height;
            this.cam_x = slack_x <= 0 ? slack_x / 2 : clamp(this.cam_x, 0, slack_x);
            this.cam_y = slack_y <= 0 ? slack_y / 2 : clamp(this.cam_y, 0, slack_y);
        }
        this.cam_x = Math.round(this.cam_x);
        this.cam_y = Math.round(this.cam_y);
    }

    /**
     * Aim the camera, and mark the surface stale if it actually moved.
     *
     * The staleness test lives here rather than in clampCamera, which runs after
     * cam_x has already been written and so cannot see where the camera was.
     */
    moveCameraTo(x, y) {
        const px = this.cam_x, py = this.cam_y;
        this.cam_x = x;
        this.cam_y = y;
        this.clampCamera();
        if (this.cam_x !== px || this.cam_y !== py) this.view_dirty = true;
    }

    /** Put the camera on a world pixel, centring the viewport there. */
    lookAt(world_x, world_y) {
        this.moveCameraTo(world_x - this.width / 2, world_y - this.height / 2);
    }

    panBy(dx, dy) {
        this.moveCameraTo(this.cam_x + dx, this.cam_y + dy);
    }

    /** Is this world pixel rect inside the viewport at all? */
    inView(x, y, size) {
        return x + size > this.cam_x && x < this.cam_x + this.width
            && y + size > this.cam_y && y < this.cam_y + this.height;
    }

    clear() {
        this.ctx.fillStyle = 'white';
        this.ctx.fillRect(0, 0, this.width, this.height);
    }

    /**
     * Repaint every square from the grid's state mirror.
     *
     * One fill for the background, then a rect only where a square is not empty.
     * Per-square fillRect over the whole grid measured 3.5 seconds on a
     * 1000x10000 world -- enough to hang the tab on every resize -- and nearly
     * all of that work painted empty squares the background already covers.
     *
     * Reads ids rather than cell objects, and carries one reusable stub for the
     * draw calls, so a repaint neither materialises the lazy cell objects nor
     * allocates per square. A square's x/y follow from its position, which is
     * all a state's render() needs.
     */
    renderFullGrid(grid_map) {
        if (this.gpu) {
            this.ctx.clearRect(0, 0, this.width, this.height);
            this.hl_drawn.clear();
            this._markGpu();
            return;
        }
        const cols = grid_map.cols, rows = grid_map.rows;
        const ids = grid_map.state_ids;
        const size = this.cell_size;
        const empty_id = CellStates.empty.id;

        // The world's own background only where the world is; the space around
        // it is a shade darker so its edge stays visible when zoomed out.
        const wx0 = Math.max(0, -this.cam_x), wy0 = Math.max(0, -this.cam_y);
        const wx1 = Math.min(this.width, this.world_width - this.cam_x);
        const wy1 = Math.min(this.height, this.world_height - this.cam_y);
        this.ctx.fillStyle = OUTSIDE_WORLD_COLOR;
        this.ctx.fillRect(0, 0, this.width, this.height);
        this.ctx.fillStyle = CellStates.empty.color;
        if (wx1 > wx0 && wy1 > wy0) this.ctx.fillRect(wx0, wy0, wx1 - wx0, wy1 - wy0);

        // Only the squares the viewport covers. A full-world sweep is unbounded
        // work for a bounded result: at 1000x10000 it visited ten million
        // squares to paint the few thousand that can be seen.
        const c0 = Math.max(0, Math.floor(this.cam_x / size));
        const r0 = Math.max(0, Math.floor(this.cam_y / size));
        const c1 = Math.min(cols, Math.ceil((this.cam_x + this.width) / size) + 1);
        const r1 = Math.min(rows, Math.ceil((this.cam_y + this.height) / size) + 1);

        const stub = this._full_stub
            || (this._full_stub = { x: 0, y: 0, col: 0, row: 0, cell_owner: null, owner: null, state: null });
        const by_id = CellStates.by_id;
        const bodies = grid_map.bodies;
        for (let r = r0; r < r1; r++) {
            const rowOff = r * cols;
            stub.row = r;
            stub.y = r * size - this.cam_y;
            for (let c = c0; c < c1; c++) {
                const idx = rowOff + c;
                const id = ids[idx];
                if (id === empty_id) continue;
                stub.col = c;
                stub.x = c * size - this.cam_x;
                // The eye's render reads cell_owner to pick a rotation.
                const body = bodies.get(idx);
                stub.cell_owner = body === undefined ? null : body;
                stub.owner = body === undefined ? null : body.org;
                const state = by_id[id];
                stub.state = state;
                state.render(this.ctx, stub, size);
            }
        }
    }

    renderCells() {
        for (var cell of this.cells_to_render) {
            this.renderCell(cell);
        }
        this.cells_to_render.clear();
        // Indices are drawn from the grid's mirror and occupant map, once per
        // frame and only for squares still inside the viewport, without ever
        // materialising a cell object.
        if (this.indices_to_render.size > 0 && this.gpu) {
            this._markGpu();
            if (this.hl_drawn.size > 0) {
                const size = this.cell_size, stride = this.grid_map.cols;
                for (const idx of this.indices_to_render) {
                    if (!this.hl_drawn.delete(idx)) continue;
                    const col = idx % stride, row = (idx - col) / stride;
                    this.ctx.clearRect(col * size - this.cam_x, row * size - this.cam_y, size, size);
                }
            }
            this.indices_to_render.clear();
        }
        if (this.indices_to_render.size > 0) {
            const grid = this.grid_map;
            if (grid !== null) {
                const size = this.cell_size, stride = grid.cols;
                const stub = this._draw_stub
                    || (this._draw_stub = { x: 0, y: 0, col: 0, row: 0, cell_owner: null, owner: null, state: null });
                for (const idx of this.indices_to_render) {
                    const col = idx % stride, row = (idx - col) / stride;
                    if (!this.inViewColRow(col, row)) continue;
                    const body = grid.bodies.get(idx);
                    stub.x = col * size - this.cam_x;
                    stub.y = row * size - this.cam_y;
                    stub.col = col;
                    stub.row = row;
                    stub.cell_owner = body === undefined ? null : body;
                    stub.owner = body === undefined ? null : body.org;
                    stub.state = CellStates.by_id[grid.state_ids[idx]];
                    stub.state.render(this.ctx, stub, size);
                }
            }
            this.indices_to_render.clear();
        }
    }

    /** Viewport test in grid coordinates, so a cull needs no cell object. */
    inViewColRow(col, row) {
        const size = this.cell_size;
        return this.inView(col * size, row * size, size);
    }

    /**
     * Draw the collective field as soft organic blobs on a dedicated canvas
     * stacked above the grid.
     *
     * This is the hive mind made visible: each organism deposits its shared state
     * into a disc around itself, so populations grow smooth coloured territories
     * and you can watch thought spread across the map. Hue now says WHICH BAND a
     * region is thinking on and alpha says how strongly, so two lineages sharing
     * ground on different channels read as two colours overlapping rather than one
     * averaged smear -- the tuning behaviour is the thing worth seeing.
     *
     * Where bands overlap the loudest one owns the pixel. Blending them would mix
     * toward grey exactly where the interesting thing is happening, and a hue is
     * not a quantity that averages meaningfully anyway.
     *
     * The field data is circular (see CollectiveField), so the drawing must be too:
     * painting one flat rect per tile produced a hard-edged chessboard regardless.
     * Instead the field is rasterised into a small ImageData (one pixel per tile)
     * and then scaled up with the browser's own bilinear filter, which turns the
     * tile grid into gradients for free. One putImageData plus one drawImage, so it
     * is also cheaper than the per-tile fillRect loop it replaces.
     *
     * Only live tiles are visited, per band, so an empty world costs the clear and
     * nothing else -- the same reason commit() keeps a live list.
     */
    renderCollectiveOverlay(field) {
        const o = this._ensureOverlay();
        if (!o) return;
        const tc = field.tile_cols, tr = field.tile_rows;

        // (re)allocate the small scratch buffer when the field shape changes
        if (!o.buf || o.buf.width !== tc || o.buf.height !== tr) {
            o.buf = document.createElement('canvas');
            o.buf.width = tc;
            o.buf.height = tr;
            o.bufCtx = o.buf.getContext('2d');
            o.img = o.bufCtx.createImageData(tc, tr);
            // Per-tile winning intensity, so a later band only overwrites a pixel
            // it is actually louder than. Kept alongside the ImageData because it
            // has the same lifetime and the same shape.
            o.best = new Float32Array(tc * tr);
        }

        const data = o.img.data;
        const best = o.best;
        data.fill(0);
        best.fill(0);
        const bands = field.planes ? field.planes.length : 0;
        let any = false;
        for (let band = 0; band < bands; band++) {
            const load = field.bandLoad(band);
            if (load === 0) continue;
            // The band's own colour: spread the 21 channels around the wheel so
            // neighbouring bands are neighbouring hues and a lineage drifting one
            // band over is visibly a small move.
            const rgb = hslToRgb(band / bands, 0.95, 0.58);
            const plane = field.planes[band];
            const live = plane.live, inten = plane.inten;
            for (let idx = 0; idx < load; idx++) {
                const t = live[idx];
                const intensity = inten[t];
                if (intensity < 0.002) continue;     // too quiet to show
                if (intensity <= best[t]) continue;  // a louder band already owns it
                best[t] = intensity;
                any = true;
                const p = t * 4;
                data[p] = rgb[0];
                data[p + 1] = rgb[1];
                data[p + 2] = rgb[2];
                data[p + 3] = Math.min(133, 17 + intensity * 322) | 0;
            }
        }

        const ctx = o.ctx;
        ctx.clearRect(0, 0, o.canvas.width, o.canvas.height);
        if (!any) return;
        o.bufCtx.putImageData(o.img, 0, 0);
        // bilinear upscale: this is what turns tiles into blobs
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        // Offset by the camera like every other square on this surface.
        ctx.drawImage(o.buf, 0, 0, tc, tr,
                      -this.cam_x, -this.cam_y, tc * field.tile_size * this.cell_size,
                            tr * field.tile_size * this.cell_size);
    }

    clearCollectiveOverlay() {
        if (this._overlay) {
            this._overlay.ctx.clearRect(0, 0, this._overlay.canvas.width, this._overlay.canvas.height);
        }
    }

    /**
     * Copy the grid canvas's CSS transform onto the overlay.
     *
     * Called from the zoom handler and resetView rather than from render(), because
     * getComputedStyle forces a style recalc and render() runs every frame — and
     * because zooming while paused produces no render tick at all, which is exactly
     * how the overlay used to drift out of alignment on zoom while panning stayed
     * correct (panning moves offsetLeft/Top, which the per-frame sync does pick up).
     */
    syncOverlayTransform() {
        const o = this._overlay;
        if (!o || typeof window === 'undefined' || !window.getComputedStyle) return;
        const cs = window.getComputedStyle(this.canvas);
        o.canvas.style.transform = cs.transform;
        o.canvas.style.transformOrigin = cs.transformOrigin;
        o.canvas.style.top = cs.top;
        o.canvas.style.left = cs.left;
        o.tf = cs.transform;
        o.org = cs.transformOrigin;
    }

    _ensureOverlay() {
        if (typeof document === 'undefined' || !this.canvas) return null;
        let created = false;
        if (!this._overlay) {
            const c = document.createElement('canvas');
            c.id = this.canvas.id + '-collective';
            c.style.position = 'absolute';
            c.style.pointerEvents = 'none';   // never steal clicks from the grid
            if (this.canvas.parentElement) this.canvas.parentElement.appendChild(c);
            this._overlay = { canvas: c, ctx: c.getContext('2d'), tf: '', org: '' };
            created = true;
        }
        const o = this._overlay;
        // Cheap per-frame sync: size and pan position. These are plain layout reads
        // that do not need a style recalc.
        if (o.canvas.width !== this.canvas.width) o.canvas.width = this.canvas.width;
        if (o.canvas.height !== this.canvas.height) o.canvas.height = this.canvas.height;
        o.canvas.style.left = this.canvas.offsetLeft + 'px';
        o.canvas.style.top = this.canvas.offsetTop + 'px';
        o.canvas.style.width = this.canvas.offsetWidth + 'px';
        o.canvas.style.height = this.canvas.offsetHeight + 'px';
        // Zoom is pushed in by the zoom handler; sync once on creation so an overlay
        // enabled mid-session picks up the current zoom level.
        if (created) this.syncOverlayTransform();
        return o;
    }

    renderCell(cell) {
        const size = this.cell_size;
        // Cell x/y are world pixels; the viewport is a window onto them, so a
        // cell outside it is not drawn at all rather than drawn off-surface.
        if (!this.inView(cell.x, cell.y, size)) return;
        if (this.gpu) {
            // The square itself is the GPU's; only a highlight here is ours.
            this.ctx.clearRect(cell.x - this.cam_x, cell.y - this.cam_y, size, size);
            if (this.grid_map) this.hl_drawn.delete(cell.row * this.grid_map.cols + cell.col);
            this._markGpu();
            return;
        }
        const stub = this._draw_stub
            || (this._draw_stub = { x: 0, y: 0, col: 0, row: 0, cell_owner: null, owner: null, state: null });
        stub.x = cell.x - this.cam_x;
        stub.y = cell.y - this.cam_y;
        stub.col = cell.col;
        stub.row = cell.row;
        // The eye draws itself rotated by its owner's heading, so a stub without
        // cell_owner throws inside render() and takes the whole tick with it.
        stub.cell_owner = cell.cell_owner;
        stub.owner = cell.owner;
        stub.state = cell.state;
        cell.state.render(this.ctx, stub, size);
    }

    renderOrganism(org) {
        for(var org_cell of org.anatomy.cells) {
            var cell = org.getRealCell(org_cell);
            this.renderCell(cell);
        }
    }

    addToRender(cell) {
        if (this.highlighted_cells.has(cell)){
            this.cells_to_highlight.add(cell);
        }
        this.cells_to_render.add(cell);
    }

    /**
     * Mark a square for repainting by position, without materialising its cell.
     *
     * Grid writes go through here. Asking the grid for a cell object just to put
     * it in the render set allocated on every write in the tick loop, which the
     * headless path avoided entirely -- that is most of why the same world ran
     * several times faster in node than in the browser. The object is only needed
     * when the square is actually painted, so the set holds packed indices and
     * renderCells resolves them once per frame.
     */
    addIndexToRender(col, row) {
        const grid = this.grid_map;
        if (grid === null) return;
        this.indices_to_render.add(row * grid.cols + col);
    }

    renderHighlights() {
        for (var cell of this.cells_to_highlight) {
            this.renderCellHighlight(cell);
            this.highlighted_cells.add(cell);
        }
        this.cells_to_highlight.clear();
        
    }

    highlightOrganism(org) {
        for(var org_cell of org.anatomy.cells) {
            var cell = org.getRealCell(org_cell);
            this.cells_to_highlight.add(cell);
        }
    }

    highlightCell(cell) {
        this.cells_to_highlight.add(cell);
    }

    renderCellHighlight(cell, color="yellow") {
        this.renderCell(cell);
        this.ctx.fillStyle = color;
        this.ctx.globalAlpha = 0.5;
        this.ctx.fillRect(cell.x - this.cam_x, cell.y - this.cam_y, this.cell_size, this.cell_size);
        this.ctx.globalAlpha = 1;
        this.highlighted_cells.add(cell);
        if (this.gpu && this.grid_map) this.hl_drawn.add(cell.row * this.grid_map.cols + cell.col);
    }

    clearAllHighlights(clear_to_highlight=false) {
        for (var cell of this.highlighted_cells) {
            this.renderCell(cell);
        }
        this.highlighted_cells.clear();
        if (clear_to_highlight) {
            this.cells_to_highlight.clear();
        }
    }
}

const OUTSIDE_WORLD_COLOR = '#080B0E';

// HSL -> RGB, needed because the overlay writes raw pixels into an ImageData
// buffer instead of going through ctx.fillStyle colour strings.
function hslToRgb(h, s, l) {
    let r, g, b;
    if (s === 0) {
        r = g = b = l;
    } else {
        const hue2rgb = (p, q, t) => {
            if (t < 0) t += 1;
            if (t > 1) t -= 1;
            if (t < 1 / 6) return p + (q - p) * 6 * t;
            if (t < 1 / 2) return q;
            if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
            return p;
        };
        const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
        const p = 2 * l - q;
        r = hue2rgb(p, q, h + 1 / 3);
        g = hue2rgb(p, q, h);
        b = hue2rgb(p, q, h - 1 / 3);
    }
    return [(r * 255) | 0, (g * 255) | 0, (b * 255) | 0];
}

module.exports = Renderer;
module.exports.OUTSIDE_WORLD_COLOR = OUTSIDE_WORLD_COLOR;
