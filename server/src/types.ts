import type { ClockReading } from "./clocks";

export interface Env {
  DB: D1Database;
  /** Signing key for Account #1's existing Mac. */
  HMAC_SECRET?: string;
  RESEND_API_KEY: string;
  /** Only seeds Account #1's Monitored User address; the Account is the source after that. */
  MONITORED_USER_EMAIL?: string;
  /** The Operator, who receives Access Requests (ADR 0012). Falls back to Account #1's Monitored User. */
  OPERATOR_EMAIL?: string;
  FROM_EMAIL?: string;
  /** Comma-separated signals recorded for the dashboard but not emailed. */
  DASHBOARD_ONLY_SIGNALS?: string;
  /** Comma-separated packages whose installs always send a Watched App Alert. */
  WATCHED_APP_PACKAGES?: string;
  /** "true" lists silences when a Device was online but couldn't reach this server with Offline Gaps. */
  EXPLAIN_SERVER_UNREACHABLE?: string;
}

/** An extra condition for a write: SQL starting with AND, using plain `?` for its values. */
export interface WriteGuard {
  sql: string;
  values: unknown[];
}

export type SignalType =
  | "capture_hidden_window"
  | "protected_video"
  | "tor_relay_connection"
  | "tor_process"
  | "relay_list_stale";

/** What an Episode can record: agent detections, plus gaps and failed checks the server notices. */
export const DEVICE_ADMIN_DISABLED = "device_admin_disabled";
export const WATCHED_APP_INSTALL = "watched_app_install";
export type EpisodeSignal = SignalType | "heartbeat_gap" | "nightloch_health" | "monitor_down"
  | "phone_monitor_down" | "separate_space" | typeof DEVICE_ADMIN_DISABLED | typeof WATCHED_APP_INSTALL;

export interface MonitorSnapshot {
  everAccountableRunning: boolean;
  everAccountableScreenRecordingGranted?: boolean | null;
  sipEnabled: boolean;
  userAgentReachable: boolean;
  nightlochScreenRecordingGranted: boolean;
}

export interface PhoneMonitorReading {
  healthy: boolean;
  /** ISO 8601 time from the Phone when this check last changed. */
  changedAt: string;
}

export interface PhoneMonitorSnapshot {
  everAccountableInstalled: PhoneMonitorReading;
  everAccountableAccessibilityEnabled: PhoneMonitorReading;
  nightlochBatteryExempt: boolean;
  separateSpacePresent: boolean;
}

export type HeartbeatMonitors = Partial<MonitorSnapshot & PhoneMonitorSnapshot>;

export interface ActiveDetectionSummary {
  signal: SignalType;
  subject: string;
}

export interface HeartbeatPayload {
  kind: "heartbeat";
  /** Older agents send Heartbeats without a version. */
  agentVersion?: string;
  macName: string;
  /** Required from Macs. Phones use their enrollment ID in storage instead. */
  serial?: string;
  /** Sent by Phones. Omission gives no new information about device admin. */
  deviceAdminEnabled?: boolean;
  /** A queued device-admin activation, independent of live Heartbeats. */
  deviceAdminObservationOnly?: boolean;
  /** Sent by a Phone on its first Heartbeat after silence, using the request timestamp's clock. */
  gapHistory?: PhoneGapHistory;
  /** The Device's Clock Ledger. Older agents don't send it. */
  clocks?: ClockReading;
  uptimeSeconds: number;
  timestamp: string;
  monitors: HeartbeatMonitors;
  relayListVersion: string | null;
  activeDetections: ActiveDetectionSummary[];
}

interface PhonePeriod {
  /** ISO instants. The period includes its start and excludes its end. */
  startedAt: string;
  endedAt: string;
}

export interface PhoneGapHistory {
  poweredOff: PhonePeriod[];
  offline: PhonePeriod[];
  /** Continuous stretches when Nightloch ran. A restart begins a new stretch. */
  running: PhonePeriod[];
  stops: { timestamp: string; reason: "user" | "android" }[];
}

export interface DetectionPayload {
  kind: "detection";
  macName: string;
  signal: SignalType;
  subject: string;
  detail: string;
  timestamp: string;
}

export interface NoticePayload {
  kind: "notice";
  macName: string;
  noticeType: "sleep" | "shutdown";
  serial: string;
  timestamp: string;
}

export interface PowerEvent {
  kind: "sleep" | "wake" | "shutdown" | "boot";
  timestamp: string;
}

export interface WakePayload {
  kind: "wake";
  macName: string;
  powerEvents: PowerEvent[];
  /** The Device's Clock Ledger. Older agents don't send it. */
  clocks?: ClockReading;
  serial: string;
  timestamp: string;
}

export interface OfflinePayload {
  kind: "offline";
  macName: string;
  /** When the daemon that saw these periods started. */
  agentStartedAt: string;
  periods: { startedAt: string; endedAt: string }[];
  serial: string;
  timestamp: string;
}

export interface UninstallingPayload {
  kind: "uninstalling";
  macName: string;
  serial: string;
  timestamp: string;
}

export interface DeviceAdminDisabledPayload {
  kind: "device-admin-disabled";
  macName: string;
  timestamp: string;
}

export interface EmailMessage {
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  /** Where replies go, in Resend's field name. */
  reply_to?: string[];
  /**
   * What the Email History stores instead of the subject and text, for mail that carries
   * a stranger's details and isn't about the Monitored User. It's never sent to Resend.
   */
  history?: { subject: string; text: string };
}

export interface MailSender {
  send(message: EmailMessage, idempotencyKey?: string): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export type OnionooFetcher = () => Promise<string>;

export const HEARTBEAT_GAP_THRESHOLD_SECONDS = 600;
export const PHONE_HEARTBEAT_GAP_THRESHOLD_SECONDS = 1800;
export const EPISODE_CLOSE_THRESHOLD_SECONDS = 1800;
/** Macs check in about once a minute. A held Alert goes out if no check-in settles it by then. */
export const BRIEF_STOP_HOLD_SECONDS = 120;
/** Another stop this soon after the last one emails at once. */
export const BRIEF_STOP_REPEAT_SECONDS = 86_400;
export const ONIONOO_REFRESH_INTERVAL_SECONDS = 3600;
export const HMAC_MAX_SKEW_SECONDS = 300;
/** A detection older than this on arrival was held back because the Mac couldn't reach the server. */
export const LATE_DETECTION_SECONDS = 60;
export const LATE_DETECTION_MAX_AGE_SECONDS = 14 * 86_400;
