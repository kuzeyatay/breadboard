// Only the optimistic message created by a local send gets a ref. Restored
// messages can have the same IDs and timestamps, but are different objects.
type BubbleRef = (node: HTMLElement | null) => void;
const pending = new WeakMap<object, BubbleRef>();

export function animateSentBubble(node: HTMLElement) {
  if (!node.animate || !window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches) return;
  node.animate(
    [{ opacity: 0.45, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }],
    { duration: 160, easing: "cubic-bezier(0.23, 1, 0.32, 1)", id: "sent-message-entrance" },
  );
}

export function markMessageSent(message: object) {
  if (typeof requestAnimationFrame !== "function" || document.hidden || pending.has(message)) return;
  // The virtualizer may position the new row on the next frame. After that
  // first paint, scrolling to an unseen row is history navigation.
  let expiry = requestAnimationFrame(() => {
    expiry = requestAnimationFrame(() => pending.delete(message));
  });
  pending.set(message, (node) => {
    if (!node || !pending.delete(message)) return;
    cancelAnimationFrame(expiry);
    animateSentBubble(node);
  });
}

export function sentBubbleRef(message: object) {
  return pending.get(message);
}
