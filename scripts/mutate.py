"""Mutation tester: plants one small bug at a time in chosen lines, and checks whether the tests notice.

Run INSIDE the target repo, with the target repo's Python:
    python mutate.py --source src/pkg/mod.py --lines "548, 554-559" --test tests/test_x.py --max 12
    python mutate.py --source src/pkg/mod.py --lines "1-40" --exclude "12, 30" --test tests --max 8
    python mutate.py --source src/pkg/mod.py --lines "1-40" --ids "57:0,81:1" --test tests/test_new.py
Prints one JSON line at the end:
    {"candidates": ..., "tested": ..., "killed": ..., "survived": [...], "survived_ids": [...]}

A candidate's id is "<node number>:<position>": the node's place in ast.walk() order (identical every time the
same source is parsed) and the operator's position inside it. Ids stay valid while the source file is unchanged,
so a bug that survived one run can be planted again, exactly, in a later run.
"""
import argparse
import ast
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

# Each operator is swapped for one that means something different. If a test still passes
# after the swap, it never really checked that part of the logic.
SWAPS = {
    ast.Eq: ast.NotEq, ast.NotEq: ast.Eq,
    ast.Lt: ast.GtE, ast.GtE: ast.Lt, ast.Gt: ast.LtE, ast.LtE: ast.Gt,
    ast.In: ast.NotIn, ast.NotIn: ast.In,
    ast.Is: ast.IsNot, ast.IsNot: ast.Is,
    ast.Add: ast.Sub, ast.Sub: ast.Add,
    ast.Mult: ast.Div, ast.Div: ast.Mult,
    ast.And: ast.Or, ast.Or: ast.And,
}


def parse_lines(text):
    """'548, 554-556' -> {548, 554, 555, 556}"""
    lines = set()
    for part in (text or "").split(","):
        part = part.strip()
        if "-" in part:
            start, end = part.split("-")
            lines.update(range(int(start), int(end) + 1))
        elif part:
            lines.add(int(part))
    return lines


def describe_swap(line, op):
    """Text for the report, e.g. 'line 556: Eq -> NotEq'."""
    return f"line {line}: {type(op).__name__} -> {SWAPS[type(op)].__name__}"


def candidates_for(number, node, line):
    """Every bug that can be planted in ONE node of the code tree (often none)."""
    if isinstance(node, ast.Compare):
        return [(number, position, describe_swap(line, op)) for position, op in enumerate(node.ops) if type(op) in SWAPS]
    if isinstance(node, (ast.BinOp, ast.BoolOp)) and type(node.op) in SWAPS:
        return [(number, 0, describe_swap(line, node.op))]
    if isinstance(node, ast.Constant) and isinstance(node.value, bool):
        return [(number, 0, f"line {line}: {node.value} -> {not node.value}")]
    if isinstance(node, ast.Return) and node.value is not None:
        return [(number, 0, f"line {line}: return value -> None")]
    return []


def statement_lines(tree):
    """Maps every node (by its ast.walk() number) to the first line of the statement that contains it."""
    owner = {}
    numbers = {id(node): number for number, node in enumerate(ast.walk(tree))}

    def visit(node, statement_line):
        if isinstance(node, ast.stmt):
            statement_line = node.lineno
        owner[numbers[id(node)]] = statement_line
        for child in ast.iter_child_nodes(node):
            visit(child, statement_line)

    visit(tree, None)
    return owner


def find_candidates(tree, lines, exclude=frozenset()):
    """Every place on the chosen lines where one small bug can be planted.

    A candidate is (node number, position, description). Nodes inside a statement that starts on an
    excluded line are skipped: those statements never run in the tests, so a bug there proves nothing.
    """
    owner = statement_lines(tree) if exclude else {}
    found = []
    for number, node in enumerate(ast.walk(tree)):
        line = getattr(node, "lineno", None)
        if line in lines and owner.get(number) not in exclude:
            found.extend(candidates_for(number, node, line))
    return found


def make_mutant(source, number, position):
    """A copy of the source code with exactly one bug planted."""
    tree = ast.parse(source)
    node = list(ast.walk(tree))[number]
    if isinstance(node, ast.Compare):
        node.ops[position] = SWAPS[type(node.ops[position])]()
    elif isinstance(node, (ast.BinOp, ast.BoolOp)):
        node.op = SWAPS[type(node.op)]()
    elif isinstance(node, ast.Constant):
        node.value = not node.value
    elif isinstance(node, ast.Return):
        node.value = ast.Constant(value=None)
    return ast.unparse(ast.fix_missing_locations(tree))


