import { cleanHeader, detectOtp } from '../shared/safety';

export function normalizedSubject(subject: string) {
  return subject.replace(/^(?:\s*(?:re|fw|fwd|aw|sv|wg|回复|答复|转发)(?:\[\d+\]|\(\d+\))?\s*[:：])+\s*/i, '');
}

export function replySubject(subject: string) {
  return 'Re: ' + normalizedSubject(cleanHeader(subject));
}

export function holdReasons(subject: string, body: string, firstContact: boolean, tainted: boolean, automated: boolean) {
  const reasons = ['AUTO_SEND_OFF'];
  if (firstContact) reasons.push('FIRST_CONTACT');
  if (tainted) reasons.push('TAINTED');
  if (automated) reasons.push('AUTOMATED_SENDER');
  if (detectOtp(subject + '\n' + body, Infinity)) reasons.push('CODE_LIKE');
  return reasons;
}

export function subjectKey(subject: string) {
  return normalizedSubject(subject).toLowerCase().replace(/\s+/g,' ').trim();
}
