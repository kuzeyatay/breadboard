export type PdfProps = {
  uri?: string;
  bytes?: Uint8Array;
  range?: { size: number; read: (begin:number,end:number,signal:AbortSignal)=>Promise<Uint8Array> };
  page: number;
  onPage: (page: number) => void;
  onSelection?: (value?:import("../lib/passages").Highlight,mode?:"inline"|"chat")=>void;
  onError: () => void;
};
