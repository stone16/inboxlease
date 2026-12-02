import { cleanHeader, INBOUND_BODY_BYTES, truncate } from '../../shared/safety';

export function cleanText(text: string) {
  let removed = 0;
  let suspicious = /[\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/u.test(text);
  const value = text.replace(/[\u200b-\u200f\u2060-\u2064\ufeff\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/gu, () => {
    removed++;
    return '';
  });
  suspicious ||= removed >= 5 || /ignore (?:all |the )?(?:previous|prior) instructions|system prompt/i.test(value);
  return {value,removed,suspicious};
}

export async function cleanBody(plain: string, html: string) {
  let text = plain;
  let images = 0;
  let hidden = 0;
  if ((!plain.trim() || /^(?:please view|view this|请在浏览器中查看)[^\n]*$/i.test(plain.trim())) && html) {
    const blocks = /^(p|div|section|article|tr|li|blockquote|h[1-6])$/i;
    const dangerous = /^(script|style|head|iframe|object|embed|form|svg|template|img)$/i;
    const chunks: string[] = [];
    const rewriter = new HTMLRewriter().on('*', {
      element(el) {
        if (el.tagName === 'br') chunks.push('\n');
        if (blocks.test(el.tagName)) el.onEndTag(() => { chunks.push('\n'); });
        if (el.tagName === 'a') {
          try {
            const href = new URL(el.getAttribute('href') ?? '');
            if (!['http:','https:'].includes(href.protocol)) return;
            for (const key of [...href.searchParams.keys()]) {
              if (/^(utm_|fbclid$|gclid$|mc_eid$)/i.test(key)) href.searchParams.delete(key);
            }
            el.onEndTag(() => { chunks.push(' <'+href.href+'>'); });
          } catch { /* An invalid URL has no textual destination. */ }
        }
      },
    }).onDocument({text(node) { chunks.push(node.text); }});
    // Rewriting removes node text from output, but document handlers can still observe removed nodes.
    const stripped = new HTMLRewriter().on('*', {element(el) {
      const style = el.getAttribute('style') ?? '';
      if (dangerous.test(el.tagName) || el.hasAttribute('hidden') || el.getAttribute('aria-hidden')?.toLowerCase()==='true' ||
        /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|(?:opacity|font-size|max-height)\s*:\s*0(?:px|em|%)?)(?:\s*!important)?\s*(?:;|$)/i.test(style)) {
        if (el.tagName==='img') images++;
        else if (!dangerous.test(el.tagName)) hidden++;
        el.remove();
      }
    }}).transform(new Response(html));
    await rewriter.transform(stripped).arrayBuffer();
    text = chunks.join('').replace(/&(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, entity => {
      const named: Record<string,string> = {amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '};
      const key = entity.slice(1,-1).toLowerCase();
      if (!key.startsWith('#')) return named[key] ?? entity;
      const code = key.startsWith('#x') ? parseInt(key.slice(2),16) : Number(key.slice(1));
      return code>0 && code<=0x10ffff ? String.fromCodePoint(code) : '\ufffd';
    });
  }
  const cleaned = cleanText(text);
  const quote = /(?:^|\n)(?:On .{1,200} wrote:|在 .{1,200} 写道[:：]|-+\s*(?:Original Message|原始邮件)\s*-+|-- |Sent from my iPhone|发自我的iPhone|>[^\n]*\n>|\n(?:From:|发件人：))/i.exec(cleaned.value);
  const unquoted = quote ? cleaned.value.slice(0,quote.index) : cleaned.value;
  const value = truncate(unquoted.trim(),INBOUND_BODY_BYTES);
  return {value,truncated:value !== unquoted.trim(),suspicious:cleaned.suspicious || !!hidden,
    counters:{images_removed:images,invisible_chars_removed:cleaned.removed,quoted_chars_removed:cleaned.value.length-unquoted.length}};
}

export function cleanSubject(text: string) {
  const clean = cleanText(cleanHeader(text));
  return {...clean,value:Array.from(clean.value).slice(0,300).join('')};
}
