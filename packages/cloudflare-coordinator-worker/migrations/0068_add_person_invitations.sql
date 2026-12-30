CREATE TABLE IF NOT EXISTS coordinator_person_invitations (
 invitation_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(invitation_id)) > 0 AND length(invitation_id) <= 128 AND instr(invitation_id, char(0)) = 0),
 version INTEGER NOT NULL CHECK (version >= 1),
 group_id TEXT NOT NULL REFERENCES groups(group_id),
 destination_kind TEXT NOT NULL CHECK (destination_kind IN ('team', 'space')),
 destination_id TEXT NOT NULL CHECK (length(trim(destination_id)) > 0 AND length(destination_id) <= 256 AND instr(destination_id, char(0)) = 0),
 coordinator_id TEXT NOT NULL CHECK (length(trim(coordinator_id)) > 0 AND length(coordinator_id) <= 256 AND instr(coordinator_id, char(0)) = 0),
 intended_email TEXT CHECK (length(trim(intended_email)) > 0 AND length(intended_email) <= 320 AND instr(intended_email, char(0)) = 0),
 token_digest TEXT NOT NULL UNIQUE CHECK (length(token_digest) = 64 AND token_digest NOT GLOB '*[^a-f0-9]*' AND instr(token_digest, char(0)) = 0),
 token_ciphertext TEXT,
 token_key_id TEXT,
 state TEXT NOT NULL CHECK (state IN ('invited', 'claimed', 'approved', 'cancelled')),
 issued_after_removal_seq INTEGER NOT NULL CHECK (issued_after_removal_seq >= 0),
 issued_after_membership_event_id INTEGER NOT NULL CHECK (issued_after_membership_event_id >= 0),
 issued_destination_revision INTEGER NOT NULL CHECK (issued_destination_revision >= 0),
 created_at TEXT NOT NULL CHECK (length(created_at) = 24 AND instr(created_at, char(0)) = 0
  AND strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 seconds') IS created_at),
 expires_at TEXT NOT NULL CHECK (length(expires_at) = 24 AND instr(expires_at, char(0)) = 0
  AND strftime('%Y-%m-%dT%H:%M:%fZ', expires_at, '+0 seconds') IS expires_at),
 cancelled_at TEXT,
 claimed_at TEXT,
 claim_issuer TEXT,
 claim_subject TEXT,
 claim_email TEXT,
 claim_auth_config_revision TEXT,
 claim_device_id TEXT,
 claim_public_key TEXT,
 claim_key_fingerprint TEXT,
 claim_identity_id TEXT,
 claim_display_name TEXT,
 claim_device_display_name TEXT,
 approved_at TEXT,
 approval_commit_id TEXT,
 approved_identity_id TEXT,
 CHECK (expires_at > created_at),
 CHECK ((intended_email IS NOT NULL) = (state IN ('invited', 'claimed'))),
 CHECK ((token_ciphertext IS NOT NULL) = (state IN ('invited', 'claimed'))),
 CHECK ((token_key_id IS NOT NULL) = (token_ciphertext IS NOT NULL)),
 CHECK ((cancelled_at IS NOT NULL) = (state = 'cancelled')),
 CHECK (state = 'cancelled' OR (claimed_at IS NOT NULL) = (state IN ('claimed', 'approved'))),
 CHECK ((claim_issuer IS NOT NULL) = (state = 'claimed')),
 CHECK ((claim_subject IS NOT NULL) = (state = 'claimed')),
 CHECK ((claim_email IS NOT NULL) = (state = 'claimed')),
 CHECK ((claim_auth_config_revision IS NOT NULL) = (state = 'claimed')),
 CHECK ((claim_device_id IS NOT NULL) = (state = 'claimed')),
 CHECK ((claim_public_key IS NOT NULL) = (state = 'claimed')),
 CHECK ((claim_key_fingerprint IS NOT NULL) = (state = 'claimed')),
 CHECK (claim_identity_id IS NULL OR (state = 'claimed' AND claimed_at IS NOT NULL)),
 CHECK (claim_display_name IS NULL OR (state = 'claimed' AND claimed_at IS NOT NULL)),
 CHECK (claim_device_display_name IS NULL OR (state = 'claimed' AND claimed_at IS NOT NULL)),
 CHECK ((approved_at IS NOT NULL) = (state = 'approved')),
 CHECK ((approval_commit_id IS NOT NULL) = (state = 'approved')),
 CHECK ((approved_identity_id IS NOT NULL) = (state = 'approved'))
) STRICT;

