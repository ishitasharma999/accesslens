-- Second half, shipped in a later release: scan existing rows and mark the
-- constraint valid. VALIDATE CONSTRAINT takes a lighter lock (SHARE UPDATE
-- EXCLUSIVE) than ADD CONSTRAINT, so reads and writes continue during the scan.
ALTER TABLE "findings" VALIDATE CONSTRAINT "findings_severity_check";
