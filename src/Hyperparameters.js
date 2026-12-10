const Neighbors = require("./Grid/Neighbors");

const Hyperparams = {
    setDefaults: function() {
        this.lifespanMultiplier = 100;
        this.foodProdProb = 5;
        this.killableNeighbors = Neighbors.adjacent;
        this.edibleNeighbors = Neighbors.adjacent;
        this.growableNeighbors = Neighbors.adjacent;

        this.useGlobalMutability = false;
        this.globalMutability = 15;
        this.addProb = 33;
        this.changeProb = 33;
        this.removeProb = 33;
        
        // Relative odds of each living cell type when mutation grows or swaps a
        // cell, or a random organism is built. Equal odds by default.
        this.cellSpawnWeights = { mouth: 1, producer: 1, killer: 1, armor: 1, eye: 1 };

        this.rotationEnabled = true;

        this.foodBlocksReproduction = true;
        // Sight is not free: a sighted body produces food at this fraction of a
        // blind producer's rate. 0 means an eye switches food production off
        // entirely, so a thinking lineage must feed itself by finding and eating
        // plants rather than photosynthesising on the spot.
        //
        // An earlier sweep put this at 0.75 because thinkers were dying out, but
        // that sweep predates eye-driven movement: it measured brains that could
        // not reliably steer. With movement bound to sight, observed play shows
        // sighted lineages learning to graze on producer colonies and surviving
        // at 0 — so the subsidy is no longer needed and the harder, more
        // interesting ecology is the default.
        this.sightedProducerRate = 0;

        this.instaKill = false;

        // Members of the same species cannot harm each other. Without it a
        // killer cell is indiscriminate, so a lineage that evolves one cannot
        // also evolve to crowd together -- its own offspring are born inside its
        // kill radius, and grouping is selected against by the lineage's own
        // weapon. The immunity makes a pack possible: a killer species can mass
        // without eating itself, which is the precondition for any hive
        // behaviour the collective field might coordinate.
        //
        // Kinship is the species object, so speciation is what severs it: the
        // first anatomical mutation makes a creature fair game to the family it
        // came from. That keeps the world from collapsing into one immune blob
        // and leaves predation intact everywhere it matters.
        //
        // An evolution setting rather than a constant, because switching it off
        // is a real experiment: it is the control that shows what the immunity
        // is responsible for.
        this.kinHarmImmunity = true;

        this.lookRange = 20;
        // Eyes see through their own body by default. Blocking self-sight walls a
        // mutation in as soon as a cell lands in front of an eye, which penalises
        // exactly the elaborate bodies evolution should be free to explore.
        this.seeThroughSelf = true;

        // Free food falling from nowhere. Also predates eye-driven movement: it
        // existed to keep brittle worlds alive. Sighted grazers now sustain
        // themselves off producers, and a trickle of free food mainly rewards
        // sitting still, so the default is off.
        this.foodDropProb = 0;

        // Extra food a sighted (and therefore mobile, thinking) organism must
        // collect before it can reproduce. The price of a mind.
        this.sightedFoodCost = 0;

        this.maxOrganisms = -1;

        // --- AlienLifeEngine: hive-mind brain ---
        // Every sighted organism carries an NxN fully connected recurrent brain.
        // brainSharedFrac of its state vector is shared through the CollectiveField
        // with every other thinking organism in the same region; the rest is private.
        // All of it evolves by mutation alone.
        this.brainN = 16;              // 272 params/organism; 5.8% of a 60fps frame at 2000 organisms
        // The collective slice. Observed in play: at 0.25 minds act alone; at 0.5
        // they still move autonomously but a herd signal emerges on top of it —
        // populations drift together toward food-rich regions. That migration
        // behaviour is the whole point of the shared field, so 0.5 is the default.
        this.brainSharedFrac = 0.5;
        this.brainInitScale = 0.6;     // initial weight spread
        this.brainMutationSigma = 0.08;
        this.brainActionThreshold = 0.15;  // below this the brain holds course
        this.collectiveTileSize = 6;   // storage resolution (grid cells per tile)
        this.collectiveRadius = 20;    // influence disc radius in grid cells
        this.collectiveLeak = 0.85;    // field memory; higher = slower-moving culture
        // Life starts from the classic single ancestor: a producer ringed by two
        // mouths, static and blind. The producer sits at the centre so every
        // square it can seed with food is a square a mouth can reach -- with
        // orthogonal-only edible/growable neighbours, the mouth-centred layout
        // wastes half of what it grows on diagonal squares no mouth touches.
        // That self-feeding matters where a colony cannot spread: in a walled
        // 90x90 pen, 7 of 12 seeded lineages survived 12k ticks against 0 for
        // the mouth-centred body, and on a small open world 12 of 12 against 0.
        // Two mouths also give any lineage that later evolves movement a second
        // feeding face, so grazing does not depend on approach angle.
        //
        // Observed in play on a large world: movement and eyes evolve out of
        // that one lineage on their own, and watching a mind appear from nothing
        // is the more interesting origin. The diverse random crowd — many
        // independent lineages, some already sighted and thinking from tick one
        // — is available as an option for worlds that should start with culture
        // already running.
        this.randomStart = false;
        this.maxStartPopulation = 20000;
    },

    loadJsonObj(obj) {
        for (let key in obj) {
            this[key] = obj[key];
        }
    }
}

Hyperparams.setDefaults();

module.exports = Hyperparams;