CREATE INDEX IF NOT EXISTS coordinator_person_invitations_by_destination
 ON coordinator_person_invitations (group_id, destination_kind, destination_id, state);

CREATE TRIGGER IF NOT EXISTS coordinator_person_invitations_starts_invited
BEFORE INSERT ON coordinator_person_invitations
WHEN NEW.state IS NOT 'invited' OR EXISTS (SELECT 1 FROM coordinator_person_invitations
 WHERE rowid = NEW.rowid OR invitation_id = NEW.invitation_id OR token_digest = NEW.token_digest)
BEGIN
 SELECT RAISE(ABORT, 'person_invitation_immutable');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_person_invitations_rowid
AFTER INSERT ON coordinator_person_invitations
WHEN NEW.rowid < 1
BEGIN
 SELECT RAISE(ABORT, 'person_invitation_immutable');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_person_invitations_forward_only
BEFORE UPDATE ON coordinator_person_invitations
WHEN NOT ((OLD.state = 'invited' AND NEW.state IN ('claimed', 'cancelled'))
  OR (OLD.state = 'claimed' AND NEW.state IN ('approved', 'cancelled')))
 OR NEW.rowid IS NOT OLD.rowid
 OR NEW.invitation_id IS NOT OLD.invitation_id
 OR NEW.version IS NOT OLD.version
 OR NEW.group_id IS NOT OLD.group_id
 OR NEW.destination_kind IS NOT OLD.destination_kind
 OR NEW.destination_id IS NOT OLD.destination_id
 OR NEW.coordinator_id IS NOT OLD.coordinator_id
 OR NEW.token_digest IS NOT OLD.token_digest
 OR NEW.issued_after_removal_seq IS NOT OLD.issued_after_removal_seq
 OR NEW.issued_after_membership_event_id IS NOT OLD.issued_after_membership_event_id
 OR NEW.issued_destination_revision IS NOT OLD.issued_destination_revision
 OR NEW.created_at IS NOT OLD.created_at
 OR NEW.expires_at IS NOT OLD.expires_at
 OR (NEW.state = 'claimed' AND (NEW.intended_email IS NOT OLD.intended_email
 OR NEW.token_ciphertext IS NOT OLD.token_ciphertext
 OR NEW.token_key_id IS NOT OLD.token_key_id))
 OR (NEW.state <> 'claimed' AND (NEW.claimed_at IS NOT OLD.claimed_at
  OR NEW.intended_email IS NOT NULL
  OR NEW.token_ciphertext IS NOT NULL
  OR NEW.token_key_id IS NOT NULL
  OR NEW.claim_issuer IS NOT NULL
  OR NEW.claim_subject IS NOT NULL
  OR NEW.claim_email IS NOT NULL
  OR NEW.claim_auth_config_revision IS NOT NULL
  OR NEW.claim_device_id IS NOT NULL
  OR NEW.claim_public_key IS NOT NULL
  OR NEW.claim_key_fingerprint IS NOT NULL
  OR NEW.claim_identity_id IS NOT NULL
  OR NEW.claim_display_name IS NOT NULL
  OR NEW.claim_device_display_name IS NOT NULL))
BEGIN
 SELECT RAISE(ABORT, 'person_invitation_immutable');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_person_invitations_no_delete
BEFORE DELETE ON coordinator_person_invitations
BEGIN
 SELECT RAISE(ABORT, 'person_invitation_immutable');
END;

