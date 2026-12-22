/**
 * Open Ask here cards form a tree: a card asked inside another card's answer
 * belongs to that card. Opening a card leaves the other cards open, so several
 * questions asked on one answer can be read side by side. Closing a card also
 * closes the cards asked inside it.
 */
export type InlineAnswerTree = {
  /** The message that holds a card's highlight. */
  sourceOf(id: string): string | undefined;
  /** A card's own answer message, which the cards asked inside it highlight. */
  answerOf(id: string): string | undefined;
};

/** Opens a card after the open ones, or updates it in place when it is already open. */
export function openInlineAnswer<T extends { id: string }>(open: T[], card: T): T[] {
  const index = open.findIndex(item => item.id === card.id);
  return index < 0 ? [...open, card] : open.map((item, itemIndex) => itemIndex === index ? card : item);
}

/** Closes a card together with every card asked inside it, at any depth. */
export function closeInlineAnswer<T extends { id: string }>(open: T[], id: string, tree: InlineAnswerTree): T[] {
  if (!open.some(item => item.id === id)) return open;
  const closed = new Set([id]);
  for (let size = 0; size !== closed.size;) {
    size = closed.size;
    const answers = new Set([...closed].map(item => tree.answerOf(item)).filter(Boolean));
    for (const item of open) {
      const source = tree.sourceOf(item.id);
      if (source && answers.has(source)) closed.add(item.id);
    }
  }
  return open.filter(item => !closed.has(item.id));
}
