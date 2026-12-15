/**
 * Old answers stored found pictures in fixed-width carousels. Show the
 * same wrapping layout as new answers, without changing unrelated views.
 */
export function fullSizeSinglePicture(program: string): string {
  if (!program.startsWith("root = Col([strip])")) return program;
  return program.replace(/^strip = Carousel\((\[p0(?:, p\d+)*\]), \d+\)$/m, (_, list: string) => {
    const count = list.split(",").length;
    if (count === 1) return "strip = Col([p0])";
    return `strip = Grid(${list}, ${count === 4 ? 2 : Math.min(count, 3)}, 170)`;
  });
}