CREATE TABLE IF NOT EXISTS coordinator_person_invitation_sign_ins (
 sign_in_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(sign_in_id)) > 0 AND length(sign_in_id) <= 128 AND instr(sign_in_id, char(0)) = 0),
 invitation_id TEXT NOT NULL REFERENCES coordinator_person_invitations(invitation_id),
 device_id TEXT NOT NULL CHECK (length(trim(device_id)) > 0 AND length(device_id) <= 256 AND instr(device_id, char(0)) = 0),
 public_key TEXT NOT NULL,
 key_fingerprint TEXT NOT NULL CHECK (length(key_fingerprint) = 64 AND key_fingerprint NOT GLOB '*[^a-f0-9]*' AND instr(key_fingerprint, char(0)) = 0),
 device_display_name TEXT,
 browser_start_hash TEXT NOT NULL UNIQUE CHECK (length(browser_start_hash) = 64 AND browser_start_hash NOT GLOB '*[^a-f0-9]*' AND instr(browser_start_hash, char(0)) = 0),
 state TEXT NOT NULL CHECK (state IN ('started', 'pending', 'consumed', 'expired')),
 state_hash TEXT UNIQUE CHECK (length(state_hash) = 64 AND state_hash NOT GLOB '*[^a-f0-9]*' AND instr(state_hash, char(0)) = 0),
 binder_hash TEXT UNIQUE CHECK (length(binder_hash) = 64 AND binder_hash NOT GLOB '*[^a-f0-9]*' AND instr(binder_hash, char(0)) = 0),
 issuer TEXT NOT NULL,
 auth_config_revision TEXT NOT NULL CHECK (length(auth_config_revision) = 64 AND auth_config_revision NOT GLOB '*[^a-f0-9]*' AND instr(auth_config_revision, char(0)) = 0),
 redirect_uri TEXT NOT NULL,
 nonce TEXT,
 pkce_verifier TEXT,
 created_at_ms INTEGER NOT NULL,
 expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > created_at_ms),
 CHECK ((state_hash IS NOT NULL) = (state = 'pending')),
 CHECK ((binder_hash IS NOT NULL) = (state = 'pending')),
 CHECK ((nonce IS NOT NULL) = (state = 'pending')),
 CHECK ((pkce_verifier IS NOT NULL) = (state = 'pending'))
) STRICT;

CREATE INDEX IF NOT EXISTS coordinator_person_invitation_sign_ins_by_invitation
 ON coordinator_person_invitation_sign_ins (invitation_id, expires_at_ms);

CREATE INDEX IF NOT EXISTS coordinator_person_invitation_sign_ins_by_expiry
 ON coordinator_person_invitation_sign_ins (expires_at_ms);

CREATE TRIGGER IF NOT EXISTS coordinator_person_invitations_ends_sign_ins
AFTER UPDATE ON coordinator_person_invitations
WHEN NEW.state IN ('cancelled', 'approved')
BEGIN
 DELETE FROM coordinator_person_invitation_sign_ins WHERE invitation_id = NEW.invitation_id;
END;

CREATE TRIGGER IF NOT EXISTS coordinator_person_invitation_sign_ins_needs_pending
BEFORE INSERT ON coordinator_person_invitation_sign_ins
WHEN NOT EXISTS (SELECT 1 FROM coordinator_person_invitations
 WHERE invitation_id = NEW.invitation_id AND state IN ('invited', 'claimed')
  AND length(expires_at) = 24 AND instr(expires_at, char(0)) = 0
  AND strftime('%Y-%m-%dT%H:%M:%fZ', expires_at, '+0 seconds') IS expires_at
  AND CAST(strftime('%s', expires_at) AS INTEGER) * 1000 + CAST(substr(expires_at, 21, 3) AS INTEGER)
   > NEW.created_at_ms)
BEGIN
 SELECT RAISE(ABORT, 'person_invitation_sign_in_unavailable');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_person_invitation_sign_ins_keeps_parent
BEFORE UPDATE ON coordinator_person_invitation_sign_ins
WHEN NEW.invitation_id IS NOT OLD.invitation_id
BEGIN
 SELECT RAISE(ABORT, 'person_invitation_immutable');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_person_invitation_sign_ins_purges_expired
AFTER INSERT ON coordinator_person_invitation_sign_ins
BEGIN
 DELETE FROM coordinator_person_invitation_sign_ins WHERE expires_at_ms <= NEW.created_at_ms;
END;

