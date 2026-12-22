import type { CourseCorrectionLane } from "@/app/components/steered-assistant-response";

/**
 * A steer is drawn inside the answer it steered, and Garden workspace answers
 * stop at 90% of the row (`bb-garden-assistant-response max-w-[90%]`). It is
 * still the person's own message: reach past that lane to the row's edge (a
 * ninth of the lane's width), keep the user column's 80%, and use the
 * workspace user bubble's shape, so it lines up with the question above it.
 * Change these together with the workspace's lane and user-bubble classes.
 */
export const WORKSPACE_STEER_LANE: CourseCorrectionLane = {
  row: "-mr-[calc(100%/9)]",
  column: "max-w-[80%]",
  bubble: "rounded-2xl rounded-tr-sm px-4 py-3 text-sm leading-6",
};
