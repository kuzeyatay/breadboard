import type { Item } from "../types";

export type PlaybackSource = { uri: string; headers?: Record<string, string> };
export type MediaProps = { item: Item; source?: PlaybackSource; bytes?: Uint8Array; onError: () => void };

export type StreamProps = {
  info: import("../lib/streaming").StreamInfo;
  query:string;
  title:string;
  onError:()=>void;
};
