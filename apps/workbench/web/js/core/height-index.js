// Prefix sums for variable-height rows. Scroll lookup and measurements are
// O(log n); adding history never requires scanning every row on a scroll event.
export class HeightIndex {
  constructor(estimate = 100) { this.estimate = estimate; this.values = []; this.tree = [0, 0]; this.capacity = 1; }
  grow(length) {
    if (length > this.capacity) {
      while (this.capacity < length) this.capacity *= 2;
      this.tree = new Array(this.capacity + 1).fill(0);
      this.values.forEach((v, i) => this.add(i, v));
    }
    while (this.values.length < length) {
      const i = this.values.length; this.values.push(this.estimate); this.add(i, this.estimate);
    }
  }
  add(index, delta) { for (let i = index + 1; i <= this.capacity; i += i & -i) this.tree[i] += delta; }
  set(index, height) {
    if (index >= this.values.length || !Number.isFinite(height) || height <= 0) return;
    const delta = height - this.values[index]; this.values[index] = height; this.add(index, delta);
  }
  offset(index) { let sum = 0; for (let i = Math.min(index, this.values.length); i > 0; i -= i & -i) sum += this.tree[i]; return sum; }
  get total() { return this.offset(this.values.length); }
  at(offset) {
    let index = 0, sum = 0;
    for (let bit = this.capacity; bit; bit >>= 1) {
      const next = index + bit;
      if (next <= this.values.length && sum + this.tree[next] <= offset) { index = next; sum += this.tree[next]; }
    }
    return Math.min(index, Math.max(0, this.values.length - 1));
  }
}
