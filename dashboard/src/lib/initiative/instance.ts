// The process-wide ledger. Kept apart from ./runtime.ts, which pulls in the
// whole turn pipeline, so the turn pipeline itself can read the ledger.

import db from "../db.ts";
import { InitiativeStore } from "./store.ts";

const globals = globalThis as typeof globalThis & { breadboardInitiativeStore?: InitiativeStore };

export function getInitiativeStore(): InitiativeStore {
  return globals.breadboardInitiativeStore ??= new InitiativeStore(db);
}
