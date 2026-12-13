import { LitElement, css, html, nothing } from "lit";
import { property, query } from "lit/decorators.js";
import { customElement } from "./define";

/** Space (px) kept to the window's edges, and between the trigger and the box. */
const MARGIN = 8;
const GAP = 4;

/**
 * A button (slot "trigger") that opens a floating box (the default slot) below it. Closes on a click
 * outside, Esc, or a click on a menu item (`role="menuitem"`) or anything marked `data-close`. Fires
 * `opened` and `closed`, so the owner can render the content only while it shows.
 *
 * The box is position: fixed, so a list's overflow: hidden doesn't clip it. It's kept within the window,
 * also as that changes: a phone's keyboard opening for an input in the box makes the window shorter.
 */
@customElement("sm-popup")
export class SmPopup extends LitElement {
  /** Which edge of the trigger the box lines up with. */
  @property() align: "start" | "end" = "end";
  @property({ type: Boolean, reflect: true }) open = false;

  @query(".box") private box?: HTMLElement;

  /** The owner may render the content only once it's open, and parts of it may load later. */
  private boxSize = new ResizeObserver(() => this.place());

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.listen(false);
    this.boxSize.disconnect();
  }

  /** Below the trigger (above it if there's more room there and it's needed), within the window. */
  private place = () => {
    const box = this.box;
    if (!box) return;
    const r = this.getBoundingClientRect();
    const below = window.innerHeight - r.bottom - GAP - MARGIN;
    const above = r.top - GAP - MARGIN;
    const wanted = box.scrollHeight + box.offsetHeight - box.clientHeight; // with its borders
    const up = wanted > below && above > below;
    const height = Math.min(wanted, up ? above : below);
    box.style.maxHeight = `${up ? above : below}px`;
    box.style.top = `${up ? r.top - GAP - height : r.bottom + GAP}px`;
    const left = this.align === "end" ? r.right - box.offsetWidth : r.left;
    box.style.left = `${Math.max(MARGIN, Math.min(left, window.innerWidth - box.offsetWidth - MARGIN))}px`;
  };

  protected updated(changed: Map<string, unknown>): void {
    if (!changed.has("open")) return;
    this.boxSize.disconnect();
    if (!this.box) return;
    this.boxSize.observe(this.box);
    this.place();
  }

  show(): void {
    this.open = true;
    this.listen(true);
    this.dispatchEvent(new CustomEvent("opened"));
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.listen(false);
    this.dispatchEvent(new CustomEvent("closed"));
  }

  private listen(on: boolean): void {
    if (on) {
      window.addEventListener("pointerdown", this.onOutside, true);
      window.addEventListener("keydown", this.onKey);
      window.addEventListener("resize", this.place);
      window.addEventListener("scroll", this.place, true);
    } else {
      window.removeEventListener("pointerdown", this.onOutside, true);
      window.removeEventListener("keydown", this.onKey);
      window.removeEventListener("resize", this.place);
      window.removeEventListener("scroll", this.place, true);
    }
  }

  private onOutside = (ev: Event) => {
    if (!ev.composedPath().includes(this)) this.close();
  };

  private onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.stopPropagation();
      this.close();
    }
  };

  private onBoxClick(ev: Event): void {
    const done = ev
      .composedPath()
      .some((n) => n instanceof HTMLElement && (n.getAttribute("role") === "menuitem" || n.hasAttribute("data-close")));
    if (done) this.close();
  }

  protected render() {
    return html`
      <div
        class="trigger"
        @click=${(ev: Event) => {
          ev.preventDefault();
          ev.stopPropagation();
          this.open ? this.close() : this.show();
        }}
      >
        <slot name="trigger"></slot>
      </div>
      ${this.open
        ? html`<div class="box" role="menu" @click=${this.onBoxClick}>
            <slot></slot>
          </div>`
        : nothing}
    `;
  }

  static styles = css`
    :host {
      display: inline-block;
      position: relative;
    }
    .box {
      position: fixed;
      width: max-content;
      z-index: 10;
      min-width: 200px;
      max-width: min(360px, calc(100vw - 16px));
      box-sizing: border-box;
      overflow: auto;
      padding: 4px 0;
      border-radius: 8px;
      background: var(--card-background-color);
      color: var(--primary-text-color);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.2);
      border: 1px solid var(--divider-color);
      font-size: 14px;
      font-family: var(--ha-font-family-body, Roboto, sans-serif);
      cursor: default;
      text-align: start; /* not our own align attribute's */
    }
  `;
}
