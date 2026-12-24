SELECT pg_temp.mirror_scrub('public', 'account', jsonb_build_object(
  'ref_code', pg_temp.mirror_keyed('public', 'account', 'ref_code'),
  'device',   pg_temp.mirror_keyed('public', 'account', 'device'),
  'contact',  pg_temp.mirror_keyed('public', 'account', 'contact')));
SELECT pg_temp.mirror_scrub('public', 'invite', jsonb_build_object(
  'ref_code', pg_temp.mirror_keyed('public', 'invite', 'ref_code')));
