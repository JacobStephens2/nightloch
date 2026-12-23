import { DEVICE_ADMIN_DISABLED, Env, EpisodeSignal } from "./types";

export type Delivery = "email" | "dashboard";

export const DASHBOARD_URL = "https://app.nightloch.com/dashboard";
const FIXED_DELIVERY = new Map<string, Delivery>([
  [DEVICE_ADMIN_DISABLED, "email"],
  ["phone_monitor_down", "email"],
  ["separate_space", "dashboard"],
]);

/** Every signal, with how the dashboard names it. */
export const SIGNAL_LABELS: Record<EpisodeSignal, string> = {
  capture_hidden_window: "Window hidden from screen capture",
  protected_video: "Protected video screen capture couldn't see",
  tor_relay_connection: "Connection to a Tor relay",
  tor_process: "Tor process running",
  relay_list_stale: "Tor relay list stale",
  heartbeat_gap: "Heartbeat Gap",
  nightloch_health: "Nightloch's own checks failing",
  monitor_down: "EverAccountable or SIP stopped",
  phone_monitor_down: "EverAccountable stopped",
  separate_space: "Separate space",
  [DEVICE_ADMIN_DISABLED]: "Device admin turned off",
};

/**
 * Signals listed in DASHBOARD_ONLY_SIGNALS are recorded and shown on the Partner
 * dashboard but not emailed. The list is part of the config snapshot, so changing
 * it sends the Partners a config-change Alert (ADR 0004). Unknown names are kept,
 * so a typo shows up in that Alert instead of vanishing.
 */
export function dashboardOnlySignals(env: Env): string[] {
  return (env.DASHBOARD_ONLY_SIGNALS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !FIXED_DELIVERY.has(s))
    .sort();
}

export function deliveryFor(env: Env, signal: EpisodeSignal): Delivery {
  return FIXED_DELIVERY.get(signal) ?? (dashboardOnlySignals(env).includes(signal) ? "dashboard" : "email");
}
