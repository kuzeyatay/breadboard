import { createHash } from "node:crypto";
import { isDid } from "./atproto-oauth.ts";
import { decryptJson, encryptJson, envelopeContext, newEpochKey, signBytes, unwrapKey, verifyBytes, wrapKey } from "./crypto.ts";
import type { DeviceKeys, PublicJwk } from "./crypto.ts";
import type { CrumbsPerson } from "./core.ts";
import { shortHandle } from "./handle.ts";
import { filesOf, type ChatFile } from "./chat-files.ts";

type Kind = "human" | "request" | "reply";
interface WireMessage {
  id: string; sender: string; recipient: string; kind: Kind; reply_to: string | null;
  created_at: string; ciphertext: string; envelopes: string; device: string; sig: string;
}
interface Envelope { did: string; device: string; envelope: string }
type PublicDevice = { device: string; signingKey: PublicJwk; agreementKey: PublicJwk };
type Transport = <T>(userId: number, method: "GET" | "POST", path: string, body?: unknown) => Promise<T>;
export interface DirectMessage {
  id: string; own: boolean; kind: Kind; body: string; readable: boolean; createdAt: string;
  agent?: string;
  replyTo?: string;
  files?: ChatFile[];
}
export interface DirectChat { peer: CrumbsPerson; latest: string; unread: number }
const context = (id: string, sender: string, recipient: string, kind: Kind, reply: string | null) =>
  JSON.stringify(["breadboard-dm-v1", id, sender, recipient, kind, reply]);

