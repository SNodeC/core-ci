"""Generate C++ row values and column bindings for the scheduler DDL dialect."""
import re
import sys
from pathlib import Path

IDENT = r"[a-z][a-z_0-9]*"
NAMES = rf"{IDENT}(?:,{IDENT})*"
TYPES = r"BIGINT UNSIGNED|BIGINT|INT UNSIGNED|INT|BOOLEAN|TEXT|LONGTEXT|JSON|(?:VAR)?CHAR\([1-9][0-9]*\)|ENUM\('(?:[a-z]+(?: [a-z]+)*)?'(?:,'[a-z]+(?: [a-z]+)*')*\)"
ATTRS = (rf"(?: CHARACTER SET utf8mb4 COLLATE utf8mb4_bin)?(?: AUTO_INCREMENT)?"
         rf"(?: PRIMARY KEY| NOT NULL)?(?: UNIQUE)?(?: DEFAULT (?:[01]|FALSE|''|\(UUID\(\)\)))?"
         rf"(?: REFERENCES {IDENT}\({IDENT}\))?(?: CHECK \(next_revision > 0\))?")
ROWS = {
    "rebuild_setting_changes": "RebuildSettingChange",
    "disabled_rebuilds": "DisabledRebuild", "wave_changes": "WaveChange",
    "control": "Control", "dispatch_changes": "DispatchChange", "repositories": "Repository", "packages": "Package", "targets": "Target",
    "attempt_parents": "AttemptParent", "item_pending_parents": "PendingParent", "pass_events": "PassEvent",
    "item_state_change_parents": "StateParent", "prerequisite_selection_parents": "SelectionParent",
    "releases": "Release", "passes": "Pass", "documents": "Document", "attempts": "Attempt",
    "state_acknowledgements": "StateAcknowledgement", "wave_events": "WaveEvent",
    "wave_event_targets": "WaveTarget", "wave_event_registrations": "WaveRegistration",
    "writer_state_changes": "WriterStateChange", "prerequisite_selections": "Selection",
    "item_state_changes": "ItemStateChange", "availability_changes": "AvailabilityChange", "attempt_actions": "AttemptAction", "attempt_timings": "Timing", "artifact_splits": "Artifact", "revision_seeds": "Seed", "items": "Item",
    "requests": "Request", "publications": "Publication", "rollback_points": "Point", "restores": "Restore",
    "edges": "Edge", "outputs": "Output", "frozen_bindings": "Binding", "inventory": "Inventory", "publication_items": "PlanItem",
    "publication_retirements": "Retirement", "retention_marks": "Mark", "rollback_members": "Member",
}
ENUMS = {"requested_action": "RequestedAction", "dispatch": "WaveDispatch", "result": "PublicationItemResult", "action": "Action","state": "ItemState", "disposition": "Disposition", "dispatch_state": "Dispatch", "run_state": "RunState", "kind": "Kind", "outcome": "Outcome"}
CPP = {"BIGINT UNSIGNED": "std::uint64_t", "BIGINT": "std::int64_t", "INT UNSIGNED": "std::uint32_t", "INT": "std::int32_t",
       "TEXT": "std::string", "LONGTEXT": "std::string", "BOOLEAN": "bool", "JSON": "nlohmann::json"}


