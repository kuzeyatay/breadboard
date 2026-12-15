"use client";

// Copied only into the isolated standalone comparison. Nothing in the
// application imports this adapter. Both arms render the real WorkspaceClient.
import { Activity, memo, useEffect, useState, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import WorkspaceClient from "@/app/gardens/[clusterSlug]/workspace-client";
import { GardenWorkspaceSelection } from "@/lib/garden-workspace-selection";

type Props = ComponentProps<typeof WorkspaceClient>;
type Strategy = "fresh" | "activity" | "mounted";
type Select = (path: string, strategy: Strategy) => Promise<boolean>;
type Host = Window & { __qaSelectPrivateGarden?: Select };
const Workspace = memo(WorkspaceClient);

async function lookup(slug: string, signal: AbortSignal) {
  const response = await fetch("/api/clusters", {
    signal, mode: "same-origin", redirect: "error", cache: "no-store",
  });
  if (!response.ok) throw Error("Cannot verify Garden owner");
  const rows = (await response.json()).clusters.filter((row: { slug: string }) => row.slug === slug);
  if (rows.length !== 1 || rows[0].noteCount !== 0 || rows[0].repo_connected ||
      !/^Reading room [1-9]$/.test(rows[0].name)) throw Error("Expected an empty generated Garden");
  return rows[0];
}

function keyOf(p: Props) {
  return JSON.stringify([p.viewerUserId, p.gardenId, p.clusterSlug, p.clusterName,
    p.chatAccessible, p.forkAllowed, p.clusterVisibility, p.showNavbarFlowers]);
}

export default function BindingFixture(initial: Props) {
  const [state, setState] = useState<{ list: Props[]; strategy?: Strategy; error?: boolean }>({ list: [initial] });
  useEffect(() => {
    const host = window as Host;
    if (!initial.isOwner || !initial.viewerUserId || !initial.gardenId ||
        initial.clusterVisibility !== "private" || !/^reading-room-[1-9]$/.test(initial.clusterSlug) ||
        initial.initialChatId || initial.initialLearnPanelOpen) return;

    const selection = new GardenWorkspaceSelection(initial.viewerUserId);
    const known = new Map([[initial.clusterSlug, initial.gardenId]]);
    let strategy: Strategy | undefined;
    let list = [initial];
    const fail = () => {
      list = [];
      flushSync(() => setState({ list, error: true }));
    };
    const switchTo: Select = async (path, requested) => {
      if (!["fresh", "activity", "mounted"].includes(requested) || strategy && strategy !== requested ||
          !/^\/gardens\/reading-room-[1-9]$/.test(path)) throw Error("Invalid workspace selection");
      strategy = requested;
      const slug = path.slice("/gardens/".length);
      const verifyEmpty = () => {
        if (document.querySelector("audio[src], video[src]") ||
            Array.from(document.querySelectorAll<HTMLInputElement>("input[type=file]")).some(el => el.files?.length) ||
            Array.from(document.querySelectorAll("textarea")).some(el => el.value)) {
          throw Error("Workspace fixture acquired state");
        }
      };
      verifyEmpty();
      return selection.select(slug, known.get(slug), lookup, target => {
        verifyEmpty();
        if (!known.has(slug) && known.size >= 8) throw Error("Exceeded workspace limit");
        known.set(slug, target.gardenId);
        const next: Props = { ...target, showNavbarFlowers: initial.showNavbarFlowers };
        const pinned = list.find(p => keyOf(p) === keyOf(next));
        const retained = requested === "fresh" ? [] : list.filter(p => p.clusterSlug !== slug);
        list = [...retained, pinned ?? next];
        window.history.replaceState(null, "", path);
        flushSync(() => setState({ list, strategy: requested }));
      }, fail);
    };
    host.__qaSelectPrivateGarden = switchTo;
    return () => {
      selection.dispose();
      if (host.__qaSelectPrivateGarden === switchTo) delete host.__qaSelectPrivateGarden;
    };
  // Next can rerender its layout during a native history update. The pane
  // belongs to the original page and keeps its identity map through those
  // renders, even when Next passes a new object for unchanged route props.
  }, [initial.viewerUserId, initial.gardenId, initial.clusterSlug, initial.isOwner, initial.clusterVisibility,
    initial.initialChatId, initial.initialLearnPanelOpen, initial.showNavbarFlowers]);

  if (state.error) return <p role="alert">This Garden could not be verified.</p>;
  return <>{state.list.map((props, index) => {
    const active = index === state.list.length - 1;
    return <Activity key={keyOf(props)} mode={active || state.strategy === "mounted" ? "visible" : "hidden"}>
      <div data-qa-workspace={active ? "current" : "inactive"} inert={!active}
        style={{ display: active ? "contents" : "none" }}>
        <Workspace {...props} />
      </div>
    </Activity>;
  })}</>;
}
