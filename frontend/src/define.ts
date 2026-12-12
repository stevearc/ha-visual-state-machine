/**
 * A @customElement that skips names already defined. After panel.js is rebuilt, HA can load the new
 * bundle into a page still running the old one; redefining an element would throw. The page keeps the
 * elements it has until it's reloaded.
 */
export const customElement =
  (name: string) =>
  (cls: CustomElementConstructor): void => {
    if (!customElements.get(name)) customElements.define(name, cls);
  };
