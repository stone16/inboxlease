export function authentication(headers: Headers) {
  const results = headers.get('authentication-results') ?? '';
  const mechanism = (name: string) => new RegExp('(?:^|[;\\s])'+name+'=(pass|fail|softfail|neutral|none|temperror|permerror)\\b','i').exec(results)?.[1].toLowerCase() ?? 'unknown';
  return {spf:mechanism('spf'),dkim:mechanism('dkim'),dmarc:mechanism('dmarc')};
}

export function automated(headers: Headers, sender: string) {
  const auto = headers.get('auto-submitted')?.trim().toLowerCase();
  return !sender || sender.startsWith('mailer-daemon@') || !!(auto && auto !== 'no') ||
    /^(bulk|list|junk)\b/i.test(headers.get('precedence') ?? '') || headers.has('list-id');
}
