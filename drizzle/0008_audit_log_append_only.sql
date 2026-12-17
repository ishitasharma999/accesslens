-- Make audit_log append-only at the database level: any UPDATE or DELETE fails,
-- whichever code path or SQL client tries it. This stops mistakes and
-- application bugs. Someone with owner rights could still disable the trigger,
-- which is what the hash chain is for: tampering by a privileged user is
-- detected by GET /audit/verify.
CREATE FUNCTION audit_log_block_modification() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER audit_log_no_update_or_delete
BEFORE UPDATE OR DELETE ON audit_log
FOR EACH ROW EXECUTE FUNCTION audit_log_block_modification();
