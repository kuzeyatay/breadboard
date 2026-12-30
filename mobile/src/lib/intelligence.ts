import { useCallback, useEffect, useState } from "react";
import { loadPreference, savePreference } from "./platform";
import { useResource, useScreenFocus, useSession } from "./session";
import type { Catalog, Choice, Model } from "../types";

const label: Record<string,string> = { none: "None", low: "Light", medium: "Medium", high: "High", xhigh: "Extra high", max: "Ultra" };
type SavedChoice = { device: string; model: string; efforts: Record<string,string> };
let memory: SavedChoice | undefined;
let writing = Promise.resolve();

export function useIntelligence() {
  const { home, client } = useSession();
  const id = client.connection.device.id;
  const focused = useScreenFocus();
  const enabled = Boolean(home?.intelligence && client.writable);
  const list = useResource<Catalog>(enabled ? "models" : null);
  const [stored, setStored] = useState<SavedChoice | undefined>(memory?.device === id ? memory : undefined);
  const [restored, restore] = useState(!!stored);
  useEffect(() => {
    if (!focused) return;
    let alive = true;
    if (memory?.device === id) {
      setStored(memory);
      restore(true);
      return;
    }
    void loadPreference("intelligence").then(raw => {
      if (!alive || !raw || memory?.device === id) return;
      const saved = JSON.parse(raw) as SavedChoice;
      if (saved?.device === id && typeof saved.model === "string" && saved.efforts && typeof saved.efforts === "object") {
        memory = saved;
        setStored(saved);
      }
    }).catch(() => {}).finally(() => { if (alive) restore(true); });
    return () => { alive = false; };
  }, [id,focused]);
  const model = stored?.model ?? home?.model ?? list.data?.model;
  const current = list.data?.models.find(item => item.id === model);
  const effortFor = useCallback((item: Model) => {
    const previous = stored?.efforts[item.id];
    return item.modes.find(entry => entry.value === previous)?.value ?? item.effort ?? undefined;
  }, [stored]);
  const effort = current ? effortFor(current) : stored && model ? stored.efforts[model] : home?.effort;
  const mode = current?.modes.find(entry => entry.value === effort);
  const unavailable = !!list.data && !current;
  const caption = unavailable ? "Model" : mode?.label || (effort && label[effort]) || "Model";
  const override: Choice | undefined = enabled && stored && model ? { model, reasoningEffort:effort } : undefined;

  function choose(next: Choice | undefined) {
    const selection = next ? { device:id, model:next.model, efforts:{
      ...stored?.efforts, ...(next.reasoningEffort ? { [next.model]:next.reasoningEffort } : {}),
    } } : undefined;
    memory = selection;
    setStored(selection);
    restore(true);
    writing = writing.then(() => savePreference("intelligence", JSON.stringify(selection ?? null))).catch(() => {});
  }
  return { enabled, current, mode, caption, model, unavailable, effortFor, override, choose, list, restored };
}

export type Intelligence = ReturnType<typeof useIntelligence>;
