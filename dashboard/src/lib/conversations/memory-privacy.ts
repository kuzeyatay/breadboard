// Kept independent of storage so prompt preparation and offline replays
// apply the same filter without opening a database.
export const SECRET_PATTERN = /(?:api[_ -]?key|secret|password|passwd|private[_ -]?key|bearer\s+[a-z0-9._-]+|sk-[a-z0-9_-]{12,})/i;

/** Drop sensitive rows altogether, even when only a short excerpt is needed. */
export function isSensitiveMemoryText(value: string): boolean {
  return SECRET_PATTERN.test(value);
}

/** Both halves of a quoted exchange must be eligible. Use fixed query
 * aliases only. Old unset metadata is valid, malformed metadata is not. */
export function eligibleMessageSql(role: "u" | "a") {
  return `(${role}.metadata IS NULL OR CASE WHEN json_valid(${role}.metadata) THEN
    coalesce(json_extract(${role}.metadata, '$.personalContextAllowed'),1) = 1 AND
    coalesce(json_extract(${role}.metadata, '$.internalAgentContinuation'),0) = 0 AND
    coalesce(json_extract(${role}.metadata, '$.goalContinuation'),0) = 0 AND
    coalesce(json_extract(${role}.metadata, '$.delegatedAgentRun'),0) = 0 AND
    json_extract(${role}.metadata, '$.chatCoordination') IS NULL AND
    json_extract(${role}.metadata, '$.scheduledChatReceipt') IS NULL ELSE 0 END)`;
}