SELECT CASE WHEN (SELECT
 (count(*) = 13 AND 13 = (
  SELECT count(*) FROM main.sqlite_schema WHERE lower(tbl_name) IN ('coordinator_person_invitations', 'coordinator_person_invitation_sign_ins') AND sql IS NOT NULL
 )) AS present
 FROM main.sqlite_schema WHERE (type, name, sql) IN (VALUES ('table', 'coordinator_person_invitations', 'CREATE TABLE coordinator_person_invitations (
 invitation_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(invitation_id)) > 0 AND length(invitation_id) <= 128 AND instr(invitation_id, char(0)) = 0),
 version INTEGER NOT NULL CHECK (version >= 1),
 group_id TEXT NOT NULL REFERENCES groups(group_id),
 destination_kind TEXT NOT NULL CHECK (destination_kind IN (''team'', ''space'')),
 destination_id TEXT NOT NULL CHECK (length(trim(destination_id)) > 0 AND length(destination_id) <= 256 AND instr(destination_id, char(0)) = 0),
 coordinator_id TEXT NOT NULL CHECK (length(trim(coordinator_id)) > 0 AND length(coordinator_id) <= 256 AND instr(coordinator_id, char(0)) = 0),
 intended_email TEXT CHECK (length(trim(intended_email)) > 0 AND length(intended_email) <= 320 AND instr(intended_email, char(0)) = 0),
 token_digest TEXT NOT NULL UNIQUE CHECK (length(token_digest) = 64 AND token_digest NOT GLOB ''*[^a-f0-9]*'' AND instr(token_digest, char(0)) = 0),
 token_ciphertext TEXT,
 token_key_id TEXT,
 state TEXT NOT NULL CHECK (state IN (''invited'', ''claimed'', ''approved'', ''cancelled'')),
 issued_after_removal_seq INTEGER NOT NULL CHECK (issued_after_removal_seq >= 0),
 issued_after_membership_event_id INTEGER NOT NULL CHECK (issued_after_membership_event_id >= 0),
 issued_destination_revision INTEGER NOT NULL CHECK (issued_destination_revision >= 0),
 created_at TEXT NOT NULL CHECK (length(created_at) = 24 AND instr(created_at, char(0)) = 0
  AND strftime(''%Y-%m-%dT%H:%M:%fZ'', created_at, ''+0 seconds'') IS created_at),
 expires_at TEXT NOT NULL CHECK (length(expires_at) = 24 AND instr(expires_at, char(0)) = 0
  AND strftime(''%Y-%m-%dT%H:%M:%fZ'', expires_at, ''+0 seconds'') IS expires_at),
 cancelled_at TEXT,
 claimed_at TEXT,
 claim_issuer TEXT,
 claim_subject TEXT,
 claim_email TEXT,
 claim_auth_config_revision TEXT,
 claim_device_id TEXT,
 claim_public_key TEXT,
 claim_key_fingerprint TEXT,
 claim_identity_id TEXT,
 claim_display_name TEXT,
 claim_device_display_name TEXT,
 approved_at TEXT,
 approval_commit_id TEXT,
 approved_identity_id TEXT,
 CHECK (expires_at > created_at),
 CHECK ((intended_email IS NOT NULL) = (state IN (''invited'', ''claimed''))),
 CHECK ((token_ciphertext IS NOT NULL) = (state IN (''invited'', ''claimed''))),
 CHECK ((token_key_id IS NOT NULL) = (token_ciphertext IS NOT NULL)),
 CHECK ((cancelled_at IS NOT NULL) = (state = ''cancelled'')),
 CHECK (state = ''cancelled'' OR (claimed_at IS NOT NULL) = (state IN (''claimed'', ''approved''))),
 CHECK ((claim_issuer IS NOT NULL) = (state = ''claimed'')),
 CHECK ((claim_subject IS NOT NULL) = (state = ''claimed'')),
 CHECK ((claim_email IS NOT NULL) = (state = ''claimed'')),
 CHECK ((claim_auth_config_revision IS NOT NULL) = (state = ''claimed'')),
 CHECK ((claim_device_id IS NOT NULL) = (state = ''claimed'')),
 CHECK ((claim_public_key IS NOT NULL) = (state = ''claimed'')),
 CHECK ((claim_key_fingerprint IS NOT NULL) = (state = ''claimed'')),
 CHECK (claim_identity_id IS NULL OR (state = ''claimed'' AND claimed_at IS NOT NULL)),
 CHECK (claim_display_name IS NULL OR (state = ''claimed'' AND claimed_at IS NOT NULL)),
 CHECK (claim_device_display_name IS NULL OR (state = ''claimed'' AND claimed_at IS NOT NULL)),
 CHECK ((approved_at IS NOT NULL) = (state = ''approved'')),
 CHECK ((approval_commit_id IS NOT NULL) = (state = ''approved'')),
 CHECK ((approved_identity_id IS NOT NULL) = (state = ''approved''))
) STRICT'),
('index', 'coordinator_person_invitations_by_destination', 'CREATE INDEX coordinator_person_invitations_by_destination
 ON coordinator_person_invitations (group_id, destination_kind, destination_id, state)'),
('trigger', 'coordinator_person_invitations_starts_invited', 'CREATE TRIGGER coordinator_person_invitations_starts_invited
BEFORE INSERT ON coordinator_person_invitations
WHEN NEW.state IS NOT ''invited'' OR EXISTS (SELECT 1 FROM coordinator_person_invitations
 WHERE rowid = NEW.rowid OR invitation_id = NEW.invitation_id OR token_digest = NEW.token_digest)
BEGIN
 SELECT RAISE(ABORT, ''person_invitation_immutable'');
END'),
('trigger', 'coordinator_person_invitations_rowid', 'CREATE TRIGGER coordinator_person_invitations_rowid
AFTER INSERT ON coordinator_person_invitations
WHEN NEW.rowid < 1
BEGIN
 SELECT RAISE(ABORT, ''person_invitation_immutable'');
END'),
('trigger', 'coordinator_person_invitations_forward_only', 'CREATE TRIGGER coordinator_person_invitations_forward_only
BEFORE UPDATE ON coordinator_person_invitations
WHEN NOT ((OLD.state = ''invited'' AND NEW.state IN (''claimed'', ''cancelled''))
  OR (OLD.state = ''claimed'' AND NEW.state IN (''approved'', ''cancelled'')))
 OR NEW.rowid IS NOT OLD.rowid
 OR NEW.invitation_id IS NOT OLD.invitation_id
 OR NEW.version IS NOT OLD.version
 OR NEW.group_id IS NOT OLD.group_id
 OR NEW.destination_kind IS NOT OLD.destination_kind
 OR NEW.destination_id IS NOT OLD.destination_id
 OR NEW.coordinator_id IS NOT OLD.coordinator_id
 OR NEW.token_digest IS NOT OLD.token_digest
 OR NEW.issued_after_removal_seq IS NOT OLD.issued_after_removal_seq
 OR NEW.issued_after_membership_event_id IS NOT OLD.issued_after_membership_event_id
 OR NEW.issued_destination_revision IS NOT OLD.issued_destination_revision
 OR NEW.created_at IS NOT OLD.created_at
 OR NEW.expires_at IS NOT OLD.expires_at
 OR (NEW.state = ''claimed'' AND (NEW.intended_email IS NOT OLD.intended_email
 OR NEW.token_ciphertext IS NOT OLD.token_ciphertext
 OR NEW.token_key_id IS NOT OLD.token_key_id))
 OR (NEW.state <> ''claimed'' AND (NEW.claimed_at IS NOT OLD.claimed_at
  OR NEW.intended_email IS NOT NULL
  OR NEW.token_ciphertext IS NOT NULL
  OR NEW.token_key_id IS NOT NULL
  OR NEW.claim_issuer IS NOT NULL
  OR NEW.claim_subject IS NOT NULL
  OR NEW.claim_email IS NOT NULL
  OR NEW.claim_auth_config_revision IS NOT NULL
  OR NEW.claim_device_id IS NOT NULL
  OR NEW.claim_public_key IS NOT NULL
  OR NEW.claim_key_fingerprint IS NOT NULL
  OR NEW.claim_identity_id IS NOT NULL
  OR NEW.claim_display_name IS NOT NULL
  OR NEW.claim_device_display_name IS NOT NULL))
BEGIN
 SELECT RAISE(ABORT, ''person_invitation_immutable'');
END'),
('trigger', 'coordinator_person_invitations_no_delete', 'CREATE TRIGGER coordinator_person_invitations_no_delete
BEFORE DELETE ON coordinator_person_invitations
BEGIN
 SELECT RAISE(ABORT, ''person_invitation_immutable'');
END'),
('table', 'coordinator_person_invitation_sign_ins', 'CREATE TABLE coordinator_person_invitation_sign_ins (
 sign_in_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(sign_in_id)) > 0 AND length(sign_in_id) <= 128 AND instr(sign_in_id, char(0)) = 0),
 invitation_id TEXT NOT NULL REFERENCES coordinator_person_invitations(invitation_id),
 device_id TEXT NOT NULL CHECK (length(trim(device_id)) > 0 AND length(device_id) <= 256 AND instr(device_id, char(0)) = 0),
 public_key TEXT NOT NULL,
 key_fingerprint TEXT NOT NULL CHECK (length(key_fingerprint) = 64 AND key_fingerprint NOT GLOB ''*[^a-f0-9]*'' AND instr(key_fingerprint, char(0)) = 0),
 device_display_name TEXT,
 browser_start_hash TEXT NOT NULL UNIQUE CHECK (length(browser_start_hash) = 64 AND browser_start_hash NOT GLOB ''*[^a-f0-9]*'' AND instr(browser_start_hash, char(0)) = 0),
 state TEXT NOT NULL CHECK (state IN (''started'', ''pending'', ''consumed'', ''expired'')),
 state_hash TEXT UNIQUE CHECK (length(state_hash) = 64 AND state_hash NOT GLOB ''*[^a-f0-9]*'' AND instr(state_hash, char(0)) = 0),
 binder_hash TEXT UNIQUE CHECK (length(binder_hash) = 64 AND binder_hash NOT GLOB ''*[^a-f0-9]*'' AND instr(binder_hash, char(0)) = 0),
 issuer TEXT NOT NULL,
 auth_config_revision TEXT NOT NULL CHECK (length(auth_config_revision) = 64 AND auth_config_revision NOT GLOB ''*[^a-f0-9]*'' AND instr(auth_config_revision, char(0)) = 0),
 redirect_uri TEXT NOT NULL,
 nonce TEXT,
 pkce_verifier TEXT,
 created_at_ms INTEGER NOT NULL,
 expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > created_at_ms),
 CHECK ((state_hash IS NOT NULL) = (state = ''pending'')),
 CHECK ((binder_hash IS NOT NULL) = (state = ''pending'')),
 CHECK ((nonce IS NOT NULL) = (state = ''pending'')),
 CHECK ((pkce_verifier IS NOT NULL) = (state = ''pending''))
) STRICT'),
('index', 'coordinator_person_invitation_sign_ins_by_invitation', 'CREATE INDEX coordinator_person_invitation_sign_ins_by_invitation
 ON coordinator_person_invitation_sign_ins (invitation_id, expires_at_ms)'),
('index', 'coordinator_person_invitation_sign_ins_by_expiry', 'CREATE INDEX coordinator_person_invitation_sign_ins_by_expiry
 ON coordinator_person_invitation_sign_ins (expires_at_ms)'),
('trigger', 'coordinator_person_invitations_ends_sign_ins', 'CREATE TRIGGER coordinator_person_invitations_ends_sign_ins
AFTER UPDATE ON coordinator_person_invitations
WHEN NEW.state IN (''cancelled'', ''approved'')
BEGIN
 DELETE FROM coordinator_person_invitation_sign_ins WHERE invitation_id = NEW.invitation_id;
END'),
('trigger', 'coordinator_person_invitation_sign_ins_needs_pending', 'CREATE TRIGGER coordinator_person_invitation_sign_ins_needs_pending
BEFORE INSERT ON coordinator_person_invitation_sign_ins
WHEN NOT EXISTS (SELECT 1 FROM coordinator_person_invitations
 WHERE invitation_id = NEW.invitation_id AND state IN (''invited'', ''claimed'')
  AND length(expires_at) = 24 AND instr(expires_at, char(0)) = 0
  AND strftime(''%Y-%m-%dT%H:%M:%fZ'', expires_at, ''+0 seconds'') IS expires_at
  AND CAST(strftime(''%s'', expires_at) AS INTEGER) * 1000 + CAST(substr(expires_at, 21, 3) AS INTEGER)
   > NEW.created_at_ms)
BEGIN
 SELECT RAISE(ABORT, ''person_invitation_sign_in_unavailable'');
END'),
('trigger', 'coordinator_person_invitation_sign_ins_keeps_parent', 'CREATE TRIGGER coordinator_person_invitation_sign_ins_keeps_parent
BEFORE UPDATE ON coordinator_person_invitation_sign_ins
WHEN NEW.invitation_id IS NOT OLD.invitation_id
BEGIN
 SELECT RAISE(ABORT, ''person_invitation_immutable'');
END'),
('trigger', 'coordinator_person_invitation_sign_ins_purges_expired', 'CREATE TRIGGER coordinator_person_invitation_sign_ins_purges_expired
AFTER INSERT ON coordinator_person_invitation_sign_ins
BEGIN
 DELETE FROM coordinator_person_invitation_sign_ins WHERE expires_at_ms <= NEW.created_at_ms;
END'))) THEN 1
 ELSE json('person_invitation_schema_conflict') END AS installed;
