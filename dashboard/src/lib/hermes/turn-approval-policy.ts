import type { HermesSurface } from "./config.ts";

/** Phone delivery changes presentation, not the owner's saved authority. */
export function turnApprovalPolicy(input: {
  surface: HermesSurface;
  deliveryChannel?: "telegram" | "whatsapp";
  yoloMode?: boolean;
  superAgent?: boolean;
  savedYoloMode?: boolean;
  /** No person is watching (a scheduled run): no widget can be answered. */
  unattended?: boolean;
}) {
  const privateSurface = input.surface === "dashboard_terminal" || input.surface === "garden_chat";
  // The composer already couples Super Agent to standing approval. Apply the
  // same policy to API sends and recovered turns, not only browser payloads.
  // A scheduled run used to raise a permission widget nobody could answer,
  // wait five minutes, and then read "do not attempt this another way".
  const interactive = !input.deliveryChannel && input.unattended !== true;
  // A phone or background caller selects Super Agent for tool discovery. The
  // owner supplies standing approval independently through the saved switch.
  const yoloMode = privateSurface && (input.yoloMode ??
    (interactive ? input.superAgent === true : input.savedYoloMode === true));
  return {
    yoloMode,
    interactive,
    // A standing approval works even when no permission widget can be shown.
    interactiveApprovals: privateSurface && (interactive || yoloMode),
  };
}
