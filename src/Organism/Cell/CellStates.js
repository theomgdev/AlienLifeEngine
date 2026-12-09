const RNG = require("../../Utils/RNG");
// A cell state is used to differentiate type and render the cell
class CellState{
    constructor(name) {
        this.name = name;
        this.color = 'black';
    }

    render(ctx, cell, size) {
        ctx.fillStyle = this.color;
        ctx.fillRect(cell.x, cell.y, size, size);
    }
}

class Empty extends CellState {
    constructor() {
        super('empty');
    }
}
class Food extends CellState {
    constructor() {
        super('food');
    }
}
class Wall extends CellState {
    constructor() {
        super('wall');
    }
}
class Mouth extends CellState {
    constructor() {
        super('mouth');
    }
}
class Producer extends CellState {
    constructor() {
        super('producer');
    }
}
class Killer extends CellState {
    constructor() {
        super('killer');
    }
}
class Armor extends CellState {
    constructor() {
        super('armor');
    }
}
class Eye extends CellState {
    constructor() {
        super('eye');
        this.slit_color = 'black';
    }
    render(ctx, cell, size) {
        ctx.fillStyle = this.color;
        ctx.fillRect(cell.x, cell.y, size, size);
        if(size == 1)
            return;
        var half = size/2;
        var x = -(size)/8
        var y = -half;
        var h = size/2 + size/4;
        var w = size/4;
        ctx.translate(cell.x+half, cell.y+half);
        // An eye on the grid always has an owning body cell, but a repaint may
        // describe a square without one (a stale render set, a square whose
        // owner has already died), and an unguarded read takes down the tick.
        const owner = cell.cell_owner;
        ctx.rotate(((owner ? owner.getAbsoluteDirection() : 0) * 90) * Math.PI / 180);
        ctx.fillStyle = this.slit_color;
        ctx.fillRect(x, y, w, h);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
    }
}

const CellStates = {
    empty: new Empty(),
    food: new Food(),
    wall: new Wall(),
    mouth: new Mouth(),
    producer: new Producer(),
    killer: new Killer(),
    armor: new Armor(),
    eye: new Eye(),
    /**
     * Give every state a small integer and an id-indexed table.
     *
     * The grid keeps a parallel Uint8Array of these ids so a hot query can ask
     * what occupies a square without dereferencing the GridCell behind it. On a
     * 1600x1600 world that is one typed-array read instead of two pointer hops
     * through 2.56M objects, and the engine makes ~35k such queries per tick.
     */
    defineIds() {
        this.by_id = this.all;
        for (let i = 0; i < this.all.length; i++) this.all[i].id = i;
    },
    defineLists() {
        // There is no mover cell: mobility comes from the eye (see
        // Anatomy.checkTypeChange), so everything that moves also sees and thinks.
        this.all = [this.empty, this.food, this.wall, this.mouth, this.producer, this.killer, this.armor, this.eye]
        this.living = [this.mouth, this.producer, this.killer, this.armor, this.eye];
    },
    getRandomName: function() {
        return this.all[Math.floor(RNG.random() * this.all.length)].name;
    },
    getRandomLivingType: function() {
        return this.living[Math.floor(RNG.random() * this.living.length)];
    }
}

CellStates.defineLists();
CellStates.defineIds();

module.exports = CellStates;