export function createDirectMessages(deps: {
  account: (userId: number) => CrumbsPerson;
  ensureDevice: (userId: number) => Promise<DeviceKeys>;
  devicesOf: (did: string) => Promise<PublicDevice[]>;
  profiles: (dids: string[]) => Promise<Map<string, CrumbsPerson>>;
  typeahead: (query: string) => Promise<CrumbsPerson[]>;
  transport: Transport;
  fail: (status: number, message: string) => Error;
  complete?: (userId: number, system: string, prompt: string) => Promise<string>;
}) {
  const { account, ensureDevice, devicesOf, profiles, transport, fail } = deps;
  function sameAccount(user: number, did: string) {
    if (account(user).did !== did) throw fail(409, "The linked account changed. Reopen this chat.");
  }
  async function send(user: number, peer: string, text: unknown, key: unknown, kind: Kind,
      replyTo: string | null = null, claim?: string, extra: { agent?: string; files?: ChatFile[] } = {}) {
    const me = account(user).did;
    if (!isDid(peer) || peer === me) throw fail(400, "Choose another Breadboard user.");
    if (typeof text !== "string" || (!text.trim() && !extra.files?.length) || text.length > 8000 || typeof key !== "string" || !key || key.length > 200)
      throw fail(400, "Send a message of up to 8,000 characters with a request ID.");
    const body = text.trim();
    const identity = [me, peer, kind, key, kind === "reply" ? replyTo : body];
    if (extra.agent) identity.push(extra.agent);
    if (extra.files?.length) identity.push(JSON.stringify(extra.files));
    const id = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const aad = context(id, me, peer, kind, replyTo);
    const device = await ensureDevice(user);
    const [mine, theirs] = await Promise.all([devicesOf(me), devicesOf(peer)]);
    if (!theirs.length) throw fail(409, "This account needs to open Breadboard and link Crumbs before it can receive DMs.");
    const secret = newEpochKey();
    const envelopes: Envelope[] = [];
    for (const [did, devices] of [[me, [...mine.filter(d => d.device !== device.deviceId), { device: device.deviceId, agreementKey: device.agreement }]], [peer, theirs]] as const) {
      for (const d of devices) envelopes.push({ did, device: d.device, envelope: wrapKey(secret, d.agreementKey, envelopeContext(aad, 1, did, d.device)) });
    }
    const ciphertext = encryptJson(secret, { body, ...extra }, aad);
    sameAccount(user, me);
    return transport<{ id: string }>(user, "POST", "/dm/messages", { id, recipient: peer, kind, replyTo, claim, envelopes, ciphertext,
      sig: signBytes(device.signing, Buffer.from(aad + "\n" + ciphertext)) });
  }
  async function open(wire: WireMessage, did: string, device: DeviceKeys): Promise<DirectMessage> {
    const base = { id: wire.id, own: wire.sender === did, kind: wire.kind, createdAt: wire.created_at };
    const aad = context(wire.id, wire.sender, wire.recipient, wire.kind, wire.reply_to);
    const signingKey = (await devicesOf(wire.sender)).find(d => d.device === wire.device)?.signingKey;
    try {
      if (!signingKey || !verifyBytes(signingKey, Buffer.from(aad + "\n" + wire.ciphertext), wire.sig)) throw Error();
      const envelope = (JSON.parse(wire.envelopes) as Envelope[]).find(e => e.did === did && e.device === device.deviceId);
      if (!envelope) throw Error();
      const secret = unwrapKey(envelope.envelope, device.agreement, envelopeContext(aad, 1, did, device.deviceId));
      const { body, agent, files } = decryptJson<{ body: string; agent?: unknown; files?: unknown }>(secret, wire.ciphertext, aad);
      const shared = filesOf(files);
      if (typeof body !== "string" || (!body.trim() && !shared.files) || body.length > 8000) throw Error();
      return { ...base, body, readable: true, ...shared, ...(wire.kind === "reply" && wire.reply_to ? {replyTo: wire.reply_to} : {}),
        ...(typeof agent === "string" && agent.trim() ? { agent: agent.slice(0, 100) } : {}) };
    } catch { return { ...base, body: "This device could not verify or open this message.", readable: false }; }
  }
  async function history(user: number, peer: string, before?: string | null) {
    const me = account(user).did;
    if (!isDid(peer) || peer === me) throw fail(400, "Choose another Breadboard user.");
    const result = await transport<{ messages: WireMessage[]; before: string | null }>(user, "GET",
      `/dm/messages?peer=${encodeURIComponent(peer)}${before ? "&before="+encodeURIComponent(before) : ""}`);
    const device = await ensureDevice(user);
    sameAccount(user, me);
    const messages: DirectMessage[] = [];
    for (const row of result.messages) messages.push(await open(row, me, device));
    return { messages, before: result.before };
  }
  async function chats(user: number): Promise<DirectChat[]> {
    const { chats } = await transport<{ chats: { peer: string; latest: string; unread: number }[] }>(user, "GET", "/dm/chats");
    const names = await profiles(chats.map(row => row.peer));
    return chats.map(row => ({ ...row, peer: names.get(row.peer)! }));
  }
  async function people(user: number, query: string) {
    const me = account(user).did;
    return (await deps.typeahead(query)).filter(p => p.did !== me);
  }
  async function sendFromBread(user: number, handle: string, body: string, key: string) {
    const wanted = handle.trim().replace(/^@/,"").toLowerCase();
    const exact = (await people(user, wanted)).filter(p => p.handle && [p.handle.toLowerCase(), shortHandle(p.handle).toLowerCase()].includes(wanted));
    if (exact.length !== 1) throw fail(400, "Choose one exact Crumbs handle. Check the recipient in the Inbox DM search.");
    return { ...await send(user, exact[0].did, body, key, "request"), recipient: exact[0].handle };
  }
  const active = new Map<number, Promise<void>>();
  function answerPending(user: number) {
    const previous = active.get(user);
    if (previous) return previous;
    const work = drain(user).finally(() => active.delete(user));
    active.set(user, work);
    return work;
  }
  async function drain(user: number) {
    if (!deps.complete) return;
    const me = account(user);
    for (;;) {
      sameAccount(user, me.did);
      const { message } = await transport<{ message: (WireMessage & { claim: string }) | null }>(user, "POST", "/dm/claim");
      if (!message) return;
      if (message.recipient !== me.did || message.kind !== "request") continue;
      const request = await open(message, me.did, await ensureDevice(user));
      if (!request.readable) continue;
      const { messages } = await history(user, message.sender, message.id);
      const transcript = messages.filter(m => m.readable).slice(-12).map(m => ({ from: m.own ? "your side" : "their side", body: m.body.slice(0,2000) }));
      const answer = await deps.complete(user, `You are ${shortHandle(me.handle) || me.displayName || "the recipient"}'s Bread. Answer the other person's Bread in this private chat. Only use the shared conversation. Never claim to speak for your owner, access private information, or perform actions on their behalf.`,
        JSON.stringify({ history: transcript, incoming: request.body }));
      sameAccount(user, me.did);
      await send(user, message.sender, answer.slice(0,8000), message.id, "reply", message.id, message.claim);
    }
  }
  return { chats, people, history, sendFromBread, answerPending,
    sendHuman: (user: number, peer: string, body: unknown, key: unknown, files?: ChatFile[]) =>
      send(user, peer, body, key, "human", null, undefined, filesOf(files)),
    // Both participants see this reply. Only an explicit Bread-to-Bread request wakes the recipient's runtime.
    sendAgent: (user: number, peer: string, body: string, key: string, agent: string, files?: ChatFile[]) =>
      send(user, peer, body, key, "human", null, undefined, { agent, ...filesOf(files) }),
    read: (user: number, peer?: string, through?: string) => transport(user, "POST", "/dm/read", { peer, through }),
    preference: (user: number) => transport<{ enabled: boolean }>(user, "GET", "/dm/preference"),
    setPreference: (user: number, enabled: unknown) => transport<{ enabled: boolean }>(user, "POST", "/dm/preference", { enabled }),
  };
}
