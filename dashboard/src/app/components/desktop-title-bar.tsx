"use client";

import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import KnowledgeIcon from "./knowledge-icon";
import { ChartNoAxesColumn, Clapperboard, Hand, LayoutGrid, Palette, Settings } from "lucide-react";
import VSCodeIcon from "./vscode-icon";
import CrumbsIcon from "./crumbs-icon";
import {
  AI_TAB_GROUP_ID,
  TAB_GROUP_COLORS,
  describeTabUrl,
  sendDesktopTabsCommand,
  tabLabel,
  type DesktopTabGroup,
  type DesktopTabKind,
  type DesktopTabView,
  type DesktopTabsState,
} from "@/lib/desktop-browser-tabs";
import { createPortal } from "react-dom";
import { tabDropTarget, tabGroupDropTarget, tabSplitDropTarget, type TabDropRect, type TabDropTarget } from "@/lib/desktop-tab-drag";
import { useDesktopTabs, usePersistentDesktopShell } from "./use-desktop-tabs";
import BreadboardLoader from "./breadboard-loader";
import { isMacPlatform } from "@/app/buzz/lib/platform";
import { isInTabGroup, tabGroupPath } from "@/lib/desktop-tab-groups";

const EMPTY_GROUPS: DesktopTabGroup[] = [];

/** How far a press travels before it is a drag rather than a click. */
const DRAG_THRESHOLD_PX = 6;

export default function DesktopTitleBar({ shell = false }: { shell?: boolean } = {}) {
  useEffect(() => {
    if (!("breadboardDesktop" in window)) return;
    // The inline script in the document head normally sets this before the first
    // paint, which is what keeps the caption strip from arriving a few frames
    // late. This is only the fallback for a session where that script did not
    // run, so it cleans up nothing it did not set itself.
    if (document.documentElement.dataset.breadboardDesktop === "true") return;
    document.documentElement.dataset.breadboardDesktop = "true";
    return () => {
      delete document.documentElement.dataset.breadboardDesktop;
    };
  }, []);

  const persistent = usePersistentDesktopShell();
  if (persistent && !shell) return <div className="desktop-title-bar" aria-hidden="true" />;
  return <WindowCaption shell={shell} />;
}

function WindowCaption({ shell }: { shell: boolean }) {
  const tabs = useDesktopTabs();
  // Hidden/prepared renderers must not publish caption hit regions over the
  // visible tab's controls. An unregistered page has no window drag ownership.
  const canDragWindow = shell || (tabs?.selfId != null && tabs.selfId === tabs.activeId);

  return (
    <div className="desktop-title-bar" data-window-drag={canDragWindow} aria-label="Window controls">
      {tabs?.enabled ? <TabStrip state={tabs} /> : null}
    </div>
  );
}

interface DragState {
  element: HTMLElement;
  listeners: AbortController;
  id: number;
  /** Present when the group label is dragging all of its members. */
  groupId?: string;
  width: number;
  pointerId: number;
  startX: number;
  startY: number;
  splitTargetId: number | null;
  splitSide: "left" | "right" | null;
  offset: number;
  dragging: boolean;
  /** Where the tab would land if released now. */
  target: number;
  drop: TabDropTarget | null;
  groupReady: boolean;
  clientX: number;
  clientY: number;
  scrollLeft: number;
  scrollStep: number;
  stripTop: number;
  stripBottom: number;
  rects: TabDropRect[];
}

