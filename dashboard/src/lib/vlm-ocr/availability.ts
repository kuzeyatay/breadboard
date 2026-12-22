// Whether "Parse using VLM" can be used right now. The upload panel's status
// route and the agent's Garden import share this answer, so an import only
// defaults to local OCR when the upload panel would offer it too. Probe only:
// it never starts the model server.

import { getVlmOcrConfig } from "./config.ts";
import { vlmOcrStatus } from "./server.ts";
import { readSupervisedServiceSnapshot } from "../supervisor-control.ts";
import { optionalComponentInstalled } from "../runtime-v2/optional-components.ts";

export async function vlmOcrAvailability() {
  const status = await vlmOcrStatus(getVlmOcrConfig());
  const service = status.managed
    ? await readSupervisedServiceSnapshot("vlm-ocr")
    : null;
  // The Runtime never reports installation-unavailable for missing weights
  // (the start just fails), so check the managed install itself. A dev setup
  // that points at its own model or Hugging Face repo needs no install.
  const weightsMissing =
    status.managed &&
    !status.ok &&
    !process.env.VLM_OCR_MODEL_PATH &&
    !process.env.VLM_OCR_HF_REPO &&
    !optionalComponentInstalled("vlm-ocr");
  const runtimeCanColdStart =
    status.managed &&
    service !== null &&
    !weightsMissing &&
    service.state !== "installation-unavailable";
  return {
    status,
    service,
    weightsMissing,
    runtimeCanColdStart,
    // A stopped Runtime-owned service remains selectable. Only the real
    // ingestion job may acquire its lease and cold-start it.
    available: status.enabled && (status.ok || runtimeCanColdStart),
  };
}
