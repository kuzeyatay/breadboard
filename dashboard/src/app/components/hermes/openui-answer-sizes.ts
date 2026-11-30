/**
 * A photo strip saved before pictures got bigger: one picture sat in a 360 px
 * carousel, and two or three in a scroller of 280 or 220 px items. Answers
 * already in a chat are shown the way new ones are: one picture at full size,
 * two or three sharing the row.
 */
export function fullSizeSinglePicture(program: string): string {
  if (!program.startsWith("root = Col([strip])")) return program;
  return program
    .replace(/^strip = Carousel\(\[p0\], \d+\)$/m, "strip = Col([p0])")
    .replace(/^strip = Carousel\((\[p0, p1(?:, p2)?\]), \d+\)$/m, (_, list: string) => `strip = Grid(${list}, ${list.split(",").length}, 170)`)
    .replace(/^(strip = Carousel\(\[p0, p1, p2, [^\]]+\], )\d+\)$/m, "$1300)");
}
