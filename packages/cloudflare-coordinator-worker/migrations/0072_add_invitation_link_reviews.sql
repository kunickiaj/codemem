CREATE TABLE IF NOT EXISTS coordinator_invitation_link_reviews (
 invitation_id TEXT PRIMARY KEY NOT NULL CHECK (
  length(invitation_id) BETWEEN 1 AND 128 AND invitation_id = trim(invitation_id)
  AND instr(invitation_id, char(0)) = 0),
 approval_id TEXT NOT NULL UNIQUE CHECK (
  length(approval_id) BETWEEN 1 AND 256 AND approval_id = trim(approval_id)
  AND instr(approval_id, char(0)) = 0),
 identity_id TEXT NOT NULL CHECK (
  length(identity_id) BETWEEN 1 AND 256 AND identity_id = trim(identity_id)
  AND instr(identity_id, char(0)) = 0),
 approved_by_device_id TEXT NOT NULL CHECK (
  length(approved_by_device_id) BETWEEN 1 AND 256
  AND approved_by_device_id = trim(approved_by_device_id)
  AND instr(approved_by_device_id, char(0)) = 0),
 approved_by_key_id TEXT NOT NULL CHECK (
  length(approved_by_key_id) = 64 AND approved_by_key_id NOT GLOB '*[^a-f0-9]*'
  AND instr(approved_by_key_id, char(0)) = 0),
 review_digest TEXT NOT NULL CHECK (
  length(review_digest) = 64 AND review_digest NOT GLOB '*[^a-f0-9]*'
  AND instr(review_digest, char(0)) = 0),
 claimed_at TEXT NOT NULL CHECK (
  length(claimed_at) = 24
  AND strftime('%Y-%m-%dT%H:%M:%fZ', claimed_at, '+0 seconds') IS claimed_at),
 approved_at TEXT NOT NULL CHECK (
  length(approved_at) = 24
  AND strftime('%Y-%m-%dT%H:%M:%fZ', approved_at, '+0 seconds') IS approved_at),
 expires_at TEXT NOT NULL CHECK (
  length(expires_at) = 24
  AND strftime('%Y-%m-%dT%H:%M:%fZ', expires_at, '+0 seconds') IS expires_at),
 attempt_id TEXT UNIQUE CHECK (attempt_id IS NULL OR (
  length(attempt_id) = 76 AND substr(attempt_id, 1, 12) = 'invite-link:'
  AND substr(attempt_id, 13) NOT GLOB '*[^a-f0-9]*' AND instr(attempt_id, char(0)) = 0)),
 CHECK (claimed_at <= approved_at AND approved_at < expires_at)
) STRICT, WITHOUT ROWID;

-- 0068 retains the exact account and device proof until this invitation becomes terminal.
CREATE TRIGGER IF NOT EXISTS coordinator_invitation_link_reviews_from_claim
BEFORE INSERT ON coordinator_invitation_link_reviews
WHEN NEW.attempt_id IS NOT NULL OR NOT EXISTS (
 SELECT 1 FROM coordinator_person_invitations p
 WHERE p.invitation_id = NEW.invitation_id AND p.version = 2 AND p.state = 'claimed'
  AND p.destination_kind = 'team' AND p.claim_identity_id IS NULL
  AND p.claimed_at = NEW.claimed_at AND p.claim_email = p.intended_email
  AND substr(p.claim_key_fingerprint, 1, 13) = 'confirmed-v1:'
  AND length(p.claim_key_fingerprint) = 77
  AND substr(p.claim_key_fingerprint, 14) NOT GLOB '*[^a-f0-9]*'
  AND instr(p.claim_key_fingerprint, char(0)) = 0
  AND p.expires_at >= NEW.expires_at
)
BEGIN
 SELECT RAISE(ABORT, 'invitation_link_review_claim_mismatch');
END;

-- A new review first clears the prior one through the reviewed write, not REPLACE.
CREATE TRIGGER IF NOT EXISTS coordinator_invitation_link_reviews_no_replace
BEFORE INSERT ON coordinator_invitation_link_reviews
WHEN EXISTS (
 SELECT 1 FROM coordinator_invitation_link_reviews r
 WHERE r.invitation_id = NEW.invitation_id OR r.approval_id = NEW.approval_id
)
BEGIN
 SELECT RAISE(ABORT, 'invitation_link_review_collision');
