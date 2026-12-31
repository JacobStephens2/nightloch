import { DeviceKind } from "./macs";
import { HEARTBEAT_GAP_THRESHOLD_SECONDS, PHONE_HEARTBEAT_GAP_THRESHOLD_SECONDS } from "./types";

export function heartbeatGapThreshold(kind: DeviceKind): number {
  return kind === "phone" ? PHONE_HEARTBEAT_GAP_THRESHOLD_SECONDS : HEARTBEAT_GAP_THRESHOLD_SECONDS;
}
