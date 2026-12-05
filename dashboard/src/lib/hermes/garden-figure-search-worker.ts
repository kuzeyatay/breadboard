import { searchGardenSourceFigures } from "./garden-source-figures.ts";

export interface GardenFigureSearchJob {
  contentRoot: string;
  gardens: { slug: string; name: string }[];
  args: Record<string, unknown>;
}

process.on("disconnect", () => process.exit(0));
process.on("message", async ({ contentRoot, gardens, args }: GardenFigureSearchJob) => {
  try {
    const result = await searchGardenSourceFigures(contentRoot, gardens, args);
    if (process.connected) process.send!({ result });
  } catch (error) {
    if (process.connected) process.send!({ error: error instanceof Error ? error.message : "Garden image search failed." });
  }
});
