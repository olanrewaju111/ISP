const SAFE_ERROR_CLASSES = new Set([
  "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError",
  "URIError", "EvalError", "AbortError", "TimeoutError",
]);

/** Convert untrusted NAS/transport exceptions into a safe diagnostic class. */
export function safeEnforcementErrorClass(error: unknown): string {
  if (!(error instanceof Error)) return "UnknownError";
  return SAFE_ERROR_CLASSES.has(error.name) ? error.name : "UnknownError";
}
