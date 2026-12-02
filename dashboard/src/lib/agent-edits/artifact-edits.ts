import { requiresCodingOutcome } from "../hermes/task-plan.ts";
import type { FileChange } from "./chat-edit-store.ts";

type Artifact = { id: string; filename: string; renderer_id: string };

// Code artifacts can have a .txt download name. HTML is also used for study
// aids and reports, so an HTML artifact qualifies on a coding request.
export function codeArtifactRecorder(request: string, record?: (change: FileChange) => void) {
  if (!record) return;
  return (artifact: Artifact, before: string | null, after: string) => {
    if (artifact.renderer_id === "code" || (artifact.renderer_id === "html" && requiresCodingOutcome(request))) {
      record({path:artifact.filename, fileKey:"artifact:" + artifact.id, codeArtifact:true, before, after});
    }
  };
}
