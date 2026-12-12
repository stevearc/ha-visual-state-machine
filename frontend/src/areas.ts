// A state machine's area is its entity's area in Home Assistant's entity registry: the same setting as in
// the entity's settings dialog, so area dashboards, area targets, etc. see it too.
import type { HassArea, HomeAssistant } from "./ha-types";

/** The area of a machine's entity (set on the entity itself; machine entities have no device). */
export function areaOf(hass: HomeAssistant, entityId: string | null | undefined): string | null {
  return (entityId && hass.entities?.[entityId]?.area_id) || null;
}

export function sortedAreas(hass: HomeAssistant): HassArea[] {
  return Object.values(hass.areas ?? {}).sort((a, b) => a.name.localeCompare(b.name));
}

export const setArea = (hass: HomeAssistant, entityId: string, areaId: string | null) =>
  hass.callWS({ type: "config/entity_registry/update", entity_id: entityId, area_id: areaId });
