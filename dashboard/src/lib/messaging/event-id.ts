import { createHash } from "node:crypto";

/** One transcript receipt even when the same event reaches multiple devices. */
export function ownerEventMessageId(key: string): string {
  return "external-event-" + createHash("sha256").update(key).digest("hex");
}
