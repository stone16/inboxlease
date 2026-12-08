-- Classify OTP and automated first messages. Keep mixed conversations in Primary.
UPDATE threads SET category='updates'
WHERE category='primary'
  AND (
    EXISTS (SELECT 1 FROM json_each(threads.tags) WHERE value='otp')
    OR (
      threads.last_outbound_at IS NULL
      AND EXISTS (SELECT 1 FROM json_each((SELECT m.entities FROM messages m
        WHERE m.tenant_id=threads.tenant_id AND m.thread_id=threads.id
        ORDER BY m.received_at, m.rowid LIMIT 1), '$.flags') WHERE value='automated_sender')
    )
  );
