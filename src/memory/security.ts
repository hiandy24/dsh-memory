export function redactSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED:private-key]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, 'Bearer [REDACTED:bearer-token]')
    .replace(/\bsk-(?:proj-|cp-|ant-|svcacct-)?[A-Za-z0-9_-]{16,}/g, '[REDACTED:api-key]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED:github-token]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED:aws-access-key]')
}

export function sanitizeProtocolText(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/<\/?[｜|][^>]*[｜|][^>]*>/g, '')
    .split('\n')
    .filter((line) => line.trim() !== '' || line === '')
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Sanitize invisible/protocol text before redaction so split tokens still match secret patterns. */
export function sanitizeAndRedact(text: string): string {
  return redactSecrets(sanitizeProtocolText(text))
}
