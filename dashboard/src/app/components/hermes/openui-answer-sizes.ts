/**
 * A photo strip saved before pictures got bigger: one picture sat in a 360 px
 * carousel, two were 280 px each and more were 220 px. Answers already in a
 * chat are shown at the sizes new ones get.
 */
export function fullSizeSinglePicture(program: string): string {
  if (!program.startsWith("root = Col([strip])")) return program;
  return program
    .replace(/^strip = Carousel\(\[p0\], \d+\)$/m, "strip = Col([p0])")
    .replace(/^(strip = Carousel\(\[p0, p1\], )280\)$/m, "$1380)")
    .replace(/^(strip = Carousel\(\[p0, p1, [^\]]+\], )220\)$/m, "$1300)");
}