function browserTabFaviconFallback(address: string | undefined): string | undefined {
  if (!address) return undefined;
  try {
    const page = new URL(address);
    if (page.protocol !== "http:" && page.protocol !== "https:") return undefined;
    return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(page.hostname)}&sz=64`;
  } catch {
    return undefined;
  }
}

/**
 * The window's tabs, drawn along the caption strip: the active
 * one raised, the rest flat with a glyph for the kind of page, a close on
 * each and a plus at the end. The empty area after the plus is the window's
 * drag handle; the control strip itself always receives mouse input.
 *
 * Nothing here is the source of truth. Every gesture is sent to the shell,
 * which owns the tabs and answers with the next state; a tab dragged along
 * the strip only moves for real once the shell has moved it.
 */
function TabStrip({ state }: { state: DesktopTabsState }) {
  const stripRef = useRef<HTMLDivElement | null>(null);
  const previousRef = useRef<HTMLButtonElement | null>(null);
  const nextRef = useRef<HTMLButtonElement | null>(null);
  const stripWidthRef = useRef(0);
  const [overflow, setOverflow] = useState({ present: false, left: false, right: false });
  const overflowRef = useRef(overflow);
  const dragRef = useRef<DragState | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const groupTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressGroupClick = useRef<string | null>(null);
  const stateRef = useRef(state);
  useLayoutEffect(() => { stateRef.current = state; }, [state]);
  const groups = state.groups ?? EMPTY_GROUPS;
  const ariaShortcutModifier = isMacPlatform() ? "Meta" : "Control";
  const groupPaths = useMemo(() => new Map(groups.map(group => [group.id, tabGroupPath(groups, group.id)])), [groups]);
  const { visibleTabs, groupCounts } = useMemo(() => {
    const visibleTabs: DesktopTabView[] = [];
    const groupCounts = new Map<string, number>();
    for (const tab of state.tabs) {
      const path = (tab.groupId && groupPaths.get(tab.groupId)) || EMPTY_GROUPS;
      for (const group of path) groupCounts.set(group.id, (groupCounts.get(group.id) ?? 0) + 1);
      if (!path.some(group => group.collapsed)) visibleTabs.push(tab);
    }
    return { visibleTabs, groupCounts };
  }, [state.tabs, groupPaths]);
  const layoutKey = useMemo(() => JSON.stringify([
    state.tabs.map(tab => [tab.id, tab.groupId]),
    groups.map(group => [group.id, group.parentId, group.name, group.collapsed]),
  ]), [state.tabs, groups]);
  const activeGroupId = state.tabs.find(tab => tab.id === state.activeId)?.groupId;
  const activeGroup = activeGroupId && groupPaths.get(activeGroupId)?.find(group => group.collapsed)?.id;
  const activePosition = visibleTabs.findIndex(tab => tab.id === state.activeId);

  function updateDrag(next: DragState | null) {
    // Keep gesture state synchronous even before React renders its preview.
    dragRef.current = next;
    setDrag(next);
  }

  function clearGroupTimer() {
    if (groupTimer.current) clearTimeout(groupTimer.current);
    groupTimer.current = null;
  }

  function cancelDrag() {
    if (!dragRef.current) return;
    dragRef.current.listeners.abort();
    if (stateRef.current.persistentShell) void sendDesktopTabsCommand({ type: "tab-drag", active: false });
    if (dragRef.current?.groupId) suppressGroupClick.current = dragRef.current.groupId;
    clearGroupTimer();
    updateDrag(null);
  }

  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") cancelDrag(); };
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", cancelDrag);
    return () => {
      dragRef.current?.listeners.abort();
      if (dragRef.current && stateRef.current.persistentShell) void sendDesktopTabsCommand({ type: "tab-drag", active: false });
      clearGroupTimer();
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", cancelDrag);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  function revealActiveTab() {
    const strip = stripRef.current;
    if (!strip || dragRef.current?.dragging) return;
    // Keep keyboard navigation on the selected tab when the shell changes
    // selection. Never take focus from an address bar, button or page.
    const focused = document.activeElement;
    const followFocus = focused instanceof HTMLElement && focused.dataset.tabId && strip.contains(focused) && !dragRef.current;
    if (!overflowRef.current.present && !followFocus) return;
    const active = strip.querySelector<HTMLElement>('[aria-selected="true"], [data-current-group]');
    if (followFocus && active !== focused) active?.focus({ preventScroll: true });
    if (overflowRef.current.present) active?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  }

  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (strip?.dataset.pointerSelection && strip.dataset.pointerSelection !== String(state.activeId)) {
      delete strip.dataset.pointerSelection;
    }
    revealActiveTab();
  }, [state.activeId, activeGroup, activePosition]);

  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const measure = () => {
      const maximum = strip.scrollWidth - strip.clientWidth;
      // Test against the space available WITHOUT the arrows, so removing tabs
      // can hide them again even when their own width caused the last overflow.
      const controlsWidth = (previousRef.current?.offsetWidth ?? 0) + (nextRef.current?.offsetWidth ?? 0);
      const present = maximum > controlsWidth + 1;
      const next = { present, left: present && strip.scrollLeft > 1, right: present && strip.scrollLeft < maximum - 1 };
      const previous = overflowRef.current;
      if (previous.present === next.present && previous.left === next.left && previous.right === next.right) return;
      overflowRef.current = next;
      setOverflow(next);
    };
    const resize = new ResizeObserver(() => {
      measure();
      if (strip.clientWidth !== stripWidthRef.current) {
        stripWidthRef.current = strip.clientWidth;
        revealActiveTab();
      }
    });
    resize.observe(strip);
    for (const child of strip.children) resize.observe(child);
    strip.addEventListener("scroll", measure, { passive: true });
    measure();
    return () => { resize.disconnect(); strip.removeEventListener("scroll", measure); };
  }, [layoutKey]);

  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const wheel = (event: WheelEvent) => {
      // Leave horizontal touchpad momentum and browser zoom to Chromium.
      if (event.ctrlKey || !overflowRef.current.present || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 32
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? strip.clientWidth : 1;
      event.preventDefault();
      strip.scrollLeft += event.deltaY * unit;
    };
    // React's wheel listener is passive; this one keeps tab scrolling from
    // also scrolling the document underneath the caption strip.
    strip.addEventListener("wheel", wheel, { passive: false });
    return () => strip.removeEventListener("wheel", wheel);
  }, []);

  function scrollTabs(direction: number) {
    const strip = stripRef.current;
    if (!strip) return;
    strip.scrollBy({ left: direction * Math.max(96, strip.clientWidth - 140),
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }

  function previewDrop(current: DragState, clientX: number, clientY: number) {
    const strip = stripRef.current;
    if (!strip) return;
    const bounds = strip.getBoundingClientRect();
    const scrollDelta = strip.scrollLeft - current.scrollLeft;
    const rects = scrollDelta === 0 ? current.rects : current.rects.map(rect => ({ ...rect, left: rect.left - scrollDelta }));
    const drop = clientY < bounds.top - 12 || clientY > bounds.bottom + 18 ? null
      : current.groupId ? tabGroupDropTarget(stateRef.current.tabs, rects, current.groupId, clientX, stateRef.current.groups)
      : tabDropTarget(stateRef.current.tabs, rects, current.id, clientX, stateRef.current.groups);
    if (current.groupId) suppressGroupClick.current = current.groupId;
    const splitSide = current.groupId || !stateRef.current.persistentShell ? null : tabSplitDropTarget(stateRef.current.tabs, current.id, current.splitTargetId, clientX, clientY, window.innerWidth, stateRef.current.contentHeight ?? window.innerHeight, bounds.bottom);
    const candidate = drop?.nestGroupId ?? drop?.groupTargetId;
    const sameCandidate = candidate !== undefined && candidate === (current.drop?.nestGroupId ?? current.drop?.groupTargetId);
    if (!sameCandidate) clearGroupTimer();
    const scrollStep = !overflowRef.current.present || clientY > bounds.bottom + 18 ? 0
      : clientX < bounds.left + 30 ? -8 : clientX > bounds.right - 30 ? 8 : 0;
    const next = { ...current, clientX, clientY, scrollStep, stripTop: bounds.top, stripBottom: bounds.bottom, offset: clientX - current.startX + scrollDelta,
      dragging: true, splitSide, target: drop?.index ?? current.target, drop, groupReady: sameCandidate && current.groupReady };
    updateDrag(next);
    if (candidate !== undefined && !sameCandidate) {
      groupTimer.current = setTimeout(() => {
        const live = dragRef.current;
        if (live && (live.drop?.nestGroupId ?? live.drop?.groupTargetId) === candidate) updateDrag({ ...live, groupReady: true });
      }, 400);
    }
  }

  useEffect(() => {
    if (!drag?.scrollStep) return;
    let frame = 0;
    const tick = () => {
      const current = dragRef.current, strip = stripRef.current;
      if (!current?.scrollStep || !strip) return;
      const before = strip.scrollLeft;
      strip.scrollLeft += current.scrollStep;
      if (before === strip.scrollLeft) return;
      previewDrop(current, current.clientX, current.clientY);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [drag?.scrollStep]); // eslint-disable-line react-hooks/exhaustive-deps

  function onTabPointerDown(event: ReactPointerEvent<HTMLElement>, element: HTMLElement, tab: DesktopTabView, groupId?: string) {
    if (event.button !== 0 || dragRef.current) return;
    clearGroupTimer();
    suppressGroupClick.current = null;
    element.setPointerCapture(event.pointerId);
    // Resizing the shell can retire element capture. Use the window for the
    // duration of the press, without also processing each move on the tab.
    const listeners = new AbortController();
    const { signal } = listeners;
    window.addEventListener("pointermove", onTabPointerMove, { signal });
    window.addEventListener("pointerup", onTabPointerUp, { signal });
    window.addEventListener("pointercancel", event => {
      if (event.pointerId === dragRef.current?.pointerId) cancelDrag();
    }, { signal });
    if (state.persistentShell) void sendDesktopTabsCommand({ type: "tab-drag", active: true, preview: false });
    // A click only needs its pointer and destination. Measuring every tab here
    // forces the page to finish layout before it can send the activation IPC.
    // Keep the press in a ref; only a real drag needs geometry or a render.
    dragRef.current = {
      element, listeners,
      id: tab.id, groupId, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
      splitTargetId: state.activeId !== tab.id ? state.activeId : state.tabs.filter(candidate => candidate.id !== tab.id).find(candidate => tab.groupId && candidate.groupId === tab.groupId)?.id
        ?? state.tabs[state.tabs.indexOf(tab) - 1]?.id ?? state.tabs[state.tabs.indexOf(tab) + 1]?.id ?? null,
      splitSide: null,
      width: 0, offset: 0, dragging: false, target: -1, drop: null,
      groupReady: false, clientX: event.clientX, clientY: event.clientY,
      scrollLeft: 0, scrollStep: 0, stripTop: 0, stripBottom: 33, rects: [],
    };
    // Match native browsers: selection starts on press, without waiting for
    // the person's mouse-up. Anchor/close buttons stop propagation themselves.
    if (!groupId && tab.id !== state.activeId) {
      if (stripRef.current) stripRef.current.dataset.pointerSelection = String(tab.id);
      void sendDesktopTabsCommand({ type: "activate", id: tab.id });
    }
  }

  function measureDrag(current: DragState, target: HTMLElement): DragState {
    const elements = Array.from(stripRef.current?.querySelectorAll<HTMLElement>("[data-tab-id], [data-group-marker]") ?? []);
    const members = current.groupId ? new Set(stateRef.current.tabs.filter(tab => isInTabGroup(stateRef.current.groups ?? [], tab.groupId, current.groupId!)).map(tab => tab.id)) : undefined;
    const draggedElements = current.groupId ? elements.filter(element => isInTabGroup(stateRef.current.groups ?? [], element.dataset.groupMarker, current.groupId!) ||
      (element.dataset.tabId !== undefined && members?.has(Number(element.dataset.tabId)))) : [target];
    return {
      ...current,
      width: draggedElements.reduce((width, element) => {
        const style = getComputedStyle(element);
        return width + element.getBoundingClientRect().width + parseFloat(style.marginLeft) + parseFloat(style.marginRight);
      }, 0),
      target: stateRef.current.tabs.findIndex((candidate) => candidate.id === current.id),
      scrollLeft: stripRef.current?.scrollLeft ?? 0,
      rects: elements.map(element => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, width: rect.width,
          ...(element.dataset.tabId ? { id: Number(element.dataset.tabId) } : { groupId: element.dataset.groupMarker }) };
      }),
    };
  }

  function onTabPointerMove(event: PointerEvent) {
    const current = dragRef.current;
    if (!current || event.pointerId !== current.pointerId) return;
    const offset = event.clientX - current.startX;
    const dragging = current.dragging || Math.hypot(offset, event.clientY - current.startY) > DRAG_THRESHOLD_PX;
    if (!dragging) return;
    if (!current.dragging && stateRef.current.persistentShell) void sendDesktopTabsCommand({ type: "tab-drag", active: true });
    previewDrop(current.dragging ? current : measureDrag(current, current.element), event.clientX, event.clientY);
  }

  function onTabPointerUp(event: PointerEvent) {
    const drag = dragRef.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag.listeners.abort();
    clearGroupTimer();
    dragRef.current = null;
    if (drag.dragging) setDrag(null);
    if (drag.element.hasPointerCapture(event.pointerId)) drag.element.releasePointerCapture(event.pointerId);
    if (!drag.dragging) {
      if (stateRef.current.persistentShell) void sendDesktopTabsCommand({ type: "tab-drag", active: false });
      return;
    }
    const tab = stateRef.current.tabs.find(tab => tab.id === drag.id);
    if (tab && drag.splitSide && drag.splitTargetId !== null) {
      void sendDesktopTabsCommand({ type: "split-tabs", id: drag.id, targetId: drag.splitTargetId, side: drag.splitSide })
        .finally(() => { void sendDesktopTabsCommand({ type: "tab-drag", active: false }); });
      return;
    }
    if (stateRef.current.persistentShell) void sendDesktopTabsCommand({ type: "tab-drag", active: false });
    if (!tab || !drag.drop) return;
    if (drag.groupId) {
      void sendDesktopTabsCommand({ type: "group-move", groupId: drag.groupId, index: drag.target,
        parentId: drag.groupReady ? drag.drop.nestGroupId ?? null : null });
      return;
    }
    if (drag.groupReady && drag.drop.nestGroupId) {
      void sendDesktopTabsCommand({ type: "move", id: tab.id, index: drag.target, groupId: drag.drop.nestGroupId });
      return;
    }
    if (drag.groupReady && drag.drop.groupTargetId !== undefined) {
      void sendDesktopTabsCommand({ type: "group-tabs", id: tab.id, targetId: drag.drop.groupTargetId });
      return;
    }
    const from = stateRef.current.tabs.indexOf(tab);
    if (drag.target !== from || (tab.groupId ?? null) !== drag.drop.groupId) {
      void sendDesktopTabsCommand({ type: "move", id: tab.id, index: drag.target, groupId: drag.drop.groupId });
    }
  }

  function openTabMenu(id: number, x: number, y: number) {
    cancelDrag();
    void sendDesktopTabsCommand({ type: "tab-menu", id, x: Math.max(0, x), y: Math.max(0, y) });
  }

  const groupTarget = drag?.drop?.groupTargetId === undefined ? undefined : state.tabs.find(tab => tab.id === drag.drop?.groupTargetId);
  const dropGroup = groups.find(group => group.id === (drag?.drop?.nestGroupId ?? groupTarget?.groupId));
  const draggedGroup = groups.find(group => group.id === drag?.groupId);
  const dropColor = TAB_GROUP_COLORS[draggedGroup?.color ?? dropGroup?.color ?? "blue"];
  const sourceIndex = drag ? state.tabs.findIndex(tab => tab.id === drag.id) : -1;
  const sourceCount = drag?.groupId ? groupCounts.get(drag.groupId) ?? 0 : 1;
  const draggedWidth = drag?.width ?? 0;
  const previewReorder = drag?.dragging && drag.drop && drag.drop.groupTargetId === undefined && !drag.drop.nestGroupId &&
    (drag.groupId || state.tabs.slice(Math.min(sourceIndex, drag.target), Math.max(sourceIndex, drag.target) + 1).every(tab => !tab.groupId));
  const markerX = (drag?.drop?.markerX ?? 0) - (previewReorder && sourceIndex < drag.target ? draggedWidth : 0);

  function renderGroupMarker(group: DesktopTabGroup, tab?: DesktopTabView, shift = 0) {
    const path = groupPaths.get(group.id) ?? EMPTY_GROUPS;
    const idleAi = group.id === AI_TAB_GROUP_ID && !state.tabs.some(tab => tab.aiOpened || tab.browser?.aiOpened);
    const groupDragging = drag?.dragging && drag.groupId && isInTabGroup(groups, group.id, drag.groupId);
    return <button key={group.id} type="button" className="bb-tab-group" data-group-marker={group.id}
      data-parent-group={group.parentId}
      data-ai-group={group.id === AI_TAB_GROUP_ID ? "true" : undefined}
      data-group-color={group.color}
      data-empty={!tab ? "true" : undefined}
      data-group-depth={path.indexOf(group)}
      data-collapsed={group.collapsed ? "true" : undefined}
      data-current-group={group.id === activeGroup ? "true" : undefined}
      data-split={group.split ? "true" : undefined}
      data-dragging={groupDragging ? "true" : undefined}
      data-reordering={drag?.dragging ? "true" : undefined}
      data-drop-target={drag?.groupReady && dropGroup?.id === group.id ? "true" : undefined}
      style={{ "--group-color": TAB_GROUP_COLORS[group.color], transform: `translateX(${groupDragging ? drag?.offset ?? 0 : shift}px)` } as CSSProperties} aria-expanded={idleAi ? undefined : !group.collapsed}
      aria-label={idleAi ? "Open AI tabs" : `${group.collapsed ? "Expand" : "Collapse"} ${group.name || "tab group"}, ${groupCounts.get(group.id) ?? 0} tabs`}
      title={group.id === AI_TAB_GROUP_ID ? "Pages opened by Breadboard · Right-click to manage" : `${path.map(group => group.name || "Tab group").join(" / ")} · Drag onto a group to nest; right-click to manage`}
      onPointerDown={event => { if (tab && group.id !== AI_TAB_GROUP_ID) onTabPointerDown(event, event.currentTarget, tab, group.id); }}
      onClick={event => {
        if (event.detail > 0 && suppressGroupClick.current === group.id) { suppressGroupClick.current = null; return; }
        if (idleAi) {
          void sendDesktopTabsCommand({ type: "group-action", groupId: group.id, action: "show-ai-info" });
          return;
        }
        void sendDesktopTabsCommand({ type: "group-update", groupId: group.id, collapsed: !group.collapsed });
      }}
      onContextMenu={event => { event.preventDefault(); event.stopPropagation(); const rect = event.currentTarget.getBoundingClientRect();
        void sendDesktopTabsCommand({ type: "group-menu", groupId: group.id, x: Math.max(0, rect.left), y: rect.bottom + 6 }); }}
      onKeyDown={event => { if ((event.shiftKey && event.key === "F10") || event.key === "ContextMenu") {
        event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect();
        void sendDesktopTabsCommand({ type: "group-menu", groupId: group.id, x: Math.max(0, rect.left), y: rect.bottom + 6 });
      } }}>
      {group.id === AI_TAB_GROUP_ID ? <svg className="bb-tab-group-ai-icon" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg> : null}
      {group.id !== AI_TAB_GROUP_ID && (group.name || group.parentId) ? <span>{"↳ ".repeat(path.indexOf(group))}{group.name || "Tab group"}</span> : null}
    </button>;
  }

  return (
    <div className="bb-tabstrip">
      <button ref={previousRef} type="button" className="bb-tab-scroll" hidden={!overflow.present}
        disabled={!overflow.left} aria-label="Scroll tabs left" title="Scroll tabs left" onClick={() => scrollTabs(-1)}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m10 4-4 4 4 4" {...STROKE} /></svg>
      </button>
      <div ref={stripRef} className="bb-tabstrip-scroll" role="tablist" aria-label="Browser tabs"
        onPointerDown={event => {
          const element = (event.target as Element).closest<HTMLElement>("[data-tab-id]");
          if (!element) return;
          const id = Number(element.dataset.tabId);
          const tab = visibleTabs.find(tab => tab.id === id);
          if (tab) onTabPointerDown(event, element, tab);
        }}
        onLostPointerCapture={event => {
          if (!state.persistentShell && dragRef.current?.pointerId === event.pointerId) cancelDrag();
        }}
        onContextMenu={event => {
          const element = (event.target as Element).closest<HTMLElement>("[data-tab-id]");
          if (!element) return;
          event.preventDefault();
          event.stopPropagation();
          openTabMenu(Number(element.dataset.tabId), event.clientX, event.clientY);
        }}
        onKeyDown={event => {
          const element = (event.target as Element).closest<HTMLElement>("[data-tab-id]");
          if (!element) return;
          const id = Number(element.dataset.tabId);
          if ((event.shiftKey && event.key === "F10") || event.key === "ContextMenu") {
            event.preventDefault();
            event.stopPropagation();
            const rect = element.getBoundingClientRect();
            openTabMenu(id, rect.left, rect.bottom);
            return;
          }
          if (event.target !== element) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            void sendDesktopTabsCommand({ type: "activate", id });
          }
          if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
            event.preventDefault();
            const position = visibleTabs.findIndex(tab => tab.id === id);
            const next = event.key === "Home" ? visibleTabs[0] : event.key === "End" ? visibleTabs[visibleTabs.length - 1]
              : visibleTabs[(position + (event.key === "ArrowRight" ? 1 : -1) + visibleTabs.length) % visibleTabs.length];
            event.currentTarget.querySelector<HTMLElement>(`[data-tab-id="${next.id}"]`)?.focus();
            void sendDesktopTabsCommand({ type: "activate", id: next.id });
          }
        }}
      >
      {groups.filter(group => group.id === AI_TAB_GROUP_ID && !groupCounts.has(group.id)).map(group => renderGroupMarker(group))}
      {state.tabs.map((tab, index) => {
        const path = (tab.groupId && groupPaths.get(tab.groupId)) || EMPTY_GROUPS;
        const group = path.at(-1);
        const previousId = state.tabs[index - 1]?.groupId;
        const previousPath = (previousId && groupPaths.get(previousId)) || EMPTY_GROUPS;
        const dragging = drag?.dragging === true && (drag.groupId ? isInTabGroup(groups, tab.groupId, drag.groupId) : drag.id === tab.id);
        const shift = previewReorder && !dragging ? sourceIndex < drag.target && index >= sourceIndex + sourceCount && index < drag.target + sourceCount ? -draggedWidth
          : sourceIndex > drag.target && index >= drag.target && index < sourceIndex ? draggedWidth : 0 : 0;
        const groupMarker = !group ? null : path.filter((group, depth) => !previousPath.some(previous => previous.id === group.id) && !path.slice(0, depth).some(parent => parent.collapsed)).map(group => {
          return renderGroupMarker(group, tab, shift);
        });
        if (group && path.some(group => group.collapsed)) return <Fragment key={tab.id}>{groupMarker}</Fragment>;
        const shortcutNumber = index < 8 ? index + 1 : index === state.tabs.length - 1 ? 9 : null;
        return (
          <Fragment key={tab.id}>
            {groupMarker}
            <CaptionTab
              id={tab.id}
              title={tab.title}
              url={tab.url}
              loading={tab.loading}
              learnActive={tab.learnActive}
              anchored={tab.anchored}
              highlighted={tab.highlighted}
              aiOpened={tab.aiOpened || tab.browser?.aiOpened}
              browser={!!tab.browser}
              privateBrowsing={tab.browser?.private}
              favicon={tab.browser?.favicon}
              address={tab.browser?.address}
              active={tab.id === state.activeId}
              shortcut={shortcutNumber ? `${ariaShortcutModifier}+${shortcutNumber}` : undefined}
              groupColor={group && TAB_GROUP_COLORS[group.color]}
              groupEnd={group && state.tabs[index + 1]?.groupId !== group.id}
              splitVisible={group?.split && activeGroupId === group.id}
              dropColor={drag?.groupReady && drag.drop?.groupTargetId === tab.id ? dropColor : undefined}
              dragging={dragging}
              reordering={drag?.dragging}
              offset={dragging ? drag?.offset ?? 0 : shift}
            />
          </Fragment>
        );
      })}
      </div>
      <button ref={nextRef} type="button" className="bb-tab-scroll" hidden={!overflow.present}
        disabled={!overflow.right} aria-label="Scroll tabs right" title="Scroll tabs right" onClick={() => scrollTabs(1)}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 4 4 4-4 4" {...STROKE} /></svg>
      </button>
      {state.savedGroups?.length ? <button type="button" className="bb-tab-saved" aria-label="Saved tab groups" title="Saved tab groups"
        onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); void sendDesktopTabsCommand({ type: "group-menu", x: Math.max(0, rect.left), y: rect.bottom + 6 }); }}>▣</button> : null}
      {drag?.dragging && drag.splitSide && typeof document !== "undefined" ? createPortal(<div className="bb-tab-split-preview" data-side={drag.splitSide}
        style={{ top: Math.max(136, drag.stripBottom + 40), height: Math.max(1, (state.contentHeight ?? window.innerHeight) - Math.max(136, drag.stripBottom + 40)) }}>
        <span role="status">Release to split {drag.splitSide} and group tabs</span>
      </div>, document.body) : null}
      {drag?.dragging && drag.drop && typeof document !== "undefined" ? createPortal(<div className="bb-tab-drag-feedback" style={{ "--drop-color": dropColor } as CSSProperties}>
        {!drag.groupReady ? <span className="bb-tab-drop-line" style={{ left: markerX, top: drag.stripTop + 5 }} /> : null}
        <span className="bb-tab-drop-hint" role="status" style={{ left: Math.max(8, Math.min(drag.clientX - 90, window.innerWidth - 300)), top: drag.stripBottom + 4 }}>
          {drag.drop.nestGroupId ? drag.groupReady ? `Release to add to ${dropGroup?.name || "group"}` : "Hold to nest inside group" : drag.groupId ? "Release to move group" : drag.drop.groupTargetId !== undefined ? drag.groupReady ? dropGroup ? `Release to add to ${dropGroup.name || "group"}` : "Release to create group" : "Hold to group · Move to edge to reorder" : "Release to move tab"}
        </span>
      </div>, document.body) : null}
      <button
        type="button"
        className="bb-tab-new"
        aria-label="New tab"
        title="New tab (Ctrl+T)"
        onClick={() => {
          void sendDesktopTabsCommand({ type: "new" });
        }}
      >
        <PlusGlyph />
      </button>
    </div>
  );
}

// Shell snapshots recreate tab objects even when only a site's progress or
// find result changed. Pass the fields the caption paints so React can reuse
// unchanged tabs during those updates, selection, scrolling and drag previews.
interface CaptionTabProps extends Pick<DesktopTabView,
  "id" | "title" | "url" | "loading" | "learnActive" | "anchored" | "highlighted" | "aiOpened"> {
  browser: boolean;
  privateBrowsing?: boolean;
  favicon?: string;
  address?: string;
  active: boolean;
  shortcut?: string;
  groupColor?: string;
  groupEnd?: boolean;
  splitVisible?: boolean;
  dropColor?: string;
  dragging: boolean;
  reordering?: boolean;
  offset: number;
}

const CaptionTab = memo(function CaptionTab(tab: CaptionTabProps) {
  const { active, aiOpened, favicon: reportedFavicon } = tab;
  const label = `${tab.privateBrowsing && tab.title !== "Private Tab" ? "Private · " : ""}${tabLabel(tab.title, tab.url)}`;
  const kind = tab.browser ? "browser" : describeTabUrl(tab.url).kind;
  const learning = kind === "workspace" && tab.learnActive === true;
  const activityDescription = aiOpened ? `${label} — AI task; closes when finished` : learning ? `${label} — Learn in progress` : label;
  const description = tab.highlighted ? `${activityDescription} — Highlighted` : activityDescription;
  const fallbackFavicon = tab.privateBrowsing ? undefined : browserTabFaviconFallback(tab.address);
  const favicon = tab.privateBrowsing ? undefined : reportedFavicon ?? fallbackFavicon;
  return (
    <div
      role="tab"
      tabIndex={active ? 0 : -1}
      aria-selected={active}
      aria-haspopup="menu"
      title={description}
      aria-keyshortcuts={tab.shortcut}
      aria-label={description}
      className="bb-tab"
      data-tab-id={tab.id}
      data-active={active ? "true" : undefined}
      data-anchored={tab.anchored ? "true" : undefined}
      data-highlighted={tab.highlighted ? "true" : undefined}
      data-loading={tab.loading ? "true" : undefined}
      data-learning={learning ? "true" : undefined}
      data-ai-opened={aiOpened ? "true" : undefined}
      data-dragging={tab.dragging ? "true" : undefined}
      data-reordering={tab.reordering ? "true" : undefined}
      data-grouped={tab.groupColor ? "true" : undefined}
      data-split-visible={tab.splitVisible ? "true" : undefined}
      data-group-end={tab.groupEnd ? "true" : undefined}
      data-group-target={tab.dropColor ? "true" : undefined}
      style={{
        "--group-color": tab.groupColor,
        "--drop-color": tab.dropColor,
        transform: `translateX(${tab.offset}px)`,
      } as CSSProperties}
      onAuxClick={(event) => {
        // The middle button closes a tab, as it does in a browser.
        if (event.button !== 1) return;
        event.preventDefault();
        void sendDesktopTabsCommand({ type: "close", id: tab.id });
      }}
    >
      <span className="bb-tab-selection" aria-hidden="true" />
      <span className="bb-tab-glyph" aria-hidden="true">
        {tab.loading && !learning ? (
          <BreadboardLoader className="bb-tab-loader" />
        ) : favicon ? (
          <span className="bb-tab-favicon-frame">
            <TabGlyph kind="browser" />
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              key={`${reportedFavicon ?? ""}|${fallbackFavicon ?? ""}`}
              className="bb-tab-favicon"
              src={favicon}
              alt=""
              data-fallback={reportedFavicon ? undefined : "true"}
              onError={(event) => {
                const image = event.currentTarget;
                if (fallbackFavicon && image.dataset.fallback !== "true") {
                  image.dataset.fallback = "true";
                  image.src = fallbackFavicon;
                } else {
                  image.hidden = true;
                }
              }}
            />
          </span>
        ) : (
          <TabGlyph kind={kind} privateBrowsing={tab.privateBrowsing} />
        )}
      </span>
      <span className="bb-tab-title">{label}</span>
      <button
        type="button"
        className="bb-tab-anchor"
        hidden={tab.privateBrowsing === true}
        aria-label={`${tab.anchored ? "Unanchor" : "Anchor"} ${label}`}
        aria-pressed={tab.anchored === true}
        title={tab.anchored ? "Unanchor tab to change screens or close it" : "Anchor tab to keep this screen open"}
        onPointerDown={(event) => event.stopPropagation()}
        onAuxClick={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          void sendDesktopTabsCommand({ type: "anchor", id: tab.id });
        }}
      >
        <svg viewBox="0 0 14 14" aria-hidden="true">
          <circle cx="7" cy="3" r="1.5" {...STROKE} />
          <path d="M7 4.5v8M4.5 6.5h5M2 8.5v1a5 3 0 0 0 10 0v-1M2 8.5l-1 1M12 8.5l1 1" {...STROKE} />
        </svg>
      </button>
      <button
        type="button"
        className="bb-tab-close"
        aria-label={`Close ${label}`}
        disabled={tab.anchored === true}
        title={tab.anchored ? "Unanchor tab before closing" : `Close ${label}`}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          void sendDesktopTabsCommand({ type: "close", id: tab.id });
        }}
      >
        <CloseGlyph />
      </button>
    </div>
  );
});

const STROKE = {
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  fill: "none",
};

/** A small mark for the kind of page a tab shows, so a row of tabs reads at
 *  a glance even when several share a name. */
function TabGlyph({ kind, privateBrowsing = false }: { kind: DesktopTabKind; privateBrowsing?: boolean }) {
  if (kind === "browser" && privateBrowsing) {
    return (
      <svg viewBox="0 0 14 14">
        <path d="M1.5 5.3c1.8-1.1 3.5-1.1 5.5-.2 2-.9 3.7-.9 5.5.2l-.5 3.2c-.3 1.7-2.4 2.2-3.6 1L7 8.2l-1.4 1.3c-1.2 1.2-3.3.7-3.6-1z" {...STROKE} />
        <path d="m3.4 6.7 1.5.4m4.2 0 1.5-.4" {...STROKE} />
      </svg>
    );
  }
  switch (kind) {
    case "plan":
      return (
        <svg viewBox="0 0 14 14">
          <path d="M2.5 3.5h9M2.5 7h9M2.5 10.5h5.5" {...STROKE} />
        </svg>
      );
    case "organization":
      return (
        <svg viewBox="0 0 14 14">
          <circle cx="7" cy="4" r="2" {...STROKE} />
          <circle cx="3" cy="10.5" r="1.7" {...STROKE} />
          <circle cx="11" cy="10.5" r="1.7" {...STROKE} />
          <path d="M5.6 5.4L4 8.9M8.4 5.4L10 8.9" {...STROKE} />
        </svg>
      );
    case "settings":
      return <Settings strokeWidth={2} />;
    case "code":
      return <VSCodeIcon />;
    case "gestures":
      return <Hand strokeWidth={2} />;
    case "office":
      return <LayoutGrid strokeWidth={2} />;
    case "knowledge":
      return <KnowledgeIcon size={16} />;
    case "crumbs":
      return <CrumbsIcon strokeWidth={2} />;
    case "design":
      return <Palette strokeWidth={2} />;
    case "video-studio":
      return <Clapperboard strokeWidth={2} />;
    case "screen-time":
      return <ChartNoAxesColumn strokeWidth={2} />;
    case "calendar":
      return (
        <svg viewBox="0 0 14 14">
          <rect x="1.8" y="2.8" width="10.4" height="9.4" rx="1.4" {...STROKE} />
          <path d="M1.8 6h10.4M4.5 1.5v2.5M9.5 1.5v2.5" {...STROKE} />
        </svg>
      );
    case "gardens":
    case "lessons":
      return (
        <svg viewBox="0 0 14 14">
          <path d="M7 12.5V6.5" {...STROKE} />
          <path d="M7 7.5C7 4 9 2 12.3 1.8 12.2 5.2 10.3 7.3 7 7.5z" {...STROKE} />
          <path d="M7 9.8C7 7.6 5.6 6.2 3 6.1c.1 2.5 1.5 3.8 4 3.7z" {...STROKE} />
        </svg>
      );
    case "pdf":
      return (
        <svg viewBox="0 0 14 14">
          <path d="M3 1.5h5l3 3v7a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z" {...STROKE} />
          <path d="M8 1.5v3h3" {...STROKE} />
          <text x="6.5" y="9.7" textAnchor="middle" fill="currentColor" fontSize="4.1" fontWeight="700" fontFamily="Arial, sans-serif">PDF</text>
        </svg>
      );
    case "workspace":
      return (
        <svg viewBox="0 0 14 14">
          <rect x="1.8" y="2.3" width="10.4" height="9.4" rx="1.4" {...STROKE} />
          <path d="M1.8 5.4h10.4M5.4 5.4v6.3" {...STROKE} />
        </svg>
      );
    case "timer":
      return (
        <svg viewBox="0 0 14 14">
          <circle cx="7" cy="7.6" r="4.6" {...STROKE} />
          <path d="M7 5v2.8l1.8 1.2M5.3 1.6h3.4" {...STROKE} />
        </svg>
      );
    case "browser":
      // A globe: the tab is the sandboxed web rather than a Breadboard place.
      return (
        <svg viewBox="0 0 14 14">
          <circle cx="7" cy="7" r="5.2" {...STROKE} />
          <path d="M1.8 7h10.4M7 1.8c-1.9 1.6-1.9 8.8 0 10.4M7 1.8c1.9 1.6 1.9 8.8 0 10.4" {...STROKE} />
        </svg>
      );
    case "new":
      return (
        <svg viewBox="0 0 14 14">
          <path d="M7 2.5v9M2.5 7h9" {...STROKE} />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 14 14">
          <path d="M3.5 1.8h4.6l3 3v7.4a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V2.8a1 1 0 0 1 1-1z" {...STROKE} />
          <path d="M8 1.8v3h3" {...STROKE} />
        </svg>
      );
  }
}

function CloseGlyph() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" {...STROKE} strokeWidth={1.4} />
    </svg>
  );
}

function PlusGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M6 1.5v9M1.5 6h9" {...STROKE} />
    </svg>
  );
}
