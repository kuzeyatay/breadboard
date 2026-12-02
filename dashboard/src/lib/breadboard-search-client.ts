import { dashboardReadWorker } from "./dashboard-read-worker.ts";
import type { BreadboardSearchResponse } from "./breadboard-search.ts";
import type { SearchJob } from "./breadboard-search-worker.ts";

export const searchBreadboardInWorker = dashboardReadWorker<SearchJob, BreadboardSearchResponse>(
  "src/lib/breadboard-search-worker.ts", "Breadboard search",
);
