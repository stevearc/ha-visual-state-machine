import { html } from "lit";
import type { Duration } from "./api";
import type { HomeAssistant } from "./ha-types";

/** The duration input's fields, and what each is worth in seconds. */
const UNITS = { days: 86400, hours: 3600, minutes: 60, seconds: 1 } as const;
type Unit = keyof typeof UNITS;
const SHORT: Record<Unit, string> = { days: "d", hours: "h", minutes: "min", seconds: "s" };

/** A duration in any of the forms HA takes (an import may have any), in seconds. */
export function durationSeconds(d: Duration): number {
  if (typeof d === "number") return d;
  if (typeof d === "string") {
    if (!d.includes(":")) return Number(d) || 0;
    const [h, m, s = 0] = d.split(":").map(Number);
    return h * 3600 + m * 60 + s;
  }
  const worth: Record<string, number> = { ...UNITS, weeks: 604800, milliseconds: 0.001 };
  return Object.entries(d).reduce((sum, [unit, n]) => sum + (Number(n) || 0) * (worth[unit] ?? 0), 0);
}

/** An amount of each unit, without the zeros: {minutes: 1, seconds: 30}. */
function parts(d: Duration): Partial<Record<Unit, number>> {
  // Already in the input's units: as written, so 90 minutes stays that.
  if (typeof d === "object" && Object.keys(d).every((u) => u in UNITS)) {
    return Object.fromEntries(Object.entries(d).filter(([, n]) => Number(n)));
  }
  let left = durationSeconds(d);
  const result: Partial<Record<Unit, number>> = {};
  for (const [unit, worth] of Object.entries(UNITS) as [Unit, number][]) {
    const n = unit === "seconds" ? Math.round(left * 1000) / 1000 : Math.floor(left / worth);
    if (n) result[unit] = n;
    left -= n * worth;
  }
  return result;
}

/** "1 min 30 s" */
export function formatDuration(d: Duration): string {
  const p = parts(d);
  const text = (Object.keys(UNITS) as Unit[]).filter((u) => p[u]).map((u) => `${p[u]} ${SHORT[u]}`);
  return text.join(" ") || "0 s";
}

/**
 * HA's own duration input (dd:hh:mm:ss), through ha-selector, which loads it when it's first used.
 * `onChange` gets {minutes: 1, seconds: 30}, or {seconds: 0} if it's all cleared.
 */
export function renderDurationInput(
  hass: HomeAssistant,
  value: Duration,
  onChange: (d: Record<string, number>) => void,
) {
  return html`<ha-selector
    .hass=${hass}
    .selector=${{ duration: { enable_day: true } }}
    .value=${parts(value)}
    @value-changed=${(ev: CustomEvent) => {
      ev.stopPropagation();
      const p = parts(ev.detail.value ?? 0) as Record<string, number>;
      onChange(Object.keys(p).length ? p : { seconds: 0 });
    }}
  ></ha-selector>`;
}
