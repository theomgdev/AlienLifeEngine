// `index` is the square the eye's ray stopped on, or -1 when it ran off the
// world. A square rather than its contents, because the body's other cells act
// between looking and thinking and what the brain reads is the square as it is
// then: food a mouth has just eaten is gone.
class Observation {
    constructor(index, distance, direction){
        this.index = index;
        this.distance = distance;
        this.direction = direction;
    }
}

module.exports = Observation;