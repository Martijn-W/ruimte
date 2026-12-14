-- Older accounts can share a key. Registration checks for a different account on every write.
CREATE INDEX machine_public_key ON machine (public_key, account_id);
