import { LitElement, css, html, nothing } from "lit";
import { property, query } from "lit/decorators.js";
import { customElement } from "./define";

const WIDTH = 300;
const MARGIN = 8;

/**
 * An info icon whose tooltip (the slotted text) shows on hover, on keyboard focus, and on a tap. Put it
 * beside a checkbox's label rather than in it, so tapping it doesn't toggle the checkbox.
 *
 * With `wrap`, it's the content of the "anchor" slot that has the tooltip, in place of the icon: for
 * saying why a control is disabled. Give that control `pointer-events: none`, as browsers don't send
 * events from disabled ones.
 */
@customElement("sm-info")
export class SmInfo extends LitElement {
  /** What it's about, for screen readers. */
  @property() label = "";

  @property({ type: Boolean }) wrap = false;

  @query(".anchor") private anchor!: HTMLElement;
  @query(".tip") private tip!: HTMLElement;

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.hide();
  }

  // The tip is a popover, so it's drawn above everything and the side panel's scrolling doesn't clip it.
  private show = () => {
    if (this.tip.matches(":popover-open")) return;
    this.tip.showPopover();
    const at = this.anchor.getBoundingClientRect();
    const { width, height } = this.tip.getBoundingClientRect();
    const left = Math.min(at.left + at.width / 2 - width / 2, window.innerWidth - width - MARGIN);
    const below = at.bottom + 4;
    const top = below + height + MARGIN > window.innerHeight ? at.top - height - 4 : below;
    this.tip.style.left = `${Math.max(MARGIN, left)}px`;
    this.tip.style.top = `${Math.max(MARGIN, top)}px`;
    window.addEventListener("pointerdown", this.onOutside, true);
    window.addEventListener("scroll", this.hide, true);
    window.addEventListener("keydown", this.onKey, true);
  };

  private hide = () => {
    if (this.tip?.matches(":popover-open")) this.tip.hidePopover();
    window.removeEventListener("pointerdown", this.onOutside, true);
    window.removeEventListener("scroll", this.hide, true);
    window.removeEventListener("keydown", this.onKey, true);
  };

  private onOutside = (ev: Event) => {
    if (!ev.composedPath().includes(this)) this.hide();
  };

  private onKey = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape") return;
    ev.stopPropagation(); // only closes the tip
    this.hide();
  };

  /** A finger "hovers" only while it's down: touch opens it with the click instead. */
  private onHover(ev: PointerEvent): void {
    if (ev.pointerType === "touch") return;
    if (ev.type === "pointerenter") this.show();
    else this.hide();
  }

  protected render() {
    return html`
      <span
        class="anchor"
        tabindex=${this.wrap ? 0 : nothing}
        role=${this.wrap ? "group" : nothing}
        aria-describedby=${this.wrap ? "tip" : nothing}
        @pointerenter=${this.onHover}
        @pointerleave=${this.onHover}
        @focusin=${(ev: Event) => (ev.target as HTMLElement).matches(":focus-visible") && this.show()}
        @focusout=${this.hide}
        @click=${this.show}
      >
        ${this.wrap
          ? html`<slot name="anchor"></slot>`
          : html`<button
              type="button"
              aria-label=${this.label ? `About: ${this.label}` : "More information"}
              aria-describedby="tip"
            >
              <ha-icon icon="mdi:information-outline"></ha-icon>
            </button>`}
      </span>
      <div id="tip" class="tip" role="tooltip" popover="manual"><slot></slot></div>
    `;
  }

  static styles = css`
    /* As tall as a line of the text beside it, with the icon in the middle. */
    :host {
      display: inline-flex;
      flex: none;
      align-items: center;
      height: 1lh;
    }
    :host([wrap]) {
      flex: 0 1 auto;
      height: auto;
    }
    .anchor {
      display: inline-flex;
      border-radius: 4px;
    }
    button {
      display: inline-flex;
      padding: 3px;
      margin: -3px 0;
      border: none;
      border-radius: 50%;
      background: none;
      color: var(--secondary-text-color);
      cursor: help;
      --mdc-icon-size: 18px;
    }
    @media (pointer: coarse) {
      button {
        padding: 11px;
        margin: -11px -8px;
      }
    }
    button:hover,
    button:focus-visible {
      color: var(--primary-color);
    }
    .tip {
      position: fixed;
      inset: auto;
      margin: 0;
      box-sizing: border-box;
      width: max-content;
      max-width: min(${WIDTH}px, calc(100vw - ${2 * MARGIN}px));
      padding: 8px 12px;
      border: none;
      border-radius: 8px;
      background: var(--primary-text-color);
      color: var(--card-background-color);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.2);
      font-size: 13px;
      line-height: 1.4;
      pointer-events: none;
    }
  `;
}
