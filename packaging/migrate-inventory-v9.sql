-- Offline, single-writer migration. Match StateSql.cpp's character count.
START TRANSACTION;
INSERT INTO coreci_records (section, record_key, payload)
SELECT 'entries', CAST(seq AS CHAR),
       JSON_QUOTE(SUBSTRING(old.payload, 1 + seq * 262144, 262144))
FROM coreci_records AS old
JOIN seq_0_to_16383 ON seq * 262144 < CHAR_LENGTH(old.payload)
WHERE old.section = 'entries' AND old.record_key = '' AND JSON_LENGTH(old.payload) > 0
  AND (SELECT version FROM coreci_schema) = 9;
DELETE FROM coreci_records WHERE section = 'entries' AND record_key = ''
  AND (SELECT version FROM coreci_schema) = 9;
UPDATE coreci_schema SET version = 10 WHERE version = 9;
COMMIT;
