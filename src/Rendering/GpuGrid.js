// Draws the world grid with WebGPU, for worlds too big to repaint square by
// square.
//
// The 2D renderer pays one fillRect per changed square and one per visible
// square on every pan or zoom, so its cost follows how busy and how big the
// view is. Here every frame uploads the visible window of the grid's state ids
// as a texture and one full-screen pass colours each pixel from it, so a
// crowded million-square view costs the same as an empty one.
//
// The 2D canvas stays on top, transparent, for highlights; the collective
// overlay is untouched. Without WebGPU, or if the device is lost, the 2D
// renderer carries on alone.
const CellStates = require('../Organism/Cell/CellStates');
const { OUTSIDE_WORLD_COLOR } = require('./Renderer');

const SHADER = /* wgsl */`
struct U {
    cam: vec2f, size: f32, eye: f32,
    win0: vec2f, world: vec2f,
    outside: vec4f, slit: vec4f,
    pal: array<vec4f, 16>,
};
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var ids: texture_2d<u32>;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
    return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let w = floor(pos.xy) + u.cam;
    let cr = floor(w / u.size);
    if (w.x < 0.0 || w.y < 0.0 || cr.x >= u.world.x || cr.y >= u.world.y) { return u.outside; }
    let v = textureLoad(ids, vec2i(cr - u.win0), 0).r;
    let id = v & 15u;
    var c = u.pal[id];
    // The eye's slit, as Eye.render draws it: a bar rotated with the eye's
    // absolute direction, packed into the id's high bits.
    if (f32(id) == u.eye && u.size > 1.0) {
        let half = u.size * 0.5;
        let q = w + 0.5 - (cr * u.size + half);
        let d = v >> 4u;
        var l = q;
        if (d == 1u) { l = vec2f(q.y, -q.x); }
        else if (d == 2u) { l = -q; }
        else if (d == 3u) { l = vec2f(-q.y, q.x); }
        let x0 = -u.size / 8.0;
        if (l.x >= x0 && l.x < x0 + u.size / 4.0 && l.y >= -half && l.y < u.size / 4.0) { c = u.slit; }
    }
    return c;
}
`;

const UNIFORM_BYTES = 320;

class GpuGrid {
    /**
     * A grid drawer under `renderer`'s canvas, or null without WebGPU. Opt out
     * with ?canvas2d in the page address.
     */
    static async create(renderer) {
        if (typeof navigator === 'undefined' || !navigator.gpu) return null;
        if (typeof location !== 'undefined' && /[?&]canvas2d\b/.test(location.search)) return null;
        try {
            const adapter = await navigator.gpu.requestAdapter();
            if (!adapter) return null;
            const device = await adapter.requestDevice();
            return new GpuGrid(device, renderer);
        } catch (e) {
            return null;
        }
    }

