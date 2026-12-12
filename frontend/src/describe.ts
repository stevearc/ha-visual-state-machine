import type { TransitionDef } from "./api";
import { formatDuration } from "./duration";
import type { HomeAssistant } from "./ha-types";

// Short, human labels for transitions on the graph. HA's own describers aren't exported, so this covers
// the common triggers and falls back to the trigger type.

function entityName(hass: HomeAssistant, id: unknown): string {
  const ids = Array.isArray(id) ? id : [id];
  return ids
    .map((e) => hass.states[String(e)]?.attributes.friendly_name ?? String(e))
    .join(", ");
}

function duration(d: unknown): string {
  if (d == null) return "";
  if (typeof d === "string" || typeof d === "number") return String(d);
  const o = d as Record<string, number>;
  const parts = [
    o.days && `${o.days}d`,
    o.hours && `${o.hours}h`,
    o.minutes && `${o.minutes}m`,
    o.seconds && `${o.seconds}s`,
    o.milliseconds && `${o.milliseconds}ms`,
  ].filter(Boolean);
  return parts.join(" ") || "0s";
}

/** "Temperature > 20 and < 25": a numeric_state trigger or condition. */
function numericState(hass: HomeAssistant, x: Record<string, any>): string {
  const range = [x.above != null && `> ${x.above}`, x.below != null && `< ${x.below}`].filter(Boolean);
  return `${entityName(hass, x.entity_id)} ${range.join(" and ")}`;
}

/** "after 08:00 and before 20:00": a time or sun condition. */
function afterBefore(c: Record<string, any>): string {
  return [c.after && `after ${c.after}`, c.before && `before ${c.before}`].filter(Boolean).join(" and ");
}

export function describeTrigger(hass: HomeAssistant, t: Record<string, any>): string {
  if (t.alias) return t.alias;
  const kind = t.trigger ?? t.platform;
  switch (kind) {
    case "state": {
      const name = entityName(hass, t.entity_id);
      const dur = t.for ? ` for ${duration(t.for)}` : "";
      if (t.to != null && t.to !== "") return `${name} → ${t.to}${dur}`;
      return `${name} changes${dur}`;
    }
    case "numeric_state":
      return numericState(hass, t);
    case "time":
      return `at ${Array.isArray(t.at) ? t.at.join(", ") : t.at}`;
    case "time_pattern":
      return describeTimePattern(t);
    case "sun":
      return `${t.event ?? "sun"}${t.offset ? ` ${t.offset}` : ""}`;
    case "event":
      return `event ${t.event_type}`;
    case "homeassistant":
      return `HA ${t.event}`;
    case "template":
      return "template";
    case "zone":
      return `${entityName(hass, t.entity_id)} ${t.event ?? ""} zone`;
    case "device":
      return t.type ? String(t.type).replace(/_/g, " ") : "device";
    default:
      return String(kind ?? "trigger").replace(/_/g, " ");
  }
}

export function describeCondition(hass: HomeAssistant, c: Record<string, any>): string {
  if (c.alias) return c.alias;
  switch (c.condition) {
    case "state": {
      const states = Array.isArray(c.state) ? c.state.join(" or ") : c.state;
      return `${entityName(hass, c.entity_id)} is ${states}${c.for ? ` for ${duration(c.for)}` : ""}`;
    }
    case "numeric_state":
      return numericState(hass, c);
    case "time":
    case "sun":
      return afterBefore(c) || c.condition;
    case "and":
    case "or":
      return (c.conditions ?? []).map((x: any) => describeCondition(hass, x)).join(` ${c.condition} `);
    case "not":
      return `not (${(c.conditions ?? []).map((x: any) => describeCondition(hass, x)).join(", ")})`;
    case "zone":
      return `${entityName(hass, c.entity_id)} in ${entityName(hass, c.zone)}`;
    default:
      return String(c.condition ?? "condition").replace(/_/g, " ");
  }
}

/** The label's lines: the alias, or the triggers and then the conditions. */
export function describeTransitionLines(hass: HomeAssistant, t: TransitionDef): string[] {
  if (t.alias) return [t.alias];
  const conditions = t.conditions.length
    ? [`if ${t.conditions.map((c) => describeCondition(hass, c)).join(" and ")}`]
    : [];
  const when = t.triggers.map((tr) => describeTrigger(hass, tr));
  if (t.after != null) when.push(`after ${formatDuration(t.after)}`);
  if (!when.length) {
    // Only checked on entering (the arrow's style shows that): the conditions say when.
    if (t.check_on_enter) return conditions.length ? conditions : ["always"];
    return ["no trigger", ...conditions];
  }
  return [when.join(" or "), ...conditions];
}

export function describeTransition(hass: HomeAssistant, t: TransitionDef): string {
  return describeTransitionLines(hass, t).join(", ");
}

export function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

/** "every minute at 30 s", "every 5 min", "every hour at :15", "every 2 h at :00"... */
function describeTimePattern(t: Record<string, any>): string {
  // As HA reads it: units larger than the first one given are "*", smaller ones not given are 0.
  const keys = ["hours", "minutes", "seconds"];
  const first = keys.findIndex((k) => t[k] != null);
  const v = keys.map((k, i) => (t[k] != null ? String(t[k]) : i < first || first < 0 ? "*" : "0"));
  const repeats = (x: string) => x === "*" || x.startsWith("/");
  // It repeats at the finest wildcard unit; the fixed values below that say when in each repeat.
  const i = v.map(repeats).lastIndexOf(true);
  const n = v[i] === "*" ? 1 : Number(v[i].slice(1));
  const every = n === 1 ? `every ${["hour", "minute", "second"][i]}` : `every ${n} ${["h", "min", "s"][i]}`;
  if (i === 0 && v[1] === "0" && v[2] === "0") return every;
  if (i === 0) return `${every} at :${v[1].padStart(2, "0")}${v[2] === "0" ? "" : `:${v[2].padStart(2, "0")}`}`;
  if (i === 1 && v[2] !== "0") return `${every} at ${v[2]} s`;
  return every;
}

/** A short label for a step of a state's actions (HA's own describer isn't exported). */
export function describeAction(hass: HomeAssistant, a: Record<string, any>): string {
  if (a.alias) return a.alias;
  const service = a.action ?? a.service;
  if (service) {
    const target = a.target?.entity_id ?? a.entity_id ?? a.data?.entity_id;
    const [domain, name] = String(service).split(".");
    const words = (s: string) => s.replace(/_/g, " ");
    const label =
      hass.services?.[domain]?.[name]?.name ??
      (name ? `${words(domain).replace(/^./, (c) => c.toUpperCase())}: ${words(name)}` : String(service));
    return `${label}${target ? ` — ${entityName(hass, target)}` : ""}`;
  }
  if (a.delay != null) return `Wait ${duration(a.delay)}`;
  if (a.wait_template != null) return "Wait for a template";
  if (a.wait_for_trigger != null) return "Wait for a trigger";
  if (a.condition != null) return `Only continue if ${describeCondition(hass, a)}`;
  if (a.choose != null) return "Choose";
  if (a.if != null) return "If–then";
  if (a.repeat != null) return "Repeat";
  if (a.parallel != null) return "Run in parallel";
  if (a.sequence != null) return "Run in sequence";
  if (a.variables != null) return "Set variables";
  if (a.stop != null) return `Stop${a.stop ? `: ${a.stop}` : ""}`;
  if (a.event != null) return `Fire event ${a.event}`;
  if (a.scene != null) return `Activate ${entityName(hass, a.scene)}`;
  if (a.device_id != null) return "Device action";
  return "Action";
}
