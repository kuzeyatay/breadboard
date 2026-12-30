import { useCallback, useEffect, useRef, useState } from "react";
import { loadDraft, saveDraft } from "./reading-list";
import { useAppForeground } from "./appState";
import { useScreenFocus } from "./session";

export function useChatDraft(owner:string, chat?:string) {
  const [text, set] = useState("");
  const foreground = useAppForeground();
  const focus = useScreenFocus();
  const valueRef = useRef("");
  const revision = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pending = useRef<(() => void)|undefined>(undefined);
  useEffect(() => {
    if (!chat || !foreground || !focus || revision.current) return;
    let mounted = true;
    void loadDraft(owner,chat).then(saved=>{
      if (mounted && !revision.current && saved) {
        valueRef.current = saved;
        set(saved);
      }
    }).catch(()=>{});
    return () => { mounted = false; };
  },[owner,chat,foreground,focus]);
  useEffect(() => () => {
    clearTimeout(timer.current);
    pending.current?.();
  }, [chat,foreground,focus,owner]);
  const update = useCallback((value:string | ((previous:string)=>string))=>{
    clearTimeout(timer.current);
    const next = typeof value === "function" ? value(valueRef.current) : value;
    valueRef.current = next;
    set(next);
    const current = ++revision.current;
    if (!chat) return;
    const flush = () => {
      if (revision.current !== current || pending.current !== flush) return;
      pending.current = undefined;
      void saveDraft(owner,chat,next).catch(()=>{});
    };
    pending.current = flush;
    if (next) timer.current = setTimeout(flush,300);
    else flush();
  },[chat,owner]);
  return [text,update] as const;
}
