"""Check the SQL dialect and type bindings without starting a database."""
from pathlib import Path
import runpy

root = Path(__file__).resolve().parents[1] / "adapters/mariadb"
generate = runpy.run_path(root / "rows.py")["generate"]
sql = (root / "Schema.sql").read_text()
header = generate(sql)
for field in ("std::uint64_t id", "std::string reason", "std::optional<std::string> identity",
              "std::string body", "std::optional<Outcome> outcome", "std::optional<std::string> report_digest", "enum class RunState",
              "Disposition disposition", "PublicationStatus status", "RestoreStatus status"):
    assert field in header, field
for original, change in (("ci_tree CHAR(40)", "ci_tree BINARY(20)"),
                         ("INDEX (name)", "FULLTEXT INDEX (name)"),
                         ("DEFAULT FALSE", "DEFAULT (NOW())"),
                         ("ENGINE=InnoDB;", "ENGINE=MyISAM;"),
                         ("PRIMARY KEY (consumer_id,producer_id)", "version TEXT, PRIMARY KEY (consumer_id,producer_id)")):
    try:
        generate(sql.replace(original, change, 1))
    except ValueError:
        pass
    else:
        raise AssertionError(change)

without_guard = generate(sql.replace(" CHECK (next_revision > 0)", ""))
assert without_guard != header
assert "('revision_seeds','next_revision>0')" in header
assert "('publication_items','attempt_id','attempts','id','RESTRICT','RESTRICT')" in header

# Compare normalized definitions, including the order of update and delete rules.
guard = "CHECK (next_revision > 0)"
inline = "REFERENCES repositories(id)"
deferred = next(s.strip() for s in sql.split(";") if s.strip().startswith("ALTER TABLE wave_events"))
for spelling in ("cHeCk( `NEXT_REVISION` > 0 )", "CHECK(next_revision>0)", "check ( NEXT_REVISION    >0)"):
    assert generate(sql.replace(guard, spelling)) == header
for suffix in (" ON DELETE NO ACTION", " on update restrict on DELETE no   action"):
    assert generate(sql.replace(inline, "references `repositories` (`id`)" + suffix, 1)) == header
    assert generate(sql.replace(deferred, deferred + suffix)) == header

changed = generate(sql.replace(inline, inline + " ON DELETE SET NULL ON UPDATE CASCADE", 1))
assert "('packages','repository_id','repositories','id','CASCADE','SET NULL')" in changed
changed = generate(sql.replace(deferred, deferred + " on delete cascade"))
assert "('wave_events','repeated_attempt_id','attempts','id','RESTRICT','CASCADE')" in changed
duplicate = deferred.replace("fk_wave_repeated_attempt", "another_name")
assert generate(sql + duplicate + " ON UPDATE NO ACTION;") == header
assert generate(sql + duplicate + " ON UPDATE CASCADE;") != header

pair = "ALTER TABLE edges ADD FOREIGN KEY IF NOT EXISTS paired (consumer_id, producer_id) REFERENCES edges(consumer_id,producer_id);"
assert "('edges','consumer_id,producer_id','edges','consumer_id,producer_id','RESTRICT','RESTRICT')" in generate(sql + pair)
reverse = pair.replace("edges(consumer_id,producer_id)", "edges(producer_id,consumer_id)")
assert generate(sql + pair) != generate(sql + reverse)
for clause, invalid in ((guard, "CHECK (next_revision >= 0)"), (guard, "CHECK (next_revision > 0 OR TRUE)"),
                        (guard, "CHECK ('next_revision' > 0)"), (guard, "CHECK (`next_revision > 0)"),
                        (inline, inline + " ON UPDATE SOMETHING"), (inline, inline + " ON UPDATE NO ACTION ON UPDATE RESTRICT"),
                        (deferred, deferred + " ON DELETE SET DEFAULT"), (deferred, deferred + " MATCH FULL"),
                        (deferred, deferred.replace("attempts(id)", "attempts(id,number)"))):
    try:
        generate(sql.replace(clause, invalid, 1))
    except ValueError:
        pass
    else:
        raise AssertionError(invalid)
