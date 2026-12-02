import db from "../db.ts";
import { externalRuntimePath as path } from "../external-runtime-path.ts";
import { recordChatFileChange, type FileChange } from "./chat-edit-store.ts";

export function chatEditRecorder(conversationId: number, clientMessageId: string | null | undefined, directory?: string) {
  if (!clientMessageId) return undefined;
  return (change: FileChange) => {
    try {
      recordChatFileChange(db, conversationId, clientMessageId, directory ? { ...change, fileKey: path.resolve(directory, change.path) } : change);
    } catch (error) {
      // The filesystem write already succeeded. Reporting it as a failure
      // could make the model repeat a non-idempotent patch.
      console.warn("Could not save chat edit review", error instanceof Error ? error.name : "database_error");
    }
  };
}
