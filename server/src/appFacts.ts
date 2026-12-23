export const APP_DISPLAY_NAME_LIMIT = 128;

const PACKAGE_NAME = /^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*$/;
const UNSAFE_TEXT = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu;

export function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function readAppFacts(value: unknown) {
  const app = asObject(value);
  if (!app) return null;
  const { packageName, displayName, opensWebLinks, installSource, signingCertificateFingerprint } = app;
  if (typeof packageName !== "string" || packageName.length > 255 || !PACKAGE_NAME.test(packageName)
    || (displayName != null && typeof displayName !== "string")
    || (opensWebLinks != null && typeof opensWebLinks !== "boolean")
    || (installSource != null && typeof installSource !== "string")
    || (signingCertificateFingerprint != null && typeof signingCertificateFingerprint !== "string")) return null;
  return { packageName, displayName, opensWebLinks, installSource, signingCertificateFingerprint };
}

export function appText(value: string | null | undefined, limit: number): string | null {
  const text = value?.replace(UNSAFE_TEXT, "").trim();
  if (!text) return null;
  const characters = Array.from(text);
  return characters.length <= limit ? text : characters.slice(0, limit - 1).join("") + "…";
}
