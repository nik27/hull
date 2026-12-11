"""Follows a hull run and prints its spend, using only hull's JSON stream.

    hull run "<task>" --json | python3 examples/follow.py

Exit codes: 0 the run ended, 1 the stream closed without an `end` (the run's state is
unknown: ask `hull show <id> --json`), 3 a line it cannot read, such as an unknown schema.
"""

import json
import sys

SCHEMA = 1


def money(usd):
    return "not metered" if usd is None else f"${usd:.2f}"


def follow(lines, out, err):
    for text in lines:
        if not text.strip():
            continue
        try:
            line = json.loads(text)
        except ValueError:
            err.write("follow: hull printed a line that is not JSON\n")
            return 3
        if not isinstance(line, dict) or line.get("schema") != SCHEMA:
            schema = line.get("schema") if isinstance(line, dict) else None
            err.write(f"follow: hull printed schema {schema}; this script reads schema {SCHEMA}\n")
            return 3
        if line.get("type") == "spend":
            out.write(f"spent {money(line['spentUsd'])}\n")
        elif line.get("type") == "end":
            run = line["run"]
            how = ": ".join(part for part in (run["outcome"], run["reason"]) if part is not None)
            out.write(f"{how} · spent {money(run['spentUsd'])}\n")
            return 0
    err.write("follow: the stream closed without an end; the run's state is unknown\n")
    return 1


if __name__ == "__main__":
    sys.exit(follow(sys.stdin, sys.stdout, sys.stderr))
