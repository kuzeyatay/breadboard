import { randomUUID } from "node:crypto";
import { HttpError, rateLimit } from "./http.mjs";
import { isDid } from "./atproto.mjs";

export const directMessageSchema = `
CREATE TABLE IF NOT EXISTS dm_preferences (did TEXT PRIMARY KEY, enabled INTEGER NOT NULL, generation TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS direct_messages (
  id TEXT PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL, kind TEXT NOT NULL,
  reply_to TEXT UNIQUE, ciphertext TEXT NOT NULL, envelopes TEXT NOT NULL, device TEXT NOT NULL, sig TEXT NOT NULL,
  created_at TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0, retry_at TEXT NOT NULL DEFAULT '', claim TEXT,
  recipient_devices TEXT NOT NULL, preference_generation TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS dm_recipient ON direct_messages(recipient,kind,created_at);
CREATE INDEX IF NOT EXISTS dm_sender ON direct_messages(sender,recipient,created_at);
`;

const ID = /^[a-f0-9-]{32,64}$/;
// Each toggle invalidates outstanding requests, including a model call already in flight.
const allowed = `NOT EXISTS (SELECT 1 FROM dm_preferences p WHERE p.did=direct_messages.recipient
  AND (p.enabled=0 OR p.generation<>direct_messages.preference_generation))`;
const unanswered = "NOT EXISTS (SELECT 1 FROM direct_messages r WHERE r.reply_to=direct_messages.id)";
const pair = "((sender=? AND recipient=?) OR (sender=? AND recipient=?))";

export async function directMessageApi(db, { method, path, body, query }, did, device, signalDids) {
  const now = new Date().toISOString();
  if (path === "/dm/preference") {
    if (method === "POST") {
      if (typeof body.enabled !== "boolean") throw new HttpError(400, "Choose a reply setting.");
      await db.run(`INSERT INTO dm_preferences(did,enabled,generation) VALUES(?,?,?)
        ON CONFLICT(did) DO UPDATE SET enabled=excluded.enabled, generation=excluded.generation
        WHERE dm_preferences.enabled<>excluded.enabled`, [did, Number(body.enabled), randomUUID()]);
    } else if (method !== "GET") throw new HttpError(405, "Use GET or POST.");
    const preference = await db.get("SELECT enabled FROM dm_preferences WHERE did=?", [did]);
    return { enabled: !preference || Boolean(preference.enabled) };
  }
  if (path === "/dm/chats" && method === "GET") {
    const chats = await db.all(`WITH mine AS (SELECT CASE WHEN sender=? THEN recipient ELSE sender END AS peer,
      created_at,id,CASE WHEN recipient=? AND seen=0 THEN 1 ELSE 0 END AS unread FROM direct_messages WHERE sender=? OR recipient=?)
      SELECT peer,MAX(created_at) AS latest,SUM(unread) AS unread FROM mine GROUP BY peer ORDER BY latest DESC`, [did,did,did,did]);
    return { chats: chats.map(row => ({ ...row, unread: Number(row.unread) })) };
  }
  if (path === "/dm/messages" && method === "GET") {
    const peer = query.get("peer"), before = query.get("before");
    if (!isDid(peer)) throw new HttpError(400, "Choose a recipient.");
    const members = [did, peer, peer, did];
    const messages = await db.all(`SELECT id,sender,recipient,kind,reply_to,ciphertext,envelopes,device,sig,created_at FROM direct_messages
      WHERE ${pair} ${before ? `AND (created_at,id)<(SELECT created_at,id FROM direct_messages WHERE id=? AND ${pair})` : ""}
      ORDER BY created_at DESC,id DESC LIMIT 51`, before ? [...members,before,...members] : members);
    return { messages: messages.slice(0,50).reverse(), before: messages.length > 50 ? messages[49].id : null };
  }
  if (path === "/dm/read" && method === "POST") {
    if (body.peer === undefined) await db.run("UPDATE direct_messages SET seen=1 WHERE recipient=? AND seen=0", [did]);
    else {
      if (!isDid(body.peer) || !ID.test(body.through)) throw new HttpError(400, "Choose a message to mark read.");
      await db.run(`UPDATE direct_messages SET seen=1 WHERE recipient=? AND sender=? AND (created_at,id)<=
        (SELECT created_at,id FROM direct_messages WHERE id=? AND ${pair})`, [did,body.peer,body.through,did,body.peer,body.peer,did]);
    }
    return { ok: true };
  }
  if (path === "/dm/claim" && method === "POST") {
    const claim = randomUUID();
    const rows = await db.all(`UPDATE direct_messages SET claim=?, retry_at=?
      WHERE id=(SELECT id FROM direct_messages WHERE recipient=? AND kind='request' AND retry_at<=? AND recipient_devices LIKE ? AND ${allowed} AND ${unanswered}
        ORDER BY created_at,id LIMIT 1) AND retry_at<=? RETURNING *`,
      [claim,new Date(Date.now()+150_000).toISOString(),did,now,`%|${device}|%`,now]);
    return { message: rows[0] ?? null };
  }
  if (path === "/dm/messages" && method === "POST") {
    const { id, recipient, kind, ciphertext, sig, envelopes, replyTo = null } = body;
    if (!ID.test(id) || !isDid(recipient) || recipient===did || !["human","request","reply"].includes(kind)
        || (kind==="reply" ? !ID.test(replyTo) : replyTo!==null)
        || typeof ciphertext!=="string" || !ciphertext.startsWith("v1.") || ciphertext.length>64_000
        || typeof sig!=="string" || sig.length>128 || !Array.isArray(envelopes) || envelopes.length>40
        || !envelopes.every(e => e && [did,recipient].includes(e.did) && /^[a-z0-9]{8,32}$/.test(e.device) && typeof e.envelope==="string" && e.envelope.length<=512)
        || !envelopes.some(e => e.did===did && e.device===device) || !envelopes.some(e => e.did===recipient))
      throw new HttpError(400,"Send a valid encrypted direct message.");
    rateLimit(`dm-send:${did}`, 60);
    const recipientDevices = envelopes.filter(e => e.did === recipient).map(e => e.device);
    const fields = [id,did,recipient,kind,replyTo,ciphertext,JSON.stringify(envelopes),device,sig,now,`|${recipientDevices.join("|")}|`];
    const result = await db.run(`INSERT INTO direct_messages(id,sender,recipient,kind,reply_to,ciphertext,envelopes,device,sig,created_at,recipient_devices,preference_generation)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,COALESCE((SELECT generation FROM dm_preferences WHERE did=?),'')
      WHERE ${kind==="reply" ? `EXISTS (SELECT 1 FROM direct_messages WHERE id=? AND sender=? AND recipient=? AND kind='request' AND claim=? AND ${allowed})` : "1=1"}
      ON CONFLICT DO NOTHING`, [...fields,recipient,...(kind==="reply" ? [replyTo,recipient,did,body.claim ?? ""] : [])]);
    if (!result.changes) {
      const previous = await db.get("SELECT id FROM direct_messages WHERE id=? AND sender=? AND recipient=? AND kind=? AND COALESCE(reply_to,'')=?", [id,did,recipient,kind,replyTo ?? ""]);
      if (!previous) throw new HttpError(409,"The message or reply request is no longer available.");
    } else signalDids([did,recipient], { kind: "dm" });
    return { id };
  }
  throw new HttpError(404, "Not found.");
}
