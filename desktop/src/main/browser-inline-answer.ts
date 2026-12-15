import { setNotificationViewVisible, trackTransparentNotificationView } from "./notification-visible-region";
import { WebContentsView, type BrowserWindow, type Rectangle } from "electron";
import { rendererWebPreferences } from "./window-options";
import { IPC_CHANNELS } from "../shared/ipc-contract";
import type { BrowserSelection } from "../shared/web-text-selection";
import type { BrowserInlineAnswerState } from "../shared/browser-inline-answer";

/** A card-sized trusted view. The rest of the website keeps receiving input. */
export class BrowserInlineAnswer {
  readonly view: WebContentsView;
  readonly contents;
  readonly selection: BrowserSelection;
  private closed = false;
  private ready = false;
  // The highlight can scroll out of sight independently of the tab being
  // parked. A late position or resize must never reveal a background card.
  private presented = true;
  private size = { width: 612, height: 220 };
  /** Every open card, relative to the root card's home; the cards move inside it. */
  private frame = { x: 0, y: 0, width: 612, height: 220 };
  private home = "";
  private visible = true;
  private viewport: Rectangle;
  private anchor: { x: number; y: number; height?: number };
  state: BrowserInlineAnswerState;
  get isClosed() { return this.closed; }
  get isVisible() { return this.ready && !this.closed && this.presented && this.visible; }
  constructor(private window: BrowserWindow, readonly ownerId: number, selection: BrowserSelection,
    viewport: Rectangle, anchor: { x: number; y: number; height?: number }, preloadPath: string, private onClose: () => void, private note?: string,
    private focusOnResize = true) {
    this.selection = selection; this.viewport = viewport; this.anchor = anchor;
    this.state = { requestId: selection.requestId!, selectionId: selection.reference!.id, content: { pending: false, canAsk: false } };
    this.view = new WebContentsView({ webPreferences: rendererWebPreferences(preloadPath) });
    this.contents = this.view.webContents;
    this.view.setBackgroundColor("#00000000");
    trackTransparentNotificationView(this.view, '.bb-inline-answer, .bb-chat-selection-menu, [role="dialog"]');
    this.view.setBounds({ x: viewport.x + viewport.width - 1, y: viewport.y - 999, width: Math.min(612, viewport.width), height: 1000 });
    window.contentView.addChildView(this.view);
    this.contents.setWindowOpenHandler(() => ({ action: "deny" }));
    this.contents.on("will-navigate", event => event.preventDefault());
    this.contents.on("render-process-gone", () => this.close());
  }
  publish() {
    if (!this.ready || this.closed || this.contents.isDestroyed()) return;
    this.contents.send(IPC_CHANNELS.browserInlineAnswerState, { ...this.state, content: { ...this.state.content, note: this.note }, selection: this.selection.reference,
      conversationId: this.selection.conversationId,
      viewport: { width: this.viewport.width / this.zoom(), height: this.viewport.height / this.zoom() } });
  }
  connect() { this.ready = true; this.home = ""; this.publish(); this.layout(); }
  update(state: BrowserInlineAnswerState) { this.state = { ...state, content: { ...state.content, ownerReady: true } }; this.publish(); }
  park() {
    if (!this.presented || this.closed) return;
    this.presented = false;
    this.focusOnResize = false;
    setNotificationViewVisible(this.view, false);
  }
  present(viewport: Rectangle) {
    this.presented = true;
    this.position(viewport);
  }
  position(viewport: Rectangle, anchor = this.anchor, visible = this.visible) {
    const changed = viewport.width !== this.viewport.width || viewport.height !== this.viewport.height;
    this.viewport = viewport; this.anchor = anchor; this.visible = visible; this.layout();
    if (changed) this.publish();
  }
  /** The card reports CSS pixels; the shared page zoom makes those larger than window pixels. */
  private zoom() { return this.contents.isDestroyed() ? 1 : this.contents.getZoomFactor() || 1; }
  resize(width: number, height: number, frame: { x: number; y: number; width: number; height: number }) {
    const zoom = this.zoom();
    this.size = { width: width * zoom, height: height * zoom };
    this.frame = { x: frame.x * zoom, y: frame.y * zoom, width: frame.width * zoom, height: frame.height * zoom }; this.layout();
    if (this.focusOnResize && this.isVisible && !this.contents.isDestroyed()) {
      this.focusOnResize = false;
      this.contents.focus();
    }
  }
  private layout() {
    if (this.closed || this.window.isDestroyed()) return;
    const pane = this.viewport;
    const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
    // The root card's home follows its highlight; the view then covers every
    // open card around it, shifted as a whole to stay on the webpage.
    const rootWidth = Math.min(this.size.width, pane.width), rootHeight = Math.min(this.size.height, pane.height);
    const below = this.anchor.y + (this.anchor.height ?? 18) + 6;
    const y = pane.height - below >= rootHeight || below < pane.height / 2 ? below : this.anchor.y - rootHeight - 6;
    const homeX = clamp(pane.x + this.anchor.x - 24, pane.x, pane.x + pane.width - rootWidth);
    const homeY = clamp(pane.y + y, pane.y, pane.y + pane.height - rootHeight);
    // The card page keeps every card on the webpage from this point.
    const zoom = this.zoom(), home = { x: (homeX - pane.x) / zoom, y: (homeY - pane.y) / zoom };
    if (this.ready && !this.contents.isDestroyed() && JSON.stringify(home) !== this.home) {
      this.home = JSON.stringify(home); this.contents.send(IPC_CHANNELS.browserInlineAnswerState, { home });
    }
    // ponytail: a frame wider than the webpage is cut at its right/bottom edge.
    const width = Math.max(1, Math.min(this.frame.width, pane.width));
    const height = Math.max(1, Math.min(this.frame.height, pane.height));
    this.view.setBounds({ width: Math.ceil(width), height: Math.ceil(height),
      x: Math.round(clamp(homeX + this.frame.x, pane.x, pane.x + pane.width - width)),
      y: Math.round(clamp(homeY + this.frame.y, pane.y, pane.y + pane.height - height)) });
    setNotificationViewVisible(this.view, this.presented && this.visible);
  }
  close() {
    if (this.closed) return; this.closed = true;
    if (!this.window.isDestroyed()) this.window.contentView.removeChildView(this.view);
    this.onClose();
    if (!this.contents.isDestroyed()) { this.contents.stop(); this.contents.close(); }
  }
}
