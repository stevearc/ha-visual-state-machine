// The slice of Home Assistant's frontend `hass` object that the panel uses.

export interface HassEntity {
  entity_id: string;
  state: string;
  attributes: Record<string, any>;
}

export interface HassArea {
  area_id: string;
  name: string;
  icon?: string | null;
}

/** An entity registry entry, as the frontend keeps them (only what the panel uses). */
export interface HassEntityRegistryEntry {
  entity_id: string;
  area_id?: string | null;
}

export interface HassConnection {
  connected: boolean;
  /** "ready": (re)connected. "reconnect-error": gave up reconnecting, as the login is no longer valid. */
  addEventListener(event: "ready" | "reconnect-error", callback: () => void): void;
  removeEventListener(event: "ready" | "reconnect-error", callback: () => void): void;
  subscribeMessage<T>(
    callback: (message: T) => void,
    msg: Record<string, unknown>,
  ): Promise<() => Promise<void>>;
}

export interface HomeAssistant {
  connection: HassConnection;
  callWS<T>(msg: Record<string, unknown>): Promise<T>;
  callService(domain: string, service: string, data?: Record<string, unknown>): Promise<unknown>;
  states: Record<string, HassEntity>;
  areas?: Record<string, HassArea>;
  entities?: Record<string, HassEntityRegistryEntry>;
  /** Actions by domain, then name: their descriptions (only the name is used). */
  services?: Record<string, Record<string, { name?: string }>>;
  language: string;
  loadFragmentTranslation?(fragment: string): Promise<unknown>;
}

export interface Route {
  prefix: string;
  path: string;
}

export function navigate(path: string, replace = false): void {
  if (replace) history.replaceState(null, "", path);
  else history.pushState(null, "", path);
  window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace } }));
}
