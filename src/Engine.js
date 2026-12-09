const WorldEnvironment = require('./Environments/WorldEnvironment');
const ControlPanel = require('./Controllers/ControlPanel');
const OrganismEditor = require('./Environments/OrganismEditor');
const ColorScheme = require('./Rendering/ColorScheme');

// If the simulation speed is below this value, a new interval will be created to handle ui rendering
// at a reasonable speed. If it is above, the simulation interval will be used to update the ui.
const min_render_speed = 60;

// Fraction of each callback the scheduler will spend simulating before yielding.
// The browser must get the main thread back to paint and handle input, and a
// tick is not interruptible, so this is a budget rather than a guarantee: one
// tick always runs, and where a single tick costs more than the budget the rate
// simply falls.
//
// Expressed as a share of the interval rather than a fixed millisecond count,
// because the interval is what the user's speed choice actually sets. A fixed
// 8-12ms ceiling silently capped a slider asking for 300 ticks/sec at about 60,
// which made the top two thirds of the control do nothing. Leaving a quarter of
// each slot free is what keeps the tab responsive while fast-forwarding.
const TICK_BUDGET_SHARE = 0.75;

// Floor under the simulation slot, in milliseconds. The browser clamps a timer
// to about 4ms, so on a heavy world a budget derived from that interval is
// smaller than one tick: the scheduler then runs its one guaranteed tick and
// waits for the next callback, which measured 98% main-thread idle at 22
// ticks/sec on a world whose ticks cost 9ms. Spending at least this long per
// callback keeps a heavy world running flat out while still returning to the
// event loop often enough to stay responsive.
const MIN_SLOT_MS = 24;

// A timer asked for less than this is clamped by the browser anyway (4ms in a
// foreground tab, far more when backgrounded), so the scheduler stops asking for
// a shorter interval and runs several ticks per callback instead.
const MIN_INTERVAL_MS = 4;

class Engine {
    constructor(){
        this.fps = 60;
        this.env = new WorldEnvironment(5);
        this.organism_editor = new OrganismEditor();
        this.controlpanel = new ControlPanel(this);
        this.colorscheme = new ColorScheme(this.env, this.organism_editor);
        this.colorscheme.loadColorScheme();
        this.env.OriginOfLife();
        
        this.sim_last_update = Date.now();
        this.sim_delta_time = 0;

        this.ui_last_update = Date.now();
        this.ui_delta_time = 0;

        this.actual_fps = 0;
        this.running = false;
        // Ticks actually executed, sampled once a second, so the readout reports
        // simulation throughput rather than how often the timer fired.
        this.ticks_this_second = 0;
        this.tick_rate_last_sample = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    }

    /**
     * Run the simulation at `fps` ticks per second, decoupled from painting.
     *
     * One tick per timer callback caps throughput at the timer's delivery rate,
     * which is not the rate that was asked for: a 4ms interval is clamped by the
     * browser and, under load, actually arrives around 70-80 times a second. The
     * scheduler therefore owes ticks against WALL-CLOCK time rather than against
     * the nominal interval, and pays as many as fit in its budget -- so a late
     * callback catches up instead of silently dropping the difference.
     */
    start(fps=60) {
        if (fps <= 0)
            fps = 1;
        this.fps = fps;
        const interval = Math.max(MIN_INTERVAL_MS, 1000 / fps);
        this.tick_debt = 0;
        this.tick_debt_last = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        this.sim_loop = setInterval(()=>{
            this.updateSimDeltaTime();
            this.runTicks(interval);
            if (this.ui_loop == null) {
                this.necessaryUpdate();
            }
        }, interval);
        this.running = true;
        if (this.fps >= min_render_speed) {
            if (this.ui_loop != null) {
                clearInterval(this.ui_loop);
                this.ui_loop = null;
            }
        }
        else
            this.setUiLoop();
    }

    /**
     * Advance the world as far as the requested rate asks and the budget allows.
     */
    runTicks(interval) {
        // performance.now rather than Date.now: its millisecond resolution read
        // zero elapsed between fast callbacks, so the debt never grew, the
        // "at least one tick" rule carried the loop, and the rate overshot the
        // slider by running until the deadline instead of to the owed count.
        const clock = (typeof performance !== 'undefined' && performance.now)
            ? () => performance.now() : () => Date.now();
        const started = clock();
        // Elapsed time, not the requested interval: the browser delivers a 4ms
        // timer far more slowly than asked, so crediting the nominal interval
        // owed barely one tick per callback and pinned the rate to the timer's
        // delivery rate whatever the slider said.
        let elapsed = started - this.tick_debt_last;
        this.tick_debt_last = started;
        // A long stall (a backgrounded tab, a resize) must not bank thousands of
        // ticks that then run as one unresponsive block.
        if (elapsed > 250) elapsed = 250;
        this.tick_debt += (this.fps * elapsed) / 1000;
        if (this.tick_debt < 1) return;
        const deadline = started + Math.max(MIN_SLOT_MS, interval * TICK_BUDGET_SHARE);
        // Ticks owed by the clock, so the loop stops at the requested rate even
        // when the budget would allow more: at the 4ms interval floor the
        // deadline alone let a cheap world run three times the asked-for rate.
        let owed = Math.floor(this.tick_debt);
        let ran = 0;
        // At least one tick, so the simulation cannot stall outright on a world
        // whose single tick exceeds the whole budget.
        do {
            this.env.update(this.sim_delta_time);
            ran++;
            this.tick_debt--;
            owed--;
        } while (owed >= 1 && clock() < deadline);
        // Unfinished debt is dropped rather than carried: a world that cannot
        // keep up would otherwise accumulate an unpayable backlog and spend
        // every later callback at the budget ceiling.
        if (this.tick_debt > 1) this.tick_debt = 0;
        this.ticks_this_second += ran;
        const now = clock();
        const sample_ms = now - this.tick_rate_last_sample;
        if (sample_ms >= 1000) {
            this.actual_fps = (this.ticks_this_second * 1000) / sample_ms;
            this.ticks_this_second = 0;
            this.tick_rate_last_sample = now;
        }
    }
    
    stop() {
        clearInterval(this.sim_loop);
        this.running = false;
        this.setUiLoop();
    }

    restart(fps) {
        clearInterval(this.sim_loop);
        this.start(fps);
    }

    /**
     * Drive the UI on its own timer, for speeds too slow to paint from the sim.
     *
     * Clears any previous loop first: this runs on every restart, so a slider
     * drag through the slow range used to leave one live interval per step, all
     * of them calling necessaryUpdate on the same engine.
     */
    setUiLoop() {
        if (this.ui_loop != null)
            clearInterval(this.ui_loop);
        this.ui_loop = setInterval(()=> {
            this.updateUIDeltaTime();
            this.necessaryUpdate();
        }, 1000/min_render_speed);
    }

    updateSimDeltaTime() {
        this.sim_delta_time = Date.now() - this.sim_last_update;
        this.sim_last_update = Date.now();
        if (!this.ui_loop) // if the ui loop isn't running, use the sim delta time
            this.ui_delta_time = this.sim_delta_time;
    }

    updateUIDeltaTime() {
        this.ui_delta_time = Date.now() - this.ui_last_update;
        this.ui_last_update = Date.now();
    }

    necessaryUpdate() {
        this.env.render();
        this.controlpanel.update(this.ui_delta_time);
        this.organism_editor.update();
    }

}

module.exports = Engine;
