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
