// Three fake secrets for the session-log secret tests (#222): one in a reasoning block, one in a
// shell command a rule reads, one in tool output. Each is plainly fake and fits no provider's live
// token format: a hyphen breaks every run of letters and digits a scanner's pattern needs, and none
// carries a checksum. The fixtures fixtures/session-logs/fake-secrets*.json and
// claude-code-fake-secrets.jsonl hold the same strings.

export const FAKE_SECRETS = {
  reasoning: 'sk-ant-FAKE-dunstan222-reasoning-not-a-key',
  command: 'ghp_FAKE-dunstan222-command-not-a-token',
  toolOutput: 'FAKE-password-dunstan222-tool-output',
} as const;

// The base64 text a secret becomes wherever it sits in a larger byte string: one stretch for each of
// the three byte alignments, less the leading group shared with the bytes before it and the trailing
// group shared with the bytes after it. Any base64 of bytes that hold the secret holds one of them.
export function base64Forms(secret: string): string[] {
  const forms: string[] = [];
  for (let k = 0; k < 3; k++) {
    const b64 = Buffer.from(`${'x'.repeat(k)}${secret}`).toString('base64');
    forms.push(b64.slice(k === 0 ? 0 : 4, -4));
  }
  return forms;
}

// Every string the tests look for: each secret and its three base64 forms.
export function secretNeedles(secrets: readonly string[] = Object.values(FAKE_SECRETS)): string[] {
  return secrets.flatMap((s) => [s, ...base64Forms(s)]);
}
