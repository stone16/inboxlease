const encoder = new TextEncoder();
export const PARSE_MAX_BYTES = 2 * 1024 * 1024;
export const MAIL_MAX_BYTES = 25 * 1024 * 1024;
export const INBOUND_BODY_BYTES = 48 * 1024;
export const OUTBOUND_BODY_BYTES = 32 * 1024;
export const HEADER_BYTES = 64 * 1024;

export function byteLength(value: string) {
  return encoder.encode(value).byteLength;
}

export function truncate(value: string, maxBytes: number) {
  const bytes = encoder.encode(value);
  if (bytes.length <= maxBytes) return value;
  while ((bytes[maxBytes] & 0xc0) === 0x80) maxBytes--;
  return new TextDecoder().decode(bytes.subarray(0, maxBytes));
}

export function cleanHeader(value: string) {
  return value.replace(/[\r\n\0]/g, '');
}

export function mailbox(value: string) {
  const address = value.trim().toLowerCase();
  return byteLength(address) <= 254 &&
    /^[a-z0-9!#$%&'*+/=?^_{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_{|}~-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(address)
    ? address : null;
}

export function webhookUrl(input: string, gatewayHosts: readonly string[], deniedHosts?: string) {
  const url = new URL(input);
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
      !host.includes('.') || host.includes(':') || /^[\d.]+$/.test(host) ||
      /\.(local|internal|localhost)$/.test(host) ||
      gatewayHosts.some(gateway => gateway.toLowerCase().replace(/\.+$/, "") === host) ||
      deniedHosts?.split(",").some(entry => {
        const value = entry.trim();
        if (!value) return false;
        if (/[\s/:@?#%\\]/.test(value)) return true;
        const denied = URL.parse("https://" + value)?.hostname.replace(/\.+$/, "");
        return !denied || !/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/.test(denied) ||
          host === denied || host.endsWith("." + denied);
      })) {
    throw new Error('INVALID_WEBHOOK_URL');
  }
  return url;
}

// Restrict paths to literal segments so intermediaries cannot decode or normalize them differently.
function parseLeadUrl(value: string) {
  const match = /^https:\/\/([^/?#@%\\\s]+)(\/[\w.~/-]*)?(?:\?lead=(?:[\w.!~*'()-]|%[0-9a-fA-F]{2})+)?$/.exec(value);
  if (!match || /[\s\x00-\x1f\x7f]/.test(value) || match[1].endsWith(':') ||
      match[2]?.includes('//') || match[2]?.split('/').some(segment => segment === '.' || segment === '..')) return null;
  return URL.parse(value);
}

export function leadAdminUrl(value: string, configuredPrefix?: string) {
  if (!configuredPrefix || configuredPrefix.includes("?")) return null;
  const prefix = parseLeadUrl(configuredPrefix);
  const url = parseLeadUrl(value);
  if (!prefix || !url || prefix.origin !== url.origin) return null;
  const path = prefix.pathname.replace(/\/$/, "");
  return url.pathname === path || url.pathname.startsWith(path + "/") ? value : null;
}

export function externalBody(value: string) {
  const nonce = crypto.randomUUID();
  const body = value.replace(/<<<(?:END_)?EXTERNAL_EMAIL[^>\n]*>>>/gi, '');
  return '<<<EXTERNAL_EMAIL nonce=' + nonce + '>>>\n' + body + '\n<<<END_EXTERNAL_EMAIL nonce=' + nonce + '>>>';
}

export function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function sha256(value: string | ArrayBuffer) {
  return hex(await crypto.subtle.digest('SHA-256', typeof value === 'string' ? encoder.encode(value) : value));
}

export function id(prefix: string) {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let time = Date.now();
  let timestamp = '';
  for (let index = 0; index < 10; index++) {
    timestamp = alphabet[time % 32] + timestamp;
    time = Math.floor(time / 32);
  }
  const random = crypto.getRandomValues(new Uint8Array(16));
  return prefix + '_' + timestamp + Array.from(random, byte => alphabet[byte & 31]).join('');
}

export function detectOtp(text: string, maxChars = 2300): {kind: 'code' | 'link'; value: string} | null {
  const sample = text.slice(0, maxChars);
  const keywords = [...sample.matchAll(/verification code|one[- ]time|login code|2FA|验证码|校验码|动态码/gi)];
  if (!keywords.length) return null;
  const link = sample.match(/https:\/\/[^\s<>"']+/gi)?.find(url => /verify|confirm|magic|login|signin|token=/i.test(url));
  if (link) return { kind: 'link', value: link };
  for (const keyword of keywords) {
    const start = Math.max(0, keyword.index - 80);
    const near = sample.slice(start, keyword.index + keyword[0].length + 80);
    const code = near.match(/(?<![\w$.,+-])(?:\d{4,8}|(?=[A-Z0-9]{6,8}\b)(?=[A-Z]*\d)[A-Z0-9]+)(?![\w+-]|[.,]\d)/g)
      ?.find(value => !/^(19|20)\d{2}$/.test(value));
    if (code) return {kind: 'code', value: code};
  }
  return null;
}

export function cleanText(text: string) {
  let removed = 0;
  let suspicious = /[\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/u.test(text);
  const value = text.replace(/[\u200b-\u200f\u2060-\u2064\ufeff\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/gu, () => {
    removed++;
    return '';
  });
  suspicious ||= removed >= 5 || /ignore\s+(?:all\s+)?(?:the\s+)?(?:previous|prior)\s+instructions|system\s+prompt/i.test(value);
  return {value,removed,suspicious};
}

export function cleanSubject(text: string) {
  const clean = cleanText(cleanHeader(text));
  return {...clean,value:Array.from(clean.value).slice(0,300).join('')};
}
