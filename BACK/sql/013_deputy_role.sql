BEGIN;
ALTER TABLE corporation_memberships DROP CONSTRAINT IF EXISTS corporation_memberships_role_check;
ALTER TABLE corporation_memberships ADD CONSTRAINT corporation_memberships_role_check
  CHECK (role IN ('OWNER','DEPUTY','OFFICER','MEMBER'));
COMMIT;