END;

-- Only the selected attempt may change; the writer proves the prior attempt can no longer finish.
CREATE TRIGGER IF NOT EXISTS coordinator_invitation_link_reviews_pin_review
BEFORE UPDATE ON coordinator_invitation_link_reviews
WHEN NEW.invitation_id IS NOT OLD.invitation_id OR NEW.approval_id IS NOT OLD.approval_id
 OR NEW.identity_id IS NOT OLD.identity_id
 OR NEW.approved_by_device_id IS NOT OLD.approved_by_device_id
 OR NEW.approved_by_key_id IS NOT OLD.approved_by_key_id
 OR NEW.review_digest IS NOT OLD.review_digest OR NEW.claimed_at IS NOT OLD.claimed_at
 OR NEW.approved_at IS NOT OLD.approved_at OR NEW.expires_at IS NOT OLD.expires_at
 OR NEW.attempt_id IS NULL OR NEW.attempt_id IS OLD.attempt_id
 OR EXISTS (SELECT 1 FROM coordinator_invitation_link_reviews r
   WHERE r.attempt_id = NEW.attempt_id AND r.invitation_id <> NEW.invitation_id)
BEGIN
 SELECT RAISE(ABORT, 'invitation_link_review_immutable');
END;

SELECT CASE WHEN (SELECT
 (count(*) = 4 AND 4 = (
  SELECT count(*) FROM main.sqlite_schema WHERE lower(tbl_name) = 'coordinator_invitation_link_reviews' AND sql IS NOT NULL
 )) AS present
 FROM main.sqlite_schema WHERE (type, name, sql) IN (VALUES
 ('table', 'coordinator_invitation_link_reviews', 'CREATE TABLE coordinator_invitation_link_reviews (
 invitation_id TEXT PRIMARY KEY NOT NULL CHECK (
  length(invitation_id) BETWEEN 1 AND 128 AND invitation_id = trim(invitation_id)
  AND instr(invitation_id, char(0)) = 0),
 approval_id TEXT NOT NULL UNIQUE CHECK (
  length(approval_id) BETWEEN 1 AND 256 AND approval_id = trim(approval_id)
  AND instr(approval_id, char(0)) = 0),
 identity_id TEXT NOT NULL CHECK (
  length(identity_id) BETWEEN 1 AND 256 AND identity_id = trim(identity_id)
  AND instr(identity_id, char(0)) = 0),
 approved_by_device_id TEXT NOT NULL CHECK (
  length(approved_by_device_id) BETWEEN 1 AND 256
  AND approved_by_device_id = trim(approved_by_device_id)
  AND instr(approved_by_device_id, char(0)) = 0),
 approved_by_key_id TEXT NOT NULL CHECK (
  length(approved_by_key_id) = 64 AND approved_by_key_id NOT GLOB ''*[^a-f0-9]*''
  AND instr(approved_by_key_id, char(0)) = 0),
 review_digest TEXT NOT NULL CHECK (
  length(review_digest) = 64 AND review_digest NOT GLOB ''*[^a-f0-9]*''
  AND instr(review_digest, char(0)) = 0),
 claimed_at TEXT NOT NULL CHECK (
  length(claimed_at) = 24
  AND strftime(''%Y-%m-%dT%H:%M:%fZ'', claimed_at, ''+0 seconds'') IS claimed_at),
 approved_at TEXT NOT NULL CHECK (
  length(approved_at) = 24
  AND strftime(''%Y-%m-%dT%H:%M:%fZ'', approved_at, ''+0 seconds'') IS approved_at),
 expires_at TEXT NOT NULL CHECK (
  length(expires_at) = 24
  AND strftime(''%Y-%m-%dT%H:%M:%fZ'', expires_at, ''+0 seconds'') IS expires_at),
 attempt_id TEXT UNIQUE CHECK (attempt_id IS NULL OR (
  length(attempt_id) = 76 AND substr(attempt_id, 1, 12) = ''invite-link:''
  AND substr(attempt_id, 13) NOT GLOB ''*[^a-f0-9]*'' AND instr(attempt_id, char(0)) = 0)),
 CHECK (claimed_at <= approved_at AND approved_at < expires_at)
) STRICT, WITHOUT ROWID'),
 ('trigger', 'coordinator_invitation_link_reviews_from_claim', 'CREATE TRIGGER coordinator_invitation_link_reviews_from_claim
BEFORE INSERT ON coordinator_invitation_link_reviews
WHEN NEW.attempt_id IS NOT NULL OR NOT EXISTS (
 SELECT 1 FROM coordinator_person_invitations p
 WHERE p.invitation_id = NEW.invitation_id AND p.version = 2 AND p.state = ''claimed''
  AND p.destination_kind = ''team'' AND p.claim_identity_id IS NULL
  AND p.claimed_at = NEW.claimed_at AND p.claim_email = p.intended_email
  AND substr(p.claim_key_fingerprint, 1, 13) = ''confirmed-v1:''
  AND length(p.claim_key_fingerprint) = 77
  AND substr(p.claim_key_fingerprint, 14) NOT GLOB ''*[^a-f0-9]*''
  AND instr(p.claim_key_fingerprint, char(0)) = 0
  AND p.expires_at >= NEW.expires_at
)
BEGIN
 SELECT RAISE(ABORT, ''invitation_link_review_claim_mismatch'');
END'),
 ('trigger', 'coordinator_invitation_link_reviews_no_replace', 'CREATE TRIGGER coordinator_invitation_link_reviews_no_replace
BEFORE INSERT ON coordinator_invitation_link_reviews
WHEN EXISTS (
 SELECT 1 FROM coordinator_invitation_link_reviews r
 WHERE r.invitation_id = NEW.invitation_id OR r.approval_id = NEW.approval_id
)
BEGIN
 SELECT RAISE(ABORT, ''invitation_link_review_collision'');
END'),
 ('trigger', 'coordinator_invitation_link_reviews_pin_review', 'CREATE TRIGGER coordinator_invitation_link_reviews_pin_review
BEFORE UPDATE ON coordinator_invitation_link_reviews
WHEN NEW.invitation_id IS NOT OLD.invitation_id OR NEW.approval_id IS NOT OLD.approval_id
 OR NEW.identity_id IS NOT OLD.identity_id
 OR NEW.approved_by_device_id IS NOT OLD.approved_by_device_id
 OR NEW.approved_by_key_id IS NOT OLD.approved_by_key_id
 OR NEW.review_digest IS NOT OLD.review_digest OR NEW.claimed_at IS NOT OLD.claimed_at
 OR NEW.approved_at IS NOT OLD.approved_at OR NEW.expires_at IS NOT OLD.expires_at
 OR NEW.attempt_id IS NULL OR NEW.attempt_id IS OLD.attempt_id
 OR EXISTS (SELECT 1 FROM coordinator_invitation_link_reviews r
   WHERE r.attempt_id = NEW.attempt_id AND r.invitation_id <> NEW.invitation_id)
BEGIN
 SELECT RAISE(ABORT, ''invitation_link_review_immutable'');
END'),
 ('trigger', 'coordinator_invitation_link_reviews_from_claim', 'CREATE TRIGGER coordinator_invitation_link_reviews_from_claim
BEFORE INSERT ON coordinator_invitation_link_reviews
WHEN NEW.attempt_id IS NOT NULL OR NOT EXISTS (
 SELECT 1 FROM coordinator_person_invitations p
 WHERE p.invitation_id = NEW.invitation_id AND p.version = 2 AND p.state = ''claimed''
  AND p.destination_kind IN (''team'', ''space'') AND p.claim_identity_id IS NULL
  AND p.claimed_at = NEW.claimed_at AND p.claim_email = p.intended_email
  AND substr(p.claim_key_fingerprint, 1, 13) = ''confirmed-v1:''
  AND length(p.claim_key_fingerprint) = 77
  AND substr(p.claim_key_fingerprint, 14) NOT GLOB ''*[^a-f0-9]*''
  AND instr(p.claim_key_fingerprint, char(0)) = 0
  AND p.expires_at >= NEW.expires_at
)
BEGIN
 SELECT RAISE(ABORT, ''invitation_link_review_claim_mismatch'');
END'))
) THEN 1 ELSE json('invitation_link_review_schema_conflict') END AS installed;
