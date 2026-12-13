import { LitElement, css, html, svg, nothing } from "lit";
import { property, state } from "lit/decorators.js";
import { keyed } from "lit/directives/keyed.js";
import { customElement } from "./define";
import {
  type ActivityEntry,
  ANY_STATE,
  ANY_STATE_NAME,
  type Machine,
  type StateDef,
  type TransitionDef,
  stateName,
} from "./api";
import { describeTransition, describeTransitionLines, truncate } from "./describe";
import type { HomeAssistant } from "./ha-types";
import { menuStyles } from "./styles";

export type Selection = { kind: "state" | "transition"; id: string } | null;

const NODE_H = 48;
const MIN_W = 110;
const CHAR_W = 8.2;
const MAX_NAME = 24;
const LABEL_MAX = 28;
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 3;
/** How far (px) a press can move and still count as a click (or a long press), not a drag. */
const clickSlop = (ev: PointerEvent) => (ev.pointerType === "mouse" ? 4 : 10);

/** Whether this is mainly used by touch (a phone or tablet), for the wording of hints. */
export const isTouch = () => matchMedia("(pointer: coarse)").matches;

interface Point {
  x: number;
  y: number;
}

interface Box extends Point {
  w: number;
  h: number;
}

/** How long a flash takes to fade, and the gap between the steps of a chain. */
const FLASH_MS = 1800;
const FLASH_STEP_MS = 300;

type Drag =
  | { kind: "pan"; startX: number; startY: number; viewX: number; viewY: number }
  | { kind: "node"; id: string; offX: number; offY: number; startX: number; startY: number; moved: boolean };

/**
 * A transition being drawn from a state's + handle. Either the button is still down from pressing the
 * handle (`held`: releasing over a state connects to it, or, if the pointer hasn't moved, carries on as a
 * click), or the + was clicked and the arrow follows the pointer until a state is clicked.
 */
interface Connecting {
  from: string;
  to: Point;
  held: boolean;
  startX: number;
  startY: number;
  moved: boolean;
}

const clampZoom = (k: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k));

const distance = (x1: number, y1: number, x2: number, y2: number) => Math.hypot(x2 - x1, y2 - y1);

function contains(b: Box, p: Point): boolean {
  return Math.abs(p.x - b.x) <= b.w / 2 && Math.abs(p.y - b.y) <= b.h / 2;
}

/** The smallest rectangle around the boxes. */
function bounds(boxes: Box[]): { left: number; right: number; top: number; bottom: number } {
  return {
    left: Math.min(...boxes.map((b) => b.x - b.w / 2)),
    right: Math.max(...boxes.map((b) => b.x + b.w / 2)),
    top: Math.min(...boxes.map((b) => b.y - b.h / 2)),
    bottom: Math.max(...boxes.map((b) => b.y + b.h / 2)),
  };
}

function nodeWidth(name: string): number {
  return Math.max(MIN_W, truncate(name, MAX_NAME).length * CHAR_W + 36);
}

/** Keep getting this pointer's events while it's down, even off the canvas (if the browser will). */
function capture(ev: PointerEvent): void {
  try {
    (ev.currentTarget as Element).setPointerCapture(ev.pointerId);
  } catch {
    // No such active pointer (a synthetic event): the drag just ends if it leaves the canvas.
  }
}

/** Where the ray from the box's center in direction (dx, dy) leaves the box. */
function exitPoint(b: Box, dx: number, dy: number): Point {
  const sx = dx !== 0 ? b.w / 2 / Math.abs(dx) : Infinity;
  const sy = dy !== 0 ? b.h / 2 / Math.abs(dy) : Infinity;
  const s = Math.min(sx, sy);
  return { x: b.x + dx * s, y: b.y + dy * s };
}

/**
 * The machine drawn as boxes and arrows. Fires:
 *  - `select` {selection}
 *  - `move-state` {id, x, y} when a drag ends
 *  - `connect` {from, to} when a state's + handle is clicked then another state (or itself) is, or
 *    the handle is dragged onto it
 *  - `add-state` {x, y} on a double-click on empty space
 *  - `set-current` {id} and `delete-state` {id} from a state's context menu (right-click or long press)
 */
@customElement("sm-graph")
export class SmGraph extends LitElement {
  @property({ attribute: false }) hass!: HomeAssistant;
  @property({ attribute: false }) machine!: Machine;
  @property({ attribute: false }) selection: Selection = null;
  @property({ attribute: false }) currentState: string | null = null;
  /** States the running machine can be put in from the context menu: those in its saved version. */
  @property({ attribute: false }) settableStates: ReadonlySet<string> = new Set();

