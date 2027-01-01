export type Device = {
  id: string; name: string; scope: "read" | "control"; createdAt: number; expiresAt: number; remembered?: boolean;
  /** Paired by QR and kept until someone disconnects it. */
  linked?: boolean;
};
/** `mailbox` is where a linked computer leaves its current address, sealed for this phone. */
export type Connection = { host: string; key?: string; device: Device; launch?: string; mailbox?: string };
export type FerryFile = { name: string; size: number; read: (offset: number, length: number) => Promise<Uint8Array>; release: () => void };
export type FerryReceipt = { id: string; name: string; size: number; sent: number };
export type IncomingFile = FerryReceipt & { mime:string; expires:number };
export type FerryStatus = { incoming?:IncomingFile[]; enabled: boolean; maxSize: number; chunkSize: number; receipts: FerryReceipt[] };
export type Garden = { name: string; slug: string; borderColor: string; noteCount: number | null; lastViewedAt: string | null;
  storage?: boolean; coding?: boolean; description?: string; createdAt?: string; folder?: string };
export type Item = {
  id: string; name: string; path: string; kind: "note" | "file" | "asset" | "folder";
  size: number; viewer: string; mime: string; updated: string; revision: number;
  title?:string; icon?:string; originalPath?:string; sourceNote?:Item; webUrl?:string; missingOriginal?:boolean;
  notesOnly?:boolean; needsSharingUpdate?:boolean;
  snapshots?:Item[];
};
export type Preview = { item: Item; text?: string; images?:Record<string,string>; truncated?: boolean; baseRevision?: string; editableBody?: string };
export type Saved = Preview & { garden: Garden; saved: number; page?: number };
export type Bot = {
  id:string; name:string; handle:string; description:string; avatar?:import("./lib/bot-model").BotAvatarConfig;
  primary?:boolean; prebuilt?:boolean; archived?:boolean; effort?:import("./lib/bot-model").BotEffort | null;
  chatId?:string; contacted?:boolean;
};
export type Team = { bots:Bot[] };
export type BotReference = { id:string; sourceId:string; sourceTitle:string; request:string; reply:string; selection:string };
export type Chat = {
  id: string; title: string; updated: string; pinned: boolean; count: number;
  garden?: string; working: boolean;
};
export type Passage = {
  id: string; mode: "inline" | "chat"; sourceMessageId: string; quote: string; start: number; end: number;
  prefix?: string; suffix?: string; sourceUrl?: string; sourceTitle?: string; sourcePageSlug?: string;
};
export type Message = {
  respondent?:string; textSelection?: Passage;
  id: string; clientId: string; role: "user" | "assistant"; text: string; status: string;
  created?: string; duration?: number; tokens?: string; model?: string; starred?: boolean;
  updates?:string[]; activity?:string;
  updated: string; steps: string[]; active: boolean; coding?: boolean; canRegenerate?: boolean; files?: string[];
};
export type Thread = { title: string; messages: Message[]; earlier: boolean };
export type Starred = { id: string; chat: string; title: string; garden: string | null; added: string; excerpt: string };
export type Home = { account: string; gardens: Garden[]; spaces?: Garden; chats: Chat[]; device: Device; model: string;
  textSelection?: boolean; webSearch?: boolean; folders?: string[];
  fileIcons?:boolean; sourceViewers?:boolean; mediaSegments?:boolean;
  bots?: boolean; intelligence?: boolean; chatGreeting?: boolean; effort?: string; libraryAttachments?: boolean; attachmentLimit?:number; starredMessages?: boolean };
export type ReasoningMode = { value: string; label: string; detail: string };
export type Model = { id: string; label: string; group: string; modes: ReasoningMode[]; effort: string | null };
export type Catalog = { model: string; models: Model[] };
export type Choice = { model: string; reasoningEffort?: string };
export type AttachmentPicker = { source?: Garden; onSelect: (item: Item, garden: Garden) => void };
export type Decision = {
  id: string; run?: string; title: string; detail: string; options: string[];
  kind: "question" | "approval" | "permission" | "limit"; chat?: string; expires?: string;
};
export type Task = {
  id: number; chat: string; title: string; agent: string; garden: string;
  status: string; outcome: string; date: string; changes: number;
  files: string[]; checks: string[]; branch: string; run?: string;
};
export type CodeRun = {
  phase: string; calls: number; tokens: number; model: string; active: boolean; steer: boolean; lost?: boolean;
  steps: Array<{ name: string; state: string }>;
  followUps: Array<{ kind: string; text: string; status: string }>;
};
export type Tasks = { tasks: Task[]; questions: Decision[]; next: number | null };
export type Job = {
  id: number; title: string; enabled: boolean; cron: string; next: string; last?: string; chat?: string;
  garden?: string; runs: number;
};
export type Tab = "Home" | "Explorer" | "Spaces" | "Terminal" | "Settings";
export type Route =
  | { screen: "new-garden" }
  | { screen: "garden"; garden: Garden; folder?: string; adding?: boolean }
  | { screen: "workspace"; garden: Garden }
  | { screen: "history"; garden?: Garden }
  | { screen: "bots" }
  | { screen: "bot-editor"; id?:string }
  | { screen: "starred"; garden?: Garden }
  | { screen: "file"; garden: Garden; item: Item; local?: boolean; page?: number }
  | { screen: "chat"; id?: string; bot?:Bot; garden?: Garden; file?: Item; coding?:boolean; starred?:string; passage?:Passage; prompt?:string }
  | { screen: "web"; query?: string; url?: string; engine?: import("./lib/browser-search").SearchEngine;
      notes?:{screen:"file";garden:Garden;item:Item} }
  | { screen: "note"; garden: Garden; folder?: string; editing?: Preview }
  | { screen: "library"; query?: string; picker?: AttachmentPicker }
  | { screen: "saved" }
  | { screen: "notifications" }
  | { screen: "ferry" }
  | { screen: "tasks" };
export type Upload = { name: string; size: number; bytes: Uint8Array };
