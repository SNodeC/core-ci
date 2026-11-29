-- Offline, single-writer migration. Match StateSql.cpp's character count.
START TRANSACTION;
SET @attempt_chunks = (SELECT CEIL(COALESCE(MAX(OCTET_LENGTH(payload)), 0) / 262144)
  FROM coreci_records WHERE section = 'attempts' AND (SELECT version FROM coreci_schema) = 10);
INSERT INTO coreci_records (section, record_key, payload)
SELECT 'attempts', CONCAT(old.record_key, '/', seq),
       JSON_QUOTE(SUBSTRING(old.payload, 1 + seq * 262144, 262144))
FROM coreci_records AS old
JOIN seq_0_to_16383 ON seq < @attempt_chunks AND seq * 262144 < CHAR_LENGTH(old.payload)
WHERE old.section = 'attempts'
  AND (SELECT version FROM coreci_schema) = 10;
DELETE FROM coreci_records WHERE section = 'attempts' AND record_key NOT LIKE '%/%/%'
  AND (SELECT version FROM coreci_schema) = 10;
UPDATE coreci_schema SET version = 11 WHERE version = 10;
COMMIT;