    constructor(device, renderer) {
        this.device = device;
        this.renderer = renderer;
        const under = renderer.canvas;
        const c = document.createElement('canvas');
        c.id = under.id + '-gpu';
        c.style.position = 'absolute';
        c.style.pointerEvents = 'none';
        under.parentElement.insertBefore(c, under);
        this.canvas = c;

        this.format = navigator.gpu.getPreferredCanvasFormat();
        this.ctx = c.getContext('webgpu');
        this.ctx.configure({ device, format: this.format, alphaMode: 'opaque' });

        const module = device.createShaderModule({ code: SHADER });
        this.pipeline = device.createRenderPipeline({
            layout: 'auto',
            vertex: { module, entryPoint: 'vs' },
            fragment: { module, entryPoint: 'fs', targets: [{ format: this.format }] },
            primitive: { topology: 'triangle-list' },
        });
        this.uniform = device.createBuffer({
            size: UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        this.u = new Float32Array(UNIFORM_BYTES / 4);
        this.tex = null;
        this.staging = null;
        this.palette_key = '';
        this.lost = false;
        device.lost.then(() => { this.lost = true; renderer.dropGpu(); });
    }

    /** Follow the 2D canvas's size and place. */
    fit() {
        const under = this.renderer.canvas, c = this.canvas;
        if (c.width !== under.width) c.width = under.width;
        if (c.height !== under.height) c.height = under.height;
        c.style.left = under.offsetLeft + 'px';
        c.style.top = under.offsetTop + 'px';
        c.style.width = under.offsetWidth + 'px';
        c.style.height = under.offsetHeight + 'px';
    }

    /** CSS colours as the shader wants them, re-read only when a colour changes. */
    _palette() {
        const states = CellStates.all;
        const key = states.map((s) => s.color).join() + CellStates.eye.slit_color;
        if (key === this.palette_key) return;
        this.palette_key = key;
        const probe = document.createElement('canvas').getContext('2d');
        const rgba = (css, out, at) => {
            probe.fillStyle = '#000';
            probe.fillStyle = css;
            const hex = probe.fillStyle;   // normalised to #rrggbb
            for (let i = 0; i < 3; i++) out[at + i] = parseInt(hex.substr(1 + 2 * i, 2), 16) / 255;
            out[at + 3] = 1;
        };
        rgba(OUTSIDE_WORLD_COLOR, this.u, 8);
        rgba(CellStates.eye.slit_color, this.u, 12);
        for (const s of states) rgba(s.color, this.u, 16 + 4 * s.id);
    }

    /** Draw the renderer's view of `grid`. */
    draw(grid) {
        if (this.lost) return;
        const r = this.renderer, size = r.cell_size;
        this.fit();
        const cols = grid.cols, rows = grid.rows, ids = grid.state_ids;
        const c0 = Math.max(0, Math.floor(r.cam_x / size));
        const r0 = Math.max(0, Math.floor(r.cam_y / size));
        const c1 = Math.min(cols, Math.ceil((r.cam_x + r.width) / size) + 1);
        const r1 = Math.min(rows, Math.ceil((r.cam_y + r.height) / size) + 1);
        const ww = Math.max(1, c1 - c0), wh = Math.max(1, r1 - r0);

        if (!this.tex || this.tex.width !== ww || this.tex.height !== wh) {
            if (this.tex) this.tex.destroy();
            this.tex = this.device.createTexture({ size: [ww, wh], format: 'r8uint',
                usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
            this.staging = new Uint8Array(ww * wh);
            this.bind = this.device.createBindGroup({ layout: this.pipeline.getBindGroupLayout(0),
                entries: [{ binding: 0, resource: { buffer: this.uniform } },
                    { binding: 1, resource: this.tex.createView() }] });
        }
        const st = this.staging;
        if (c1 > c0 && r1 > r0) {
            const eye_id = CellStates.eye.id;
            for (let row = r0; row < r1; row++) {
                const src = row * cols, dst = (row - r0) * ww;
                st.set(ids.subarray(src + c0, src + c1), dst);
                if (size > 1) {
                    // Eyes carry their direction in the high bits.
                    for (let i = dst, e = dst + (c1 - c0); i < e; i++) {
                        if (st[i] !== eye_id) continue;
                        const body = grid.bodies.get(src + c0 + (i - dst));
                        if (body !== undefined) st[i] |= body.getAbsoluteDirection() << 4;
                    }
                }
            }
            this.device.queue.writeTexture({ texture: this.tex }, st, { bytesPerRow: ww }, [ww, wh]);
        }

        this._palette();
        const u = this.u;
        u[0] = r.cam_x; u[1] = r.cam_y; u[2] = size; u[3] = CellStates.eye.id;
        u[4] = c0; u[5] = r0; u[6] = cols; u[7] = rows;
        this.device.queue.writeBuffer(this.uniform, 0, u);

        const enc = this.device.createCommandEncoder();
        const pass = enc.beginRenderPass({ colorAttachments: [{
            view: this.ctx.getCurrentTexture().createView(),
            loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }] });
        pass.setPipeline(this.pipeline);
        pass.setBindGroup(0, this.bind);
        pass.draw(3);
        pass.end();
        this.device.queue.submit([enc.finish()]);
    }

    destroy() {
        if (this.tex) this.tex.destroy();
        this.canvas.remove();
        this.device.destroy();
    }
}

module.exports = GpuGrid;
