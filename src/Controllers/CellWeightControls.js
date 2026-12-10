const Hyperparams = require("../Hyperparameters");
const CellStates = require("../Organism/Cell/CellStates");

/**
 * The About tab's cell legend, made clickable: a colour opens its description,
 * and for a living cell a slider for how often evolution grows that type
 * (Hyperparams.cellSpawnWeights).
 */
class CellWeightControls {
    constructor() {
        this.selected = null;
        const self = this;
        $('.cell-legend-type').each(function() {
            const living = CellStates.living.some(s => s.name === this.id);
            if (living) $(this).addClass('weightable').append('<span class="cell-legend-share"></span>');
            $(this).on('click', () => self.select(this.id === self.selected ? null : this.id));
        });
        $('#cell-weight-slider').on('input', function() {
            if (!self.selected) return;
            self.weights()[self.selected] = parseFloat(this.value);
            self.refresh();
        });
        $('#cell-weights-reset').on('click', () => {
            for (const s of CellStates.living) this.weights()[s.name] = 1;
            this.refresh();
        });
        this.refresh();
    }

    /** A loaded preset or world may lack the table, or carry a null in its place. */
    weights() {
        if (!Hyperparams.cellSpawnWeights || typeof Hyperparams.cellSpawnWeights !== 'object')
            Hyperparams.cellSpawnWeights = {};
        return Hyperparams.cellSpawnWeights;
    }

    select(name) {
        this.selected = name;
        $('.cell-legend-type').removeClass('selected');
        if (!name) {
            $('#cell-weight-editor').hide();
            return;
        }
        const swatch = $('#' + name + '.cell-legend-type');
        swatch.addClass('selected');
        const title = swatch.attr('title') || '';
        const colon = title.indexOf(':');
        $('#cell-weight-name').text(colon > 0 ? title.slice(0, colon) : name);
        $('#cell-weight-desc').text(colon > 0 ? title.slice(colon + 1).trim() : title);
        $('#cell-weight-swatch').css('background-color', swatch.css('background-color'));
        $('#cell-weight-editor').show();
        this.refresh();
    }

    refresh() {
        let total = 0;
        for (const s of CellStates.living) total += CellStates.spawnWeight(s);
        // All zero falls back to even odds in getRandomLivingType.
        const share = s => total > 0 ? CellStates.spawnWeight(s) / total : 1 / CellStates.living.length;
        for (const s of CellStates.living)
            $('#' + s.name + '.cell-legend-type .cell-legend-share').text(Math.round(share(s) * 100) + '%');

        const state = CellStates.living.find(s => s.name === this.selected);
        $('#cell-weight-control').toggle(!!state);
        if (!state) {
            $('#cell-weight-share').text('');
            return;
        }
        const w = CellStates.spawnWeight(state);
        $('#cell-weight-slider').val(w);
        $('#cell-weight-share').text(w === 0
            ? 'never grown'
            : `${+w.toFixed(2)}× odds · ${Math.round(share(state) * 100)}% of new cells`);
    }
}

module.exports = CellWeightControls;
