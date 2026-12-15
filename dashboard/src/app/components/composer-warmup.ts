"use client";

import { createContext } from "react";

// Only controls speculative reads. Direct actions always load on demand.
// The untouched PDF trial holds both timers until its first interaction.
export const ComposerWarmupDelay = createContext<number | null>(1_000);
