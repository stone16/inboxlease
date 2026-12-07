import { id } from '../shared/safety';
import { ToolError, type Principal } from '../shared/tenancy';
import { threadGuard, threadKey, type Followup } from './lease';

export async function setFollowup(db: D1Database, principal: Principal, threadId: string, patch: Partial<Followup>) {
  const key = threadKey(principal,threadId);
  const edit = JSON.stringify(patch);
  const credential = id('aud');
  const [, , authorized] = await db.batch([
    db.prepare(`INSERT INTO audit_log(id,tenant_id,at,actor,action,domain_id,thread_id,detail)
      SELECT ?5,t.tenant_id,unixepoch(),?6,'thread.set_followup',t.domain_id,t.id,
        json_object('fields',json_group_array(p.key ORDER BY p.key))
      FROM threads t JOIN json_each(?4) p ON p.value IS NOT json_extract(
        json_object('stage',t.stage,'next_action',t.next_action,'followup_due_at',t.followup_due_at,'lead_url',t.lead_url),'$.'||p.key)
      WHERE ${threadGuard('draft')} GROUP BY t.tenant_id,t.domain_id,t.id`)
      .bind(...key,edit,credential,'agent:'+principal.agent),
    db.prepare(`UPDATE threads AS t SET
        stage=CASE WHEN json_type(?4,'$.stage') IS NOT NULL THEN json_extract(?4,'$.stage') ELSE t.stage END,
        next_action=CASE WHEN json_type(?4,'$.next_action') IS NOT NULL THEN json_extract(?4,'$.next_action') ELSE t.next_action END,
        followup_due_at=CASE WHEN json_type(?4,'$.followup_due_at') IS NOT NULL THEN json_extract(?4,'$.followup_due_at') ELSE t.followup_due_at END,
        lead_url=CASE WHEN json_type(?4,'$.lead_url') IS NOT NULL THEN json_extract(?4,'$.lead_url') ELSE t.lead_url END
      WHERE ${threadGuard('draft')} AND EXISTS(SELECT 1 FROM audit_log WHERE tenant_id=?2 AND id=?5)`)
      .bind(...key,edit,credential),
    db.prepare(`SELECT 1 FROM threads t WHERE ${threadGuard('draft')}`).bind(...key),
  ]);
  if (!authorized.results.length) throw new ToolError('NOT_FOUND');
  return {thread_id:threadId};
}
