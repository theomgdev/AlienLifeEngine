const WorldEnvironment = require('./Environments/WorldEnvironment');
const ControlPanel = require('./Controllers/ControlPanel');
const OrganismEditor = require('./Environments/OrganismEditor');
const ColorScheme = require('./Rendering/ColorScheme');

// If the simulation speed is below this value, a new interval will be created to handle ui rendering
// at a reasonable speed. If it is above, the simulation interval will be used to update the ui.
const min_render_speed = 60;

// Milliseconds of simulation the scheduler will run inside one callback before
// yielding, whatever the requested rate. The browser must get the main thread
// back to paint and to handle input, and a tick is not interruptible, so this is
// a budget rather than a guarantee: one tick always runs, and at populations
// where a single tick costs more than the budget the rate simply falls.
const TICK_BUDGET_MS = 8;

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
        this.tick_rate_last_sample = Date.now();
    }

    /**
     * Run the simulation at `fps` ticks per second, decoupled from painting.
     *
     * One tick per timer callback caps throughput at the timer's rate no matter
     * how cheap a tick is: at a 16.7ms interval a 0.5ms tick leaves the engine
     * idle 97% of the time, and asking for 1000 fps cannot beat the browser's
     * ~4ms clamp. The scheduler therefore asks for a coarse interval and runs as
     * many ticks as fit in TICK_BUDGET_MS, which also means a heavy world
     * degrades by running fewer ticks rather than by queueing callbacks it can
     * never finish.
     */
    start(fps=60) {
        if (fps <= 0)
            fps = 1;
        this.fps = fps;
        const interval = Math.max(MIN_INTERVAL_MS, 1000 / fps);
        // Ticks owed per callback to honour the requested rate. Fractional rates
        // accumulate in tick_debt so slow speeds stay slow and exact.
        this.tick_debt = 0;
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
        this.tick_debt += (this.fps * interval) / 1000;
        if (this.tick_debt < 1) return;
        const deadline = Date.now() + TICK_BUDGET_MS;
        let ran = 0;
        // At least one tick, so the simulation cannot stall outright on a world
        // whose single tick exceeds the whole budget.
        do {
            this.env.update(this.sim_delta_time);
            ran++;
            this.tick_debt--;
        } while (this.tick_debt >= 1 && Date.now() < deadline);
        // Unfinished debt is dropped rather than carried: a world that cannot
        // keep up would otherwise accumulate an unpayable backlog and spend
        // every later callback at the budget ceiling.
        if (this.tick_debt > 1) this.tick_debt = 0;
        this.ticks_this_second += ran;
        const now = Date.now();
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

    setUiLoop() {
        if (!this.ui_loop) {
            this.ui_loop = setInterval(()=> {
                this.updateUIDeltaTime();
                this.necessaryUpdate();
            }, 1000/min_render_speed);
        }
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
