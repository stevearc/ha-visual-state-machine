import { LitElement, css, html, nothing } from "lit";
import { property, state } from "lit/decorators.js";
import { customElement } from "./define";

/**
 * A button (slot "trigger") that opens a floating box (the default slot) below it. Closes on a click
 * outside, Esc, or a click on a menu item (`role="menuitem"`) or anything marked `data-close`. Fires
 * `opened` and `closed`, so the owner can render the content only while it shows.
 *
 * The box is position: fixed, so a list's overflow: hidden doesn't clip it.
 */
@customElement("sm-popup")
export class SmPopup extends LitElement {
  /** Which edge of the trigger the box lines up with. */
  @property() align: "start" | "end" = "end";
  @property({ type: Boolean, reflect: true }) open = false;

  @state() private pos = { top: 0, left: 0, right: 0 };

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.listen(false);
  }

  show(): void {
    const r = this.getBoundingClientRect();
    this.pos = { top: r.bottom + 4, left: r.left, right: window.innerWidth - r.right };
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
      window.addEventListener("resize", this.onResize);
    } else {
      window.removeEventListener("pointerdown", this.onOutside, true);
      window.removeEventListener("keydown", this.onKey);
      window.removeEventListener("resize", this.onResize);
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

  private onResize = () => this.close();

  private onBoxClick(ev: Event): void {
    const done = ev
      .composedPath()
      .some((n) => n instanceof HTMLElement && (n.getAttribute("role") === "menuitem" || n.hasAttribute("data-close")));
    if (done) this.close();
  }

  protected render() {
    const { top, left, right } = this.pos;
    const place = this.align === "end" ? `right:${right}px` : `left:${left}px`;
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
        ? html`<div class="box" role="menu" style="top:${top}px; ${place}" @click=${this.onBoxClick}>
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
      z-index: 10;
      min-width: 200px;
      max-width: min(360px, calc(100vw - 16px));
      max-height: calc(100vh - 80px);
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
    }
  `;
}
