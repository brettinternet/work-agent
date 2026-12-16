const STRUCTURED_SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED PRIVATE KEY]",
  ],
  [/\bxox[a-z]+-[A-Za-z0-9._-]{8,}\b/g, "[REDACTED]"],
  [/\bxapp-[A-Za-z0-9-]{8,}\b/g, "[REDACTED]"],
  [/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]"],
  [/\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]"],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED]"],
  [/\blin_api_[A-Za-z0-9]{16,}\b/g, "[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]"],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]"],
  [/(https?:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi, "$1[REDACTED]$3"],
];

const GENERIC_SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|bearer[_-]?token|client[_-]?secret|password|passwd|secret[_-]?key|token)\s*[:=]\s*["']?)([^\s"',;}{]{8,})/gi,
    "$1[REDACTED]",
  ],
];

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  ...STRUCTURED_SECRET_PATTERNS,
  ...GENERIC_SECRET_PATTERNS,
];

function applyRedactionPatterns(
  text: string,
  patterns: ReadonlyArray<readonly [RegExp, string]>,
): string {
  let result = text;
  for (const [pattern, replacement] of patterns) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

/**
 * Redacts high-confidence structured secret patterns (PEM private keys,
 * provider-prefixed tokens, HTTP(S) userinfo credentials, and Bearer tokens)
 * without altering generic key/value assignments in ordinary source code.
 */
export function redactStructuredSecrets(text: string): string {
  return applyRedactionPatterns(text, STRUCTURED_SECRET_PATTERNS);
}

/**
 * Redacts common credential/token patterns and any explicitly provided secrets
 * before returning log slices or dispatching outbound operator escalations.
 */
export function redactSecrets(text: string, extraSecrets: readonly string[] = []): string {
  let result = text;
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 8) {
      result = result.replaceAll(secret, "[REDACTED]");
    }
  }
  return applyRedactionPatterns(result, SECRET_PATTERNS);
}
