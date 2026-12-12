import type { HomeAssistant } from "./ha-types";

// HA's trigger/condition/action editors are lazy-loaded with its automation editor. Load that code by
// walking HA's own panel routes, the way a visit to Settings → Automations would. This relies on HA
// frontend internals, so it fails with a clear message rather than silently.

const EDITORS = ["ha-automation-trigger", "ha-automation-condition", "ha-automation-action"];

let loading: Promise<void> | undefined;

export function loadHaEditors(hass: HomeAssistant): Promise<void> {
  // The editors' labels are in the "config" translations, loaded when Settings is opened.
  const translations = hass.loadFragmentTranslation?.("config");
  if (EDITORS.every((n) => customElements.get(n))) return Promise.resolve(translations).then(() => {});
  loading ??= Promise.all([load(), translations]).then(() => {}).catch((err) => {
    loading = undefined;
    throw err;
  });
  return loading;
}

async function load(): Promise<void> {
  const main = document
    .querySelector("home-assistant")
    ?.shadowRoot?.querySelector("home-assistant-main");
  const resolver = main?.shadowRoot?.querySelector("partial-panel-resolver") as any;
  await resolver?.routerOptions?.routes?.config?.load?.();
  await withTimeout(customElements.whenDefined("ha-panel-config"));
  const config = document.createElement("ha-panel-config") as any;
  await config.routerOptions?.routes?.automation?.load?.();
  await withTimeout(customElements.whenDefined("ha-config-automation"));
  const automation = document.createElement("ha-config-automation") as any;
  const routes = Object.values(automation.routerOptions?.routes ?? {}) as { load?: () => unknown }[];
  await Promise.all(routes.map((r) => r.load?.()));
  await withTimeout(Promise.all(EDITORS.map((n) => customElements.whenDefined(n))));
}

function withTimeout<T>(p: Promise<T>, ms = 10000): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(
        () =>
          reject(
            new Error(
              "Couldn't load Home Assistant's automation editors. This HA version may have changed how they load.",
            ),
          ),
        ms,
      ),
    ),
  ]);
}
