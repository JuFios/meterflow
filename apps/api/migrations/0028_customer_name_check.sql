-- Customer names: 1 to 200 characters and no control characters (U+0001-U+001F, U+007F-U+009F; text cannot hold
-- U+0000), the rule the API checks, now held for every writer. char_length counts code points while the API counts
-- UTF-16 code units, so the API is never looser than this check.
-- NOT VALID: names written before this rule (the starter accepted any name) are kept as they are and not checked,
-- but every inserted or updated row is, so a future update of such a customer has to fix its name first. The table
-- is not scanned, so its lock is held only briefly.
ALTER TABLE customers
  ADD CONSTRAINT customers_name_check
  CHECK (char_length(name) BETWEEN 1 AND 200 AND name !~ '[\x01-\x1f\x7f-\x9f]') NOT VALID;