def spread(items, limit):
    """Pick up to `limit` items spread evenly across the list. Deterministic: same input, same picks."""
    if len(items) <= limit:
        return items
    step = len(items) / limit
    return [items[int(i * step)] for i in range(limit)]


def candidate_id(candidate):
    number, position, _ = candidate
    return f"{number}:{position}"


def clear_bytecode(path):
    """Delete Python's cached compiled copy of the file, so the tests always load the mutant we just wrote."""
    cache_dir = path.parent / "__pycache__"
    for cached in cache_dir.glob(f"{path.stem}.*.pyc"):
        cached.unlink(missing_ok=True)


def tests_fail(test_target, timeout):
    """True if the tests fail, meaning the planted bug was caught."""
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
    try:
        result = subprocess.run(
            [sys.executable, "-m", "pytest", "-x", "-q", "-p", "no:cacheprovider", test_target],
            capture_output=True, timeout=timeout, env=env,
        )
    except subprocess.TimeoutExpired:
        return True  # a bug that makes the tests hang is also a bug they noticed
    return result.returncode != 0


def safe_path(raw, required_folder, allow_folder=False):
    """Turn a command-line path into a safe absolute path, or stop.

    The path must point INSIDE the repo's `required_folder` (src or tests): to an existing .py file, or,
    with allow_folder, to that folder or a folder in it. This blocks path traversal ("../../x.py") and
    anything pytest could mistake for an option ("-p something"): only a resolved absolute path is used.
    """
    root = Path.cwd().resolve()
    path = (root / raw).resolve()
    if not path.is_relative_to(root / required_folder):
        sys.exit(f"Refusing {raw!r}: it is not inside {required_folder}/")
    if allow_folder and path.is_dir():
        return path
    if path.suffix != ".py" or not path.is_file():
        sys.exit(f"Refusing {raw!r}: not an existing .py file")
    return path


def choose(candidates, ids, limit):
    """The candidates to test: exactly the requested ids, or an even spread of at most `limit`."""
    if ids:
        wanted = set(ids)
        return [candidate for candidate in candidates if candidate_id(candidate) in wanted]
    return spread(candidates, limit)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", required=True)
    parser.add_argument("--lines", required=True)
    parser.add_argument("--test", required=True, help="a test file, or a folder of tests (for hunting)")
    parser.add_argument("--exclude", default="", help="statement lines that never run (skip bugs in them)")
    parser.add_argument("--ids", default="", help="plant exactly these candidates, e.g. '57:0,81:1'")
    parser.add_argument("--max", type=int, default=12)
    parser.add_argument("--timeout", type=int, default=120, help="seconds per planted bug; a run that hangs counts as caught")
    parser.add_argument("--deadline", type=float, default=0, help="unix time after which no new bug is planted")
    args = parser.parse_args()
    # Turn "please stop" (SIGTERM, e.g. a timeout in the caller) into a normal exit, so the finally block below
    # still puts the real code back.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))

    path = safe_path(args.source, "src")
    test_target = str(safe_path(args.test, "tests", allow_folder=True))
    ids = [part.strip() for part in args.ids.split(",") if part.strip()]
    with open(path, encoding="utf-8", newline="") as handle:  # newline="" keeps the file's exact line endings
        original = handle.read()

    candidates = find_candidates(ast.parse(original), parse_lines(args.lines), frozenset(parse_lines(args.exclude)))
    chosen = choose(candidates, ids, args.max)
    killed, survived, survived_ids, tested = 0, [], [], 0
    try:
        for candidate in chosen:
            remaining = args.deadline - time.time() if args.deadline else args.timeout
            if args.deadline and remaining < 5:
                break  # out of time: report only the bugs actually tried
            number, position, description = candidate
            with open(path, "w", encoding="utf-8", newline="") as handle:
                handle.write(make_mutant(original, number, position))
            clear_bytecode(path)
            tested += 1
            if tests_fail(test_target, max(1, min(args.timeout, remaining))):
                killed += 1
            else:
                survived.append(description)
                survived_ids.append(candidate_id(candidate))
    finally:
        # ALWAYS put the real code back, even if something crashes mid-way.
        # (If the power dies here, the Skeptic's "git checkout --force" restores it on the next run.)
        with open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(original)
        clear_bytecode(path)

    print(json.dumps({
        "candidates": len(candidates), "tested": tested, "killed": killed,
        "survived": survived, "survived_ids": survived_ids,
    }))


if __name__ == "__main__":
    main()
