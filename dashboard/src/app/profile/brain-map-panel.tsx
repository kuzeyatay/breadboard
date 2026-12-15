// Load the embedded map fonts with Knowledge, before its asynchronous canvas.
import "../../vendor/quartz-thought-topology/viewer.css";
import BrainMapClient from "./brain-map-client.tsx";

export default function BrainMapPanel({ initialScope, userId }: { initialScope: string; userId: number }) {
  return <BrainMapClient key={`${userId}:${initialScope}`} initialScope={initialScope} userId={userId} />;
}
