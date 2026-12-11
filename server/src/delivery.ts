import { Env } from "./types";

export type Delivery = "email" | "dashboard";

/**
 * Signals listed in DASHBOARD_ONLY_SIGNALS are recorded and shown on the Partner
 * dashboard but not emailed. The list is part of the config snapshot, so changing
 * it sends the Partners a config-change Alert (silence is a report, ADR 0001).
 */
export function dashboardOnlySignals(env: Env): string[] {
  return (env.DASHBOARD_ONLY_SIGNALS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .sort();
}

export function deliveryFor(env: Env, signal: string): Delivery {
  return dashboardOnlySignals(env).includes(signal) ? "dashboard" : "email";
}
