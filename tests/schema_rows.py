"""Verify the generated C++ bindings for the complete production schema."""
from schema_dialect import check_dialect, generate, root

sql = (root / "Schema.sql").read_text()
header = check_dialect(sql)
for field in ("std::uint64_t id", "std::string reason", "std::optional<std::string> identity",
              "std::string body", "std::optional<Outcome> outcome", "std::optional<std::string> report_digest", "enum class RunState",
              "Disposition disposition", "PublicationStatus status", "RestoreStatus status"):
    assert field in header, field
assert "('revision_seeds','next_revision>0')" in header
assert "('publication_items','attempt_id','attempts','id','RESTRICT','RESTRICT')" in header

inline = "REFERENCES repositories(id)"
deferred = next(s.strip() for s in sql.split(";") if s.strip().startswith("ALTER TABLE wave_events"))
changed = generate(sql.replace(inline, inline + " ON DELETE SET NULL ON UPDATE CASCADE", 1))
assert "('packages','repository_id','repositories','id','CASCADE','SET NULL')" in changed
changed = generate(sql.replace(deferred, deferred + " on delete cascade"))
assert "('wave_events','repeated_attempt_id','attempts','id','RESTRICT','CASCADE')" in changed
pair = "ALTER TABLE edges ADD FOREIGN KEY IF NOT EXISTS paired (consumer_id, producer_id) REFERENCES edges(consumer_id,producer_id);"
assert "('edges','consumer_id,producer_id','edges','consumer_id,producer_id','RESTRICT','RESTRICT')" in generate(sql + pair)