  /** screen = world * k + (x, y) */
  @state() private view = { x: 0, y: 0, k: 1 };
  @state() private drag?: Drag;
  /** Position of the node being dragged, until the drag ends and the editor updates the machine. */
  @state() private dragPos?: { id: string } & Point;
  @state() private connecting?: Connecting;
  /** While connecting by clicks: the state the button went down on (null: the background). */
  private connectDown?: string | null;
  /** A state's context menu, at a point in the element's own coordinates. */
  @state() private menu?: { id: string } & Point;
  private longPress?: { timer: number; startX: number; startY: number };
  /** Flashing states (left) and edges (taken): "state:<id>" / "edge:<id>" → a token that restarts it. */
  @state() private flashes = new Map<string, number>();
  private nextFlash = 0;
  private flashToken = 0;
  private onKey = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape") return;
    if (this.menu) this.menu = undefined;
    else if (this.connecting) this.connecting = undefined;
  };

  /** Touch (and pen) pointers down on the canvas, where they are now: two of them pinch-zoom. */
  private touches = new Map<number, Point>();
  /**
   * A pinch: the fingers' distance and midpoint and the view when it started. "ending" once a finger is
   * lifted, until the rest are: the one left mustn't carry on as a drag or end as a click.
   */
  private pinch?: { dist: number; mid: Point; view: { x: number; y: number; k: number } } | "ending";

  constructor() {
    super();
    // Capturing, so a pinch sees every finger before the nodes' and background's own handlers do.
    this.addEventListener("pointerdown", this.onTouchDown, { capture: true });
    this.addEventListener("pointermove", this.onTouchMove, { capture: true });
    this.addEventListener("pointerup", this.onTouchUp, { capture: true });
    this.addEventListener("pointercancel", this.onTouchUp, { capture: true });
  }

  private fitted = false;
  private resizeObserver = new ResizeObserver(() => {
    if (!this.fitted && this.clientWidth > 0) {
      this.fitted = true;
      this.fit();
    } else {
      // The side panel opening shrinks the canvas; keep the selection in view.
      this.revealSelection();
    }
  });

  connectedCallback(): void {
    super.connectedCallback();
    this.resizeObserver.observe(this);
    window.addEventListener("keydown", this.onKey);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.resizeObserver.disconnect();
    window.removeEventListener("keydown", this.onKey);
  }

  /** Center the machine in view, zoomed out enough to see all of it. */
  fit(): void {
    const rect = this.getBoundingClientRect();
    if (!rect.width) return;
    // Everything drawn, labels and curves included; before the first render, the states.
    const content = this.renderRoot.querySelector<SVGGElement>("g.content")?.getBBox();
    let minX, maxX, minY, maxY;
    if (content?.width) {
      [minX, maxX] = [content.x - 24, content.x + content.width + 24];
      [minY, maxY] = [content.y - 24, content.y + content.height + 24];
    } else {
      const b = bounds(this.nodes().map((s) => this.box(s)));
      [minX, maxX] = [b.left - 40, b.right + 40];
      [minY, maxY] = [b.top - 90, b.bottom + 40]; // room for self-loops
    }
    const k = Math.min(1.25, rect.width / (maxX - minX), rect.height / (maxY - minY));
    this.view = {
      k,
      x: rect.width / 2 - ((minX + maxX) / 2) * k,
      y: rect.height / 2 - ((minY + maxY) / 2) * k,
    };
  }

  /** Pan just enough that the selected state, or both ends of the selected transition, are in view. */
  revealSelection(): void {
    const sel = this.selection;
    if (!sel) return;
    const ids =
      sel.kind === "state"
        ? [sel.id]
        : (() => {
            const t = this.machine.transitions.find((t) => t.id === sel.id);
            return t ? [t.from, t.to] : [];
          })();
    const boxes = this.nodes().filter((s) => ids.includes(s.id)).map((s) => this.box(s));
    if (!boxes.length) return;
    const { k, x, y } = this.view;
    const margin = 40;
    // On screen.
    const b = bounds(boxes);
    const left = b.left * k + x - margin;
    const right = b.right * k + x + margin;
    const top = b.top * k + y - margin;
    const bottom = b.bottom * k + y + margin;
    const w = this.clientWidth;
    const h = this.clientHeight;
    const dx = left < 0 ? -left : right > w ? Math.max(w - right, -left) : 0;
    const dy = top < 0 ? -top : bottom > h ? Math.max(h - bottom, -top) : 0;
    if (dx || dy) this.view = { k, x: x + dx, y: y + dy };
  }

  /** The world point at the center of the view, for placing new states. */
  center(): Point {
    const rect = this.getBoundingClientRect();
    return this.toWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
  }

  private toWorld(clientX: number, clientY: number): Point {
    const rect = this.getBoundingClientRect();
    return {
      x: (clientX - rect.left - this.view.x) / this.view.k,
      y: (clientY - rect.top - this.view.y) / this.view.k,
    };
  }

  /** The "any state" node: a pseudo-state that any-state transitions start from. */
  private anyNode(): StateDef {
    let pos = this.machine.any_state;
    if (!pos) {
      // Default: above and left of everything else.
      const states = this.machine.states;
      pos = states.length
        ? {
            x: Math.min(...states.map((s) => s.x)) - 60,
            y: Math.min(...states.map((s) => s.y)) - 130,
          }
        : { x: 0, y: -130 };
    }
    return { id: ANY_STATE, name: ANY_STATE_NAME, actions: [], ...pos };
  }

  private nodes(): StateDef[] {
    return [...this.machine.states, this.anyNode()];
  }

  private box(s: StateDef): Box {
    const pos = this.dragPos?.id === s.id ? this.dragPos : s;
    return { x: pos.x, y: pos.y, w: nodeWidth(s.name), h: NODE_H };
  }

  /** The (topmost) state at a world point; not the any-state node, which isn't a state. */
  private stateAt(p: Point): StateDef | undefined {
    return [...this.machine.states].reverse().find((s) => contains(this.box(s), p));
  }

  private fire(type: string, detail: unknown): void {
    this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
  }

  // --- pointer handling ---

  // Pinch-zoom. While pinching, these stop the pointer events from reaching the other handlers below.

  private onTouchDown = (ev: PointerEvent): void => {
    if (ev.pointerType === "mouse") return;
    if (ev.isPrimary) {
      // The first finger of a new gesture: nothing else is down, whatever was missed.
      this.touches.clear();
      this.pinch = undefined;
    }
    this.touches.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (this.touches.size === 2) this.startPinch();
    if (!this.pinch) return;
    ev.stopPropagation();
    capture(ev);
  };

  private onTouchMove = (ev: PointerEvent): void => {
    if (!this.touches.has(ev.pointerId)) return;
    this.touches.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    const p = this.pinch;
    if (!p) return;
    ev.stopPropagation();
    if (p === "ending" || this.touches.size < 2) return;
    const { dist, mid } = this.pinchFrame();
    const rect = this.getBoundingClientRect();
    const k = clampZoom((p.view.k * dist) / p.dist);
    // The world point that was under the fingers' midpoint at the start stays under it as it moves.
    const wx = (p.mid.x - rect.left - p.view.x) / p.view.k;
    const wy = (p.mid.y - rect.top - p.view.y) / p.view.k;
    this.view = { k, x: mid.x - rect.left - wx * k, y: mid.y - rect.top - wy * k };
  };

  private onTouchUp = (ev: PointerEvent): void => {
    if (!this.touches.delete(ev.pointerId) || !this.pinch) return;
    ev.stopPropagation();
    if (this.touches.size === 0) this.pinch = undefined;
    else if (this.touches.size === 1) this.pinch = "ending";
    else this.pinch = { ...this.pinchFrame(), view: this.view }; // carry on with the fingers left
  };

  /** A second finger came down: whatever the first one started (a drag, a pan, a long press) is off. */
  private startPinch(): void {
    this.cancelLongPress();
    this.menu = undefined;
    this.drag = undefined;
    this.dragPos = undefined; // a state being dragged goes back where it was
    this.connectDown = undefined;
    if (this.connecting?.held) this.connecting = undefined;
    this.pinch = { ...this.pinchFrame(), view: this.view };
  }

  /** The distance between the first two fingers down, and their midpoint. */
  private pinchFrame(): { dist: number; mid: Point } {
    const [a, b] = [...this.touches.values()];
    return {
      dist: Math.max(Math.hypot(a.x - b.x, a.y - b.y), 1),
      mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    };
  }

  /**
   * Show a transition the running machine just took: its arrow and the state it left light up and
   * fade. Several arriving together (a chain of check-on-enter transitions) play one after another.
   */
  flash(entry: ActivityEntry): void {
    if (entry.type !== "transition") return;
    const now = performance.now();
    const at = Math.max(now, this.nextFlash);
    this.nextFlash = at + FLASH_STEP_MS;
    window.setTimeout(() => {
      if (entry.from) this.startFlash(`state:${entry.from}`);
      if (entry.transition_id) this.startFlash(`edge:${entry.transition_id}`);
    }, at - now);
  }

  private startFlash(key: string): void {
    const token = ++this.flashToken;
    this.flashes = new Map(this.flashes).set(key, token);
    window.setTimeout(() => {
      if (this.flashes.get(key) !== token) return; // flashed again since
      const flashes = new Map(this.flashes);
      flashes.delete(key);
      this.flashes = flashes;
    }, FLASH_MS);
  }

  /** A press anywhere on the canvas while the menu is open just closes it. */
  private closeMenu(ev: PointerEvent): boolean {
    if (!this.menu) return false;
    this.menu = undefined;
    ev.stopPropagation();
    return true;
  }

  private openMenu(s: StateDef, clientX: number, clientY: number): void {
    this.cancelLongPress();
    this.drag = undefined;
    this.connecting = undefined;
    const rect = this.getBoundingClientRect();
    this.menu = { id: s.id, x: clientX - rect.left, y: clientY - rect.top };
  }

  /** Move the menu inside the canvas, once it's rendered and has a size. */
  private placeMenu(): void {
    const box = this.renderRoot.querySelector<HTMLElement>(".menu");
    if (!this.menu || !box) return;
    const x = Math.max(4, Math.min(this.menu.x, this.clientWidth - box.offsetWidth - 4));
    const y = Math.max(4, Math.min(this.menu.y, this.clientHeight - box.offsetHeight - 4));
    if (x !== this.menu.x || y !== this.menu.y) this.menu = { ...this.menu, x, y };
  }

  private onContextMenu(ev: MouseEvent, s: StateDef): void {
    ev.preventDefault();
    ev.stopPropagation();
    this.openMenu(s, ev.clientX, ev.clientY);
  }

  private cancelLongPress(): void {
    if (this.longPress) window.clearTimeout(this.longPress.timer);
    this.longPress = undefined;
  }

  private onBackgroundDown(ev: PointerEvent): void {
    if (this.closeMenu(ev)) return;
    if (ev.button !== 0) return;
    if (this.connecting) this.connectDown = null;
    capture(ev);
    this.drag = {
      kind: "pan",
      startX: ev.clientX,
      startY: ev.clientY,
      viewX: this.view.x,
      viewY: this.view.y,
    };
  }

  private onNodeDown(ev: PointerEvent, s: StateDef): void {
    if (this.closeMenu(ev)) return;
    if (ev.button !== 0) return;
    ev.stopPropagation();
    if (ev.pointerType !== "mouse" && !this.connecting) {
      // A long press opens the context menu; moving first makes it a drag instead.
      const { clientX, clientY } = ev;
      this.cancelLongPress();
      this.longPress = {
        timer: window.setTimeout(() => this.openMenu(s, clientX, clientY), 500),
        startX: clientX,
        startY: clientY,
      };
    }
    if (this.connecting) {
      // Any state can't be a target: like a click on the background.
      this.connectDown = s.id === ANY_STATE ? null : s.id;
      return;
    }
    capture(ev);
    const p = this.toWorld(ev.clientX, ev.clientY);
    this.drag = {
      kind: "node",
      id: s.id,
      offX: p.x - s.x,
      offY: p.y - s.y,
      startX: ev.clientX,
      startY: ev.clientY,
      moved: false,
    };
  }

  private onHandleDown(ev: PointerEvent, s: StateDef): void {
    if (this.closeMenu(ev)) return;
    if (ev.button !== 0) return;
    if (this.connecting) {
      this.onNodeDown(ev, s); // a click on a state's handle while connecting is a click on the state
      return;
    }
    ev.stopPropagation();
    capture(ev);
    this.connecting = {
      from: s.id,
      to: this.toWorld(ev.clientX, ev.clientY),
      held: true,
      startX: ev.clientX,
      startY: ev.clientY,
      moved: false,
    };
  }

  private onMove(ev: PointerEvent): void {
    const lp = this.longPress;
    if (lp && distance(lp.startX, lp.startY, ev.clientX, ev.clientY) >= clickSlop(ev)) this.cancelLongPress();
    const c = this.connecting;
    if (c) {
      const moved = c.moved || distance(c.startX, c.startY, ev.clientX, ev.clientY) >= clickSlop(ev);
      this.connecting = { ...c, to: this.toWorld(ev.clientX, ev.clientY), moved };
    }
    const d = this.drag;
    if (!d) return;
    if (d.kind === "pan") {
      this.view = {
        ...this.view,
        x: d.viewX + ev.clientX - d.startX,
        y: d.viewY + ev.clientY - d.startY,
      };
    } else if (d.kind === "node") {
      if (!d.moved && distance(d.startX, d.startY, ev.clientX, ev.clientY) < clickSlop(ev)) return;
      d.moved = true;
      const p = this.toWorld(ev.clientX, ev.clientY);
      this.dragPos = { id: d.id, x: Math.round(p.x - d.offX), y: Math.round(p.y - d.offY) };
    }
  }

  private onUp(ev: PointerEvent): void {
    this.cancelLongPress();
    const d = this.drag;
    this.drag = undefined;
    if (this.connecting) {
      this.connectUp(ev, d);
      return;
    }
    if (!d) return;
    if (d.kind === "pan") {
      if (distance(d.startX, d.startY, ev.clientX, ev.clientY) < clickSlop(ev)) {
        this.fire("select", { selection: null });
      }
    } else if (d.kind === "node") {
      if (d.moved && this.dragPos) {
        this.fire("move-state", { ...this.dragPos });
      } else {
        this.fire("select", { selection: { kind: "state", id: d.id } });
      }
      // Keep showing the dragged position until the editor passes the moved machine back in.
    }
  }

  private connectUp(ev: PointerEvent, d: Drag | undefined): void {
    const c = this.connecting!;
    const down = this.connectDown;
    this.connectDown = undefined;
    const target = this.stateAt(this.toWorld(ev.clientX, ev.clientY));
    const connect = (to: string) => {
      this.connecting = undefined;
      this.fire("connect", { from: c.from, to });
    };
    if (c.held) {
      if (!c.moved) {
        // The + was clicked rather than dragged: carry on until a state is clicked.
        this.connecting = { ...c, held: false };
      } else if (target) {
        connect(target.id);
      } else {
        this.connecting = undefined;
      }
      return;
    }
    if (down === undefined) return; // not a click that started while connecting
    if (down !== null) {
      if (target?.id === down) connect(down);
      return;
    }
    // A click on the background cancels; dragging it pans and carries on.
    const panned = d?.kind === "pan" && distance(d.startX, d.startY, ev.clientX, ev.clientY) >= clickSlop(ev);
    if (!panned) this.connecting = undefined;
  }

  private onWheel(ev: WheelEvent): void {
    ev.preventDefault();
    this.menu = undefined;
    const rect = this.getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;
    const k = clampZoom(this.view.k * Math.exp(-ev.deltaY * 0.0015));
    const ratio = k / this.view.k;
    this.view = { k, x: sx - (sx - this.view.x) * ratio, y: sy - (sy - this.view.y) * ratio };
  }

  private onDblClick(ev: MouseEvent): void {
    const p = this.toWorld(ev.clientX, ev.clientY);
    if (this.nodes().some((s) => contains(this.box(s), p))) return;
    this.fire("add-state", { x: Math.round(p.x), y: Math.round(p.y) });
  }

  protected willUpdate(changed: Map<string, unknown>): void {
    if (changed.has("machine") && this.dragPos && !this.drag) {
      this.dragPos = undefined;
    }
  }

  protected updated(changed: Map<string, unknown>): void {
    if (changed.has("menu")) this.placeMenu();
    if (changed.has("selection") && this.selection && this.fitted) this.revealSelection();
  }

  // --- rendering ---

  protected render() {
    const { x, y, k } = this.view;
    const byId = new Map(this.nodes().map((s) => [s.id, s]));
    return html`
      <svg
        @pointerdown=${this.onBackgroundDown}
        @pointermove=${this.onMove}
        @pointerup=${this.onUp}
        @pointercancel=${this.onUp}
        @wheel=${this.onWheel}
        @dblclick=${this.onDblClick}
        class="${this.drag?.kind === "pan" ? "panning" : ""} ${this.connecting ? "connecting" : ""}"
      >
        <defs>
          ${["normal", "selected", "pending", "on-enter"].map(
            (kind) => svg`
              <marker id="arrow-${kind}" class=${kind} viewBox="0 0 10 10" refX="9" refY="5"
                markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" />
              </marker>`,
          )}
          ${["on-enter", "selected"].map(
            // The hollow circle at the start of a check-on-enter transition.
            (kind) => svg`
              <marker id="enter-${kind}" class="enter ${kind}" viewBox="0 0 10 10" refX="5" refY="5"
                markerWidth="10" markerHeight="10" markerUnits="userSpaceOnUse">
                <circle cx="5" cy="5" r="4" />
              </marker>`,
          )}
          <filter id="node-shadow" x="-20%" y="-30%" width="140%" height="160%">
            <feDropShadow dx="0" dy="1" stdDeviation="2" flood-opacity="0.18" />
          </filter>
        </defs>
        <g class="content" transform="translate(${x},${y}) scale(${k})">
          ${this.renderInitialMarker(byId)} ${this.renderEdges(byId)}
          ${this.nodes().map((s) => this.renderNode(s))} ${this.renderPendingEdge(byId)}
        </g>
      </svg>
      ${this.machine.states.length
        ? nothing
        : html`<div class="hint">${isTouch() ? "Tap + State to add a state" : "Double-click to add a state"}</div>`}
      ${this.connecting && !this.connecting.held
        ? html`<div class="connect-hint">
            ${isTouch()
              ? "Tap the state the transition goes to, or elsewhere to cancel"
              : "Click the state the transition goes to · Esc to cancel"}
          </div>`
        : nothing}
      ${this.renderMenu()}
    `;
  }

  private renderInitialMarker(byId: Map<string, StateDef>) {
    const initial = this.machine.initial_state && byId.get(this.machine.initial_state);
    if (!initial) return nothing;
    const b = this.box(initial);
    const left = b.x - b.w / 2;
    return svg`
      <g class="initial">
        <circle cx=${left - 42} cy=${b.y} r="7" />
        <line x1=${left - 35} y1=${b.y} x2=${left - 1} y2=${b.y} marker-end="url(#arrow-normal)" />
      </g>`;
  }

  private renderEdges(byId: Map<string, StateDef>) {
    // Edges between the same two states fan out so each stays visible.
    const groups = new Map<string, TransitionDef[]>();
    for (const t of this.machine.transitions) {
      if (!byId.has(t.from) || !byId.has(t.to)) continue;
      const key = t.from === t.to ? t.from : [t.from, t.to].sort().join("|");
      groups.set(key, [...(groups.get(key) ?? []), t]);
    }
    const out: unknown[] = [];
    for (const group of groups.values()) {
      group.forEach((t, i) => {
        out.push(
          t.from === t.to
            ? this.renderSelfLoop(t, byId.get(t.from)!, i)
            : this.renderEdge(t, byId.get(t.from)!, byId.get(t.to)!, i, group.length),
        );
      });
    }
    return out;
  }

  private renderEdge(t: TransitionDef, from: StateDef, to: StateDef, i: number, n: number) {
    const a = this.box(from);
    const b = this.box(to);
    // The normal is taken in a fixed direction (by id) so A→B and B→A bend to opposite sides.
    const [p, q] = from.id < to.id ? [a, b] : [b, a];
    const len = Math.hypot(q.x - p.x, q.y - p.y) || 1;
    const nx = -(q.y - p.y) / len;
    const ny = (q.x - p.x) / len;
    const offset = n === 1 ? 0 : (i - (n - 1) / 2) * 56;
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    const cx = mx + nx * offset * 2;
    const cy = my + ny * offset * 2;
    const start = exitPoint(a, cx - a.x, cy - a.y);
    const end = exitPoint(b, cx - b.x, cy - b.y);
    const d = `M${start.x},${start.y} Q${cx},${cy} ${end.x},${end.y}`;
    // Label at the curve's midpoint. Of several edges between two states, each label goes on the outer
    // side of its curve, so labels of neighbouring curves don't overlap.
    const lx = 0.25 * start.x + 0.5 * cx + 0.25 * end.x;
    const ly = 0.25 * start.y + 0.5 * cy + 0.25 * end.y;
    const side = Math.sign(offset);
    return this.renderEdgeShape(t, d, lx, ly, { x: nx * side, y: ny * side });
  }

  private renderSelfLoop(t: TransitionDef, s: StateDef, i: number) {
    const b = this.box(s);
    const top = b.y - b.h / 2;
    const spread = 18 + i * 10;
    const height = 56 + i * 30;
    const d = `M${b.x - spread},${top} C${b.x - spread - 30},${top - height} ${b.x + spread + 30},${top - height} ${b.x + spread},${top}`;
    return this.renderEdgeShape(t, d, b.x, top - height * 0.75);
  }

  /** `push`: a unit vector to move the label along until its edge (not its centre) is at lx, ly. */
  private renderEdgeShape(
    t: TransitionDef,
    d: string,
    lx: number,
    ly: number,
    push?: { x: number; y: number },
  ) {
    const selected = this.selection?.kind === "transition" && this.selection.id === t.id;
    const lines = describeTransitionLines(this.hass, t).map((l) => truncate(l, LABEL_MAX));
    // An invisible box around the label text, so it's easy to click.
    const labelW = Math.max(...lines.map((l) => l.length)) * 6.2 + 8;
    const labelH = lines.length * 14 + 4;
    if (push && (push.x || push.y)) {
      // How far the box reaches in the push direction, plus a gap from the line.
      const reach = (labelW / 2) * Math.abs(push.x) + (labelH / 2) * Math.abs(push.y) + 2;
      lx += push.x * reach;
      ly += push.y * reach;
    }
    const onEnter = !!t.check_on_enter;
    const markers = selected ? "selected" : onEnter ? "on-enter" : "normal";
    const fromName = stateName(this.machine, t.from);
    const title = describeTransition(this.hass, t) +
      (onEnter ? ` (also checked on entering ${t.from === ANY_STATE ? "any state" : fromName})` : "");
    const select = (ev: Event) => {
      ev.stopPropagation();
      this.fire("select", { selection: { kind: "transition", id: t.id } });
    };
    return svg`
      <g class="edge ${selected ? "selected" : ""} ${onEnter ? "on-enter" : ""}
          ${t.triggers.length || t.after != null || onEnter ? "" : "untriggered"}"
        @pointerdown=${(ev: PointerEvent) => {
          ev.stopPropagation();
          this.connecting = undefined;
          this.menu = undefined;
        }} @click=${select}>
        <path class="hit" d=${d} />
        ${this.renderFlash(`edge:${t.id}`, svg`<path class="flash-line" d=${d} />`)}
        <path class="line" d=${d} marker-end="url(#arrow-${markers})"
          marker-start=${onEnter ? `url(#enter-${selected ? "selected" : "on-enter"})` : ""} />
        <g class="label" transform="translate(${lx},${ly})">
          <rect x=${-labelW / 2} y=${-labelH / 2} width=${labelW} height=${labelH} />
          ${lines.map(
            (line, i) => svg`<text text-anchor="middle" class=${i ? "cond" : ""}
              dy=${4 + (i - (lines.length - 1) / 2) * 14}>${line}</text>`,
          )}
        </g>
        <title>${title}</title>
      </g>`;
  }

  private renderMenu() {
    const m = this.menu;
    if (!m) return nothing;
    const s = this.nodes().find((n) => n.id === m.id);
    if (!s) return nothing;
    const any = s.id === ANY_STATE;
    const close = () => (this.menu = undefined);
    const newTransition = () => {
      close();
      // As after clicking the state's +: the arrow follows the pointer until a state is clicked.
      const rect = this.getBoundingClientRect();
      const to = this.toWorld(rect.left + m.x, rect.top + m.y);
      this.connecting = { from: s.id, to, held: false, startX: 0, startY: 0, moved: true };
    };
    const current = this.currentState === s.id;
    const settable = this.settableStates.has(s.id);
    return html`
      <div class="menu" style="left:${m.x}px; top:${m.y}px" role="menu"
        @pointerdown=${(ev: Event) => ev.stopPropagation()}
        @contextmenu=${(ev: Event) => ev.preventDefault()}>
        <div class="menu-title">${any ? "Any state" : s.name}</div>
        <button class="menu-item" role="menuitem" @click=${newTransition}>
          <ha-icon icon="mdi:arrow-right-thin"></ha-icon> New transition
        </button>
        ${any
          ? nothing
          : html`
              <button class="menu-item" role="menuitem" ?disabled=${current || !settable}
                title=${current
                  ? "The machine is in this state"
                  : settable
                    ? "Debugging: move the running machine here now, running this state's actions"
                    : "Save the machine first: the running machine doesn't have this state yet"}
                @click=${() => {
                  close();
                  this.fire("set-current", { id: s.id });
                }}>
                <ha-icon icon="mdi:debug-step-into"></ha-icon> Set current state
              </button>
              <div class="menu-sep"></div>
              <button class="menu-item danger" role="menuitem"
                @click=${() => {
                  close();
                  this.fire("delete-state", { id: s.id });
                }}>
                <ha-icon icon="mdi:delete"></ha-icon> Delete state
              </button>
            `}
      </div>
    `;
  }

  /** `shape` while `key` is flashing; a new token makes a new element, which restarts the animation. */
  private renderFlash(key: string, shape: unknown) {
    const token = this.flashes.get(key);
    return token === undefined ? nothing : keyed(token, shape);
  }

  /** The state a connection would go to if the pointer were released (or clicked) now. */
  private connectTarget(): StateDef | undefined {
    return this.connecting ? this.stateAt(this.connecting.to) : undefined;
  }

  private renderPendingEdge(byId: Map<string, StateDef>) {
    const c = this.connecting;
    if (!c) return nothing;
    const b = this.box(byId.get(c.from)!);
    const target = this.connectTarget();
    let to = c.to;
    if (target && target.id !== c.from) {
      // Snap to the edge of the state it would connect to.
      const t = this.box(target);
      to = exitPoint(t, b.x - t.x, b.y - t.y);
    }
    const start = exitPoint(b, to.x - b.x, to.y - b.y);
    return svg`<line class="pending" x1=${start.x} y1=${start.y} x2=${to.x} y2=${to.y}
      marker-end="url(#arrow-pending)" />`;
  }

  private renderNode(s: StateDef) {
    const b = this.box(s);
    const selected = this.selection?.kind === "state" && this.selection.id === s.id;
    const current = this.currentState === s.id;
    const hasActions = s.actions.length > 0;
    const any = s.id === ANY_STATE;
    const c = this.connecting;
    const connect = !c
      ? ""
      : [
          c.from === s.id ? "connect-source" : "",
          any ? "" : "drop-target",
          !any && this.connectTarget()?.id === s.id ? "drop-hover" : "",
        ].join(" ");
    return svg`
      <g class="node ${selected ? "selected" : ""} ${current ? "current" : ""} ${any ? "any" : ""} ${connect}"
        transform="translate(${b.x},${b.y})">
        <g @pointerdown=${(ev: PointerEvent) => this.onNodeDown(ev, s)}
          @contextmenu=${(ev: MouseEvent) => this.onContextMenu(ev, s)}>
          <rect x=${-b.w / 2} y=${-b.h / 2} width=${b.w} height=${b.h} rx=${any ? b.h / 2 : 12} />
          ${this.renderFlash(
            `state:${s.id}`,
            svg`<rect class="flash-outline" x=${-b.w / 2 - 5} y=${-b.h / 2 - 5} width=${b.w + 10}
              height=${b.h + 10} rx=${any ? b.h / 2 + 5 : 16} />`,
          )}
          <text text-anchor="middle" dy=${hasActions ? -2 : 5}>${truncate(s.name, MAX_NAME)}</text>
          ${hasActions
            ? svg`<text class="sub" text-anchor="middle" dy="14">${s.actions.length} action${s.actions.length === 1 ? "" : "s"}</text>`
            : nothing}
          <title>${any
            ? "Transitions from here are watched in every state (except the one they go to)"
            : `${s.name}${current ? " (current state)" : ""}`}</title>
        </g>
        <g class="handle" transform="translate(${b.w / 2},0)"
          @pointerdown=${(ev: PointerEvent) => this.onHandleDown(ev, s)}>
          <circle r="9" />
          <path d="M-4,0 H4 M0,-4 V4" />
          <title>Add a transition: click, then click the state it goes to (or drag onto it)</title>
        </g>
      </g>`;
  }

  static styles = [menuStyles, css`
    :host {
      display: block;
      position: relative;
      overflow: hidden;
      background-color: var(--primary-background-color);
      background-image: radial-gradient(var(--divider-color) 1px, transparent 1px);
      background-size: 20px 20px;
      touch-action: none;
      -webkit-user-select: none; /* Safari: a long press would select text */
      user-select: none;
      -webkit-touch-callout: none;
      /* Check-on-enter transitions: a muted purple, starting at a hollow circle. */
      --sm-on-enter-color: var(--purple-color, #926bc7);
      /* Transitions just taken (see flash()). */
      --sm-flash-color: var(--green-color, #4caf50);
    }
    svg {
      width: 100%;
      height: 100%;
      display: block;
      cursor: grab;
    }
    svg.panning {
      cursor: grabbing;
    }
    .hint {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      pointer-events: none;
      color: var(--secondary-text-color);
    }

    /* States are solid cards; transition labels are bare text, so the two don't look alike. */
    .node rect {
      fill: var(--card-background-color);
      stroke: var(--divider-color);
      stroke-width: 1;
      cursor: pointer;
      filter: url(#node-shadow);
    }
    .node text {
      fill: var(--primary-text-color);
      font-size: 14px;
      font-weight: 500;
      pointer-events: none;
    }
    .node text.sub {
      fill: var(--secondary-text-color);
      font-size: 11px;
      font-weight: 400;
    }
    .node.any rect {
      fill: var(--secondary-background-color);
      stroke-dasharray: 6 4;
      stroke-width: 1.5;
      filter: none;
    }
    .node.any text {
      fill: var(--secondary-text-color);
      font-style: italic;
    }
    .node.any.selected rect {
      stroke: var(--primary-color);
    }
    .node.current rect {
      fill: var(--state-active-color, var(--primary-color));
      fill-opacity: 0.18;
      stroke: var(--state-active-color, var(--primary-color));
      stroke-width: 2.5;
    }
    .node.selected rect {
      stroke: var(--primary-color);
      stroke-width: 3;
    }
    .handle {
      cursor: crosshair;
      opacity: 0;
      transition: opacity 0.15s;
    }
    .node:hover .handle,
    .node.selected .handle,
    .node.connect-source .handle {
      opacity: 1;
    }
    /* Fingers don't hover, which is what shows a handle, so a tap near a state's edge would start a
       transition by accident. There, the menu (long press) and the side panel add them. */
    @media (pointer: coarse) {
      .node:not(.selected, .connect-source) .handle {
        display: none;
      }
    }
    /* While connecting: every state it could go to is outlined; the one under the pointer, solidly. */
    svg.connecting {
      cursor: crosshair;
    }
    svg.connecting .node:not(.connect-source) .handle {
      display: none;
    }
    .node.drop-target rect {
      stroke: var(--primary-color);
      stroke-width: 1.5;
      stroke-dasharray: 5 4;
    }
    .node.drop-hover rect {
      stroke-width: 3;
      stroke-dasharray: none;
      fill: var(--primary-color);
      fill-opacity: 0.12;
    }
    .menu {
      position: absolute;
      z-index: 2;
      width: max-content;
      min-width: 200px;
      padding: 4px 0;
      border-radius: 8px;
      background: var(--card-background-color);
      color: var(--primary-text-color);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.2);
      border: 1px solid var(--divider-color);
      font-size: 14px;
    }
    /* A transition just taken: its arrow and the state it left light up, then fade. */
    .node rect.flash-outline,
    .flash-line {
      fill: none;
      stroke: var(--sm-flash-color);
      stroke-dasharray: none;
      filter: none;
      pointer-events: none;
      animation: sm-flash ${FLASH_MS}ms ease-out forwards;
    }
    .node rect.flash-outline {
      stroke-width: 4;
    }
    .flash-line {
      stroke-width: 7;
      stroke-linecap: round;
    }
    @keyframes sm-flash {
      0%,
      40% {
        opacity: 1;
      }
      100% {
        opacity: 0;
      }
    }
    .connect-hint {
      position: absolute;
      top: 12px;
      left: 50%;
      transform: translateX(-50%);
      padding: 6px 12px;
      border-radius: 16px;
      background: var(--primary-color);
      color: var(--text-primary-color, white);
      font-size: 13px;
      pointer-events: none;
      white-space: nowrap;
    }
    @media (max-width: 600px) {
      .connect-hint {
        top: 64px; /* below the editor's buttons */
        box-sizing: border-box;
        width: max-content;
        max-width: calc(100% - 24px);
        white-space: normal;
        text-align: center;
      }
    }
    .handle circle {
      fill: var(--primary-color);
    }
    .handle path {
      stroke: var(--text-primary-color, white);
      stroke-width: 2;
    }

    .initial circle {
      fill: var(--primary-text-color);
    }
    .initial line {
      stroke: var(--primary-text-color);
      stroke-width: 1.5;
    }

    .edge {
      cursor: pointer;
    }
    .edge .hit {
      fill: none;
      stroke: transparent;
      stroke-width: 14;
    }
    @media (pointer: coarse) {
      /* As wide on screen however far it's zoomed out. */
      .edge .hit {
        stroke-width: 28;
        vector-effect: non-scaling-stroke;
      }
    }
    .edge .line {
      fill: none;
      stroke: var(--secondary-text-color);
      stroke-width: 1.5;
    }
    .edge.untriggered .line {
      stroke-dasharray: 5 4;
    }
    .edge.on-enter .line {
      stroke: var(--sm-on-enter-color);
    }
    .edge.selected .line {
      stroke: var(--primary-color);
      stroke-width: 2.5;
    }
    .edge .label rect {
      fill: transparent;
    }
    .edge .label text {
      fill: var(--primary-text-color);
      font-size: 11px;
      /* A halo in the canvas color keeps the text readable over lines. */
      paint-order: stroke;
      stroke: var(--primary-background-color);
      stroke-width: 4px;
      stroke-linejoin: round;
    }
    .edge.untriggered .label text {
      fill: var(--warning-color, #ff9800);
    }
    .edge.selected .label text {
      fill: var(--primary-color);
      font-weight: 500;
    }
    .edge .label text.cond {
      fill: var(--secondary-text-color);
      font-style: italic;
    }
    .edge:hover:not(.selected) .line {
      stroke: var(--primary-text-color);
    }
    .edge:hover .label text:not(.cond) {
      text-decoration: underline;
    }

    marker path {
      fill: var(--secondary-text-color);
    }
    marker.selected path {
      fill: var(--primary-color);
    }
    marker.pending path {
      fill: var(--primary-color);
    }
    marker.on-enter path {
      fill: var(--sm-on-enter-color);
    }
    marker.enter circle {
      fill: var(--primary-background-color);
      stroke: var(--sm-on-enter-color);
      stroke-width: 1.5;
    }
    marker.enter.selected circle {
      stroke: var(--primary-color);
    }
    .pending {
      stroke: var(--primary-color);
      stroke-width: 2;
      stroke-dasharray: 6 4;
    }
  `];
}

declare global {
  interface HTMLElementTagNameMap {
    "sm-graph": SmGraph;
  }
}