def generate(sql):
    result = ["#pragma once", "#include <cstdint>", "#include <nlohmann/json.hpp>", "#include <optional>", "#include <string>",
              "#include <string_view>", "#include <tuple>", "namespace coreci {", "template<class E> struct Labels;"]
    statements = sql.strip().split(";")
    if statements.pop():
        raise ValueError("missing final semicolon")
    deferred = rf"ALTER TABLE {IDENT} ADD FOREIGN KEY IF NOT EXISTS {IDENT} \({IDENT}\) REFERENCES {IDENT}\({IDENT}\)"
    shape, indexes, checks = [], [], []
    references = re.findall(r"ALTER TABLE (\w+) ADD FOREIGN KEY IF NOT EXISTS \w+ \((\w+)\) REFERENCES (\w+)\((\w+)\)", sql)
    for statement in (s for s in statements if not re.fullmatch(deferred, " ".join(s.split()))):
        table = re.fullmatch(rf"CREATE TABLE IF NOT EXISTS ({IDENT}) \((.*)\) ENGINE=InnoDB", " ".join(statement.split()))
        if not table:
            raise ValueError(f"unsupported CREATE TABLE: {statement}")
        name, definitions = table.groups()
        columns, fields, primary, bindings = [], [], [], []
        # Consume complete clauses; commas inside index lists and ENUMs are part of the clause.
        while definitions:
            definitions = definitions.lstrip()
            clause = re.match(r"((?:[^(),]|\((?:[^()]|\(\))*\))+?)(?:,|$)", definitions)
            if not clause:
                raise ValueError(f"unsupported SQL in {name}: {definitions}")
            definition = clause[1].strip()
            definitions = definitions[clause.end():]
            key = re.fullmatch(rf"(INDEX|UNIQUE|PRIMARY KEY) \(({NAMES})\)", definition)
            if key:
                if key[1] != "INDEX":
                    indexes.append((name, key[1], key[2]))
                if key[1] == "PRIMARY KEY":
                    primary = key[2].split(",")
            else:
                col = re.fullmatch(rf"({IDENT}) ({TYPES})({ATTRS})", definition)
                if not col:
                    raise ValueError(f"unsupported declaration in {name}: {definition}")
                field, kind, attrs = col.groups()
                if "PRIMARY KEY" in attrs:
                    primary.append(field)
                    indexes.append((name, "PRIMARY KEY", field))
                if " UNIQUE" in attrs:
                    indexes.append((name, "UNIQUE", field))
                ref = re.search(r" REFERENCES (\w+)\((\w+)\)", attrs)
                if ref:
                    references.append((name, field, *ref.groups()))

                if kind == "JSON":
                    checks.append((name, f"json_valid({field})"))
                if " CHECK " in attrs:
                    checks.append((name, attrs.split(" CHECK (")[1][:-1].replace(" ", "")))

                if field != "verification_only":
                    nullable = "NO" if "NOT NULL" in attrs or field in primary else "YES"
                    default = attrs.split(" DEFAULT ")[1].split()[0] if " DEFAULT " in attrs else "-"
                    default = {"FALSE": "0", "(UUID())": "uuid()"}.get(default, default)
                    native = {"JSON": "longtext", "BOOLEAN": "tinyint(1)"}.get(kind, kind.lower())
                    if name == "items" and field == "state":
                        native = "state"  # The ordered migration checks both exact enum forms.
                    shape.append((name, field, native, nullable, default, "auto_increment" if "AUTO_INCREMENT" in attrs else ""))

                if kind.startswith("ENUM"):
                    cpp = ROWS[name] + "Status" if field == "status" else ENUMS[field]
                    if name == "wave_events" and field == "kind":
                        cpp = "WaveKind"
                    labels = re.findall(r"'([^']*)'", kind)
                    result += [f"enum class {cpp} {{ {', '.join(x.title().replace(' ', '') or 'None' for x in labels)} }};",
                               f"template<> struct Labels<{cpp}> {{ static constexpr std::string_view values[] = "
                               + "{" + ", ".join(f'\"{x}\"' for x in labels) + "}; };"]
                else:
                    cpp = "std::string" if "CHAR" in kind else CPP[kind]
                if "NOT NULL" not in attrs and field not in primary:
                    cpp = f"std::optional<{cpp}>"
                fields.append(f"    {cpp} {field}{{{'1' if 'DEFAULT 1' in attrs else ''}}};")
                bindings.append(f'        visit({len(columns)}, "{field}", &{ROWS[name]}::{field});')
                columns.append(field)
        if len(columns) > 64 or not primary or primary != columns[:len(primary)]:
            raise ValueError(f"unsupported primary key in {name}")
        if name == "edges":
            if columns != ["consumer_id", "producer_id"] or primary != columns:
                raise ValueError("edges must contain only the two node ids")
            result.append(f'inline constexpr char edgeProjection[] = "{",".join(columns)}";')
        keys = ", ".join(primary)
        if len(primary) > 1:
            keys = ("std::pair" if len(primary) == 2 else "std::tuple") + "{" + keys + "}"
        row = ROWS[name]
        result += [f"struct {row} {{", f"    using Row = {row};", *fields, f'    static constexpr char table[] = "{name}";',
                   f"    static constexpr unsigned keySize = {len(primary)};", f"    auto key() const {{ return {keys}; }}",
                   f"    bool operator==(const {row}&) const = default;", "    static void bind(auto visit) {", *bindings, "    }", "};"]

    # Keep migration checks bound to the same parsed definitions as the reader.
    references = [(*fields, "RESTRICT", "RESTRICT") for fields in references]
    for relation, tuples in (("Columns", shape), ("Keys", indexes), ("References", references), ("Checks", checks)):
        tuples = list(dict.fromkeys(tuples))
        literals = ["(" + ",".join("'" + part.replace("'", "''") + "'" for part in row) + ")" for row in tuples]
        result += [f"inline constexpr unsigned expected{relation} = {len(tuples)};",
                   f'inline constexpr char schema{relation}[] = R"sql(' + ",\n".join(literals) + ')sql";']

    return "\n".join([*result, "}", ""])


if __name__ == "__main__":
    output = Path(sys.argv[2])
    header = generate(Path(sys.argv[1]).read_text())
    if not output.exists() or output.read_text() != header:
        output.write_text(header)
