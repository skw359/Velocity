// Squarified treemap (Bruls, Huizing, van Wijk): rectangles with areas proportional to
// each item's size, kept as close to square as the order allows. Items must be sorted
// largest first. Returns [{ item, x, y, width, height }].
export function squarify(items, width, height) {
  const total = items.reduce((sum, it) => sum + it.size, 0);
  if (!(total > 0) || width <= 0 || height <= 0) return [];
  const scale = (width * height) / total;
  const tiles = [];
  let x = 0;
  let y = 0;
  let w = width;
  let h = height;

  // The least square tile if `row` filled the shorter side.
  const worst = (row, area, side) => Math.max(...row.map(({ size }) => {
    const a = size * scale;
    return Math.max((side * side * a) / (area * area), (area * area) / (side * side * a));
  }));

  let i = 0;
  while (i < items.length) {
    const side = Math.min(w, h);
    const row = [items[i]];
    let area = items[i].size * scale;
    for (i++; i < items.length; i++) {
      const grown = area + items[i].size * scale;
      if (worst([...row, items[i]], grown, side) > worst(row, area, side)) break;
      row.push(items[i]);
      area = grown;
    }
    const thickness = area / side;
    let offset = 0;
    for (const item of row) {
      const length = (item.size * scale) / thickness;
      tiles.push(w >= h
        ? { item, x, y: y + offset, width: thickness, height: length }
        : { item, x: x + offset, y, width: length, height: thickness });
      offset += length;
    }
    if (w >= h) { x += thickness; w -= thickness; } else { y += thickness; h -= thickness; }
  }
  return tiles;
}
