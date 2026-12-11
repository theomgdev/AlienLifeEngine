// The Rust/WebAssembly kernel (kernel/), and views onto its memory.
//
// Buffers the kernel works on live inside its linear memory. That memory grows
// on allocation and every typed-array view onto the old buffer goes dead when it
// does, so owners keep a pointer and re-derive their views whenever buffer()
// stops being the buffer they were made from.
const WASM_BASE64 = require('./kernel_wasm');

let exports_ = null;
// memory.buffer is a getter that costs a lookup per view check. Only an
// allocation can grow the memory, so the buffer is re-read there.
let buf_ = null;

function wasmBytes() {
    if (typeof Buffer !== 'undefined') return Buffer.from(WASM_BASE64, 'base64');
    const bin = atob(WASM_BASE64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

function adopt(module) {
    exports_ = new WebAssembly.Instance(module, {}).exports;
    buf_ = exports_.memory.buffer;
}

const Kernel = {
    /**
     * Compile off the main thread's critical path. The page awaits this before
     * building the engine; browsers refuse synchronous compiles of all but tiny
     * modules on the main thread.
     */
    ready() {
        if (exports_) return Promise.resolve();
        return WebAssembly.compile(wasmBytes()).then(adopt);
    },

    /** The kernel's exports, compiled synchronously on first use outside a page. */
    get k() {
        if (exports_ === null) adopt(new WebAssembly.Module(wasmBytes()));
        return exports_;
    },

    buffer() { return buf_ !== null ? buf_ : this.k.memory.buffer; },

    alloc(bytes) {
        const ptr = this.k.kernel_alloc(bytes);
        buf_ = exports_.memory.buffer;
        return ptr;
    },
    free(ptr, bytes) { if (ptr) this.k.kernel_free(ptr, bytes); },

    f32(ptr, len) { return new Float32Array(this.buffer(), ptr, len); },
    f64(ptr, len) { return new Float64Array(this.buffer(), ptr, len); },
    i32(ptr, len) { return new Int32Array(this.buffer(), ptr, len); },
    u8(ptr, len) { return new Uint8Array(this.buffer(), ptr, len); },
};

module.exports = Kernel;
