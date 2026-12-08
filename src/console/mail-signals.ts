// Signals shared by list, reader and filters. All message checks retain the thread's tenant.
const tags=(sql:string)=>`EXISTS (SELECT 1 FROM json_each(t.tags) WHERE lower(value) IN (${sql}))`;
const subject="lower(' ' || replace(replace(replace(t.subject, ':', ' '), '-', ' '), '.', ' ') || ' ')";
const phrases=(...values:string[])=>values.map(value=>`instr(${subject},' ${value} ')>0`).join(' OR ');
export const topics={
  verification:'Verification / OTP',
  billing:'Billing / Invoice',
  sales:'Lead / Sales',
  support:'Support',
  alert:'Notification / Alert',
  newsletter:'Newsletter',
} as const;
const rules={
  verification:`t.subject='[OTP]' OR ${tags("'otp','verification'")} OR (${phrases('verification code','one time code','security code')})`,
  billing:`${tags("'billing','invoice'")} OR (${phrases('invoice','payment receipt','billing statement')})`,
  sales:`${tags("'lead','sales'")} OR (${phrases('quote request','request for quote','bulk order quote','sales enquiry','sales inquiry')})`,
  support:`${tags("'support','refund'")} OR (${phrases('support ticket','refund request','damaged order')})`,
  alert:`${tags("'notification','alert'")} OR (${phrases('security alert','service alert','delivery notification')})`,
  newsletter:`${tags("'newsletter','digest'")} OR (${phrases('newsletter','weekly digest','weekly product digest')})`,
} satisfies Record<keyof typeof topics,string>;

export const topicProjection='json_array('+Object.entries(rules).map(([key,rule])=>
  `CASE WHEN NOT ${tags("'hide-topic:"+key+"'")} AND (${tags("'topic:"+key+"'")} OR (${rule})) THEN '${key}' END`
).join(',')+')';

export const attributes={
  attached:'Has attachment',
  replied:'Replied',
  pending:'Pending approval',
} as const;

export const attributeProjection=`json_array(
  CASE WHEN EXISTS (SELECT 1 FROM messages m WHERE m.tenant_id=t.tenant_id AND m.thread_id=t.id
    AND m.subject<>'[OTP]' AND json_array_length(m.entities,'$.attachments')>0) THEN 'attached' END,
  CASE WHEN EXISTS (SELECT 1 FROM outbound o WHERE o.tenant_id=t.tenant_id AND o.thread_id=t.id AND o.status='sent'
    AND EXISTS (SELECT 1 FROM messages m WHERE m.tenant_id=t.tenant_id AND m.thread_id=t.id
      AND m.received_at<=o.created_at)) THEN 'replied' END,
  CASE WHEN EXISTS (SELECT 1 FROM outbound o WHERE o.tenant_id=t.tenant_id AND o.thread_id=t.id
    AND o.status='held') THEN 'pending' END)`;
