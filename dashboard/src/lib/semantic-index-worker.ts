import Database from "better-sqlite3";
import { stageGardenIndex, type GardenIndexJob, type IndexChunk } from "./semantic-index-store.ts";

let database: Database.Database | undefined;
let stage: ReturnType<typeof stageGardenIndex> | undefined;
function close() {
  database?.close();
  database = undefined;
  stage = undefined;
}
process.on("disconnect", () => process.exit(0));
process.on("message", (message: GardenIndexJob | { batch: IndexChunk[] } | { done: true }) => {
  try {
    if ("file" in message) {
      database = new Database(message.file, { fileMustExist: true, timeout: message.timeout ?? 5_000 });
      stage = stageGardenIndex(database, message.garden, message.fingerprint);
    } else if ("batch" in message && stage) {
      stage.append(message.batch);
    } else if ("done" in message && stage) {
      const result = stage.commit();
      close();
      if (process.connected) process.send!({ result });
      return;
    } else throw new Error("Missing Garden index input.");
    if (process.connected) process.send!({ nextBatch: true });
  } catch (error) {
    close();
    if (process.connected) process.send!({ error: error instanceof Error ? error.message : "Garden indexing failed.", code: (error as NodeJS.ErrnoException)?.code });
  }
});
