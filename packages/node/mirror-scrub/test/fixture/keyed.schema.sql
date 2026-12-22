-- Two columns of one kind, a uuid kind and an email kind.
CREATE TABLE account (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref_code varchar(64),
  device uuid,
  contact text
);
CREATE TABLE invite (
  account_group int NOT NULL,
  seq int NOT NULL,
  ref_code text,
  PRIMARY KEY (account_group, seq)
);
