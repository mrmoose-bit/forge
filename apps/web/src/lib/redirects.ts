/**
 * Only allow same-origin relative paths as post-login destinations to
 * prevent open redirects ("//evil.com", "https://evil.com", "/\\evil.com").
 */
export function safeNextPath(value: string | null | undefined, fallback = "/studio"): string {
  if (!value) return fallback;
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return fallback;
  for (let i = 0; i < value.length; i++) if (value.charCodeAt(i) < 0x20) return fallback;
  return value;
}
