/** Select an account in main before decrypting anything for the page. A username
 * on the current form wins over the previous step. With no hint, a chooser
 * would be needed to distinguish two accounts, so leave the field alone. */
export function loginForField<T extends { origin: string; username: string }>(
  items: readonly T[], origin: string, field: string,
  previous: { origin: string; username: string; at: number } | null,
  now = Date.now(),
): T | undefined {
  const hint = field.trim() || (previous?.origin === origin && now >= previous.at &&
    now - previous.at < 10 * 60_000 ? previous.username.trim() : "");
  const matches = items.filter(item => item.origin === origin && (!hint || item.username === hint));
  return matches.length === 1 ? matches[0] : undefined;
}
