import { css } from "lit";

// Plain HTML controls styled with HA's theme variables. HA's own input components get renamed between
// releases, so the panel only relies on a few stable ones (ha-icon, ha-alert, ha-menu-button, and
// ha-selector for durations) plus the automation editors.
export const sharedStyles = css`
  :host {
    background: var(--primary-background-color);
    color: var(--primary-text-color);
    font-family: var(--ha-font-family-body, Roboto, sans-serif);
    --sm-radius: 8px;
  }
  .toolbar {
    height: var(--header-height, 56px);
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 0 8px;
    font-size: 20px;
    background: var(--app-header-background-color);
    color: var(--app-header-text-color, white);
    border-bottom: var(--app-header-border-bottom, none);
    box-sizing: border-box;
  }
  .toolbar .title {
    margin-left: 8px;
  }
  .spacer {
    flex: 1;
  }
  .muted {
    color: var(--secondary-text-color);
    font-size: 13px;
  }
  /* The small heading of a side panel: "State", "Transition", "Activity", "Trace". */
  .kind {
    text-transform: uppercase;
    font-size: 12px;
    letter-spacing: 0.08em;
    color: var(--secondary-text-color);
  }
  .icon-btn {
    background: none;
    border: none;
    color: inherit;
    cursor: pointer;
    width: 40px;
    height: 40px;
    border-radius: 50%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .icon-btn:hover {
    background: rgba(127, 127, 127, 0.15);
  }
  .btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font: inherit;
    font-size: 14px;
    font-weight: 500;
    padding: 0 14px;
    height: 36px;
    border-radius: 18px;
    border: 1px solid var(--divider-color);
    background: var(--card-background-color);
    color: var(--primary-color);
    cursor: pointer;
    --mdc-icon-size: 18px;
  }
  .btn.icon {
    padding: 0 8px;
  }
  .btn:hover:not([disabled]) {
    background: var(--secondary-background-color);
  }
  .btn.primary {
    background: var(--primary-color);
    border-color: var(--primary-color);
    color: var(--text-primary-color, white);
  }
  .btn.primary:hover:not([disabled]) {
    filter: brightness(1.1);
    background: var(--primary-color);
  }
  .btn[disabled] {
    opacity: 0.55;
    cursor: default;
  }
  .btn.danger {
    color: var(--error-color);
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-bottom: 12px;
    font-size: 13px;
    color: var(--secondary-text-color);
  }
  .field input,
  .field select,
  input.text {
    font: inherit;
    font-size: 15px;
    color: var(--primary-text-color);
    background: var(--input-fill-color, var(--secondary-background-color));
    border: 1px solid var(--divider-color);
    border-radius: var(--sm-radius);
    padding: 8px 10px;
  }
  .field input:focus,
  .field select:focus,
  input.text:focus {
    outline: 2px solid var(--primary-color);
    outline-offset: -1px;
  }
  .field-error {
    color: var(--error-color);
  }
  .check {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    font-size: 14px;
  }
  .check input {
    flex: none;
    margin: 2px 0 0;
  }
  /* Fingers need bigger targets than a mouse does. */
  @media (pointer: coarse) {
    .btn {
      height: 40px;
      border-radius: 20px;
    }
    /* iOS zooms in on focusing anything smaller. */
    .field input,
    .field select,
    input.text,
    textarea.text {
      font-size: 16px;
    }
    .check {
      padding: 8px 0;
    }
    .check input {
      width: 18px;
      height: 18px;
      margin-top: 0;
    }
  }
`;

/** Items in a menu: a popup's, or the graph's context menu (a `.menu` box). */
export const menuStyles = css`
  .menu-title {
    padding: 6px 14px 4px;
    font-size: 12px;
    color: var(--secondary-text-color);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 240px;
  }
  .menu-item {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 8px 14px;
    border: none;
    background: none;
    color: var(--primary-text-color);
    font: inherit;
    font-size: 14px;
    text-align: left;
    cursor: pointer;
    white-space: nowrap;
    --mdc-icon-size: 18px;
  }
  .menu-item:hover:not([disabled]) {
    background: var(--secondary-background-color);
  }
  .menu-item[disabled] {
    color: var(--disabled-text-color, #999);
    cursor: default;
  }
  .menu-item.danger {
    color: var(--error-color);
  }
  .menu-sep {
    height: 1px;
    margin: 4px 0;
    background: var(--divider-color);
  }
  @media (pointer: coarse) {
    .menu-item {
      min-height: 44px;
      font-size: 15px;
    }
  }
`;
