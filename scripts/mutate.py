"""Mutation tester: plants one small bug at a time in chosen lines, and checks whether a test file notices.

Run INSIDE the target repo, with the target repo's Python:
    python mutate.py --source src/textblob/en/inflect.py --lines "548, 554-559" --test tests/test_x.py --max 12
Prints one JSON line at the end: {"candidates": ..., "tested": ..., "killed": ..., "survived": [...]}
"""
import argparse
import ast
import json
import os
import subprocess
import sys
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
    for part in text.split(","):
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


def find_candidates(tree, lines):
    """Every place on the chosen lines where one small bug can be planted.

    A candidate is (node number, position, description). The node number is the node's place in
    ast.walk() order, which is identical every time the same source is parsed, so we can find it again.
    """
    found = []
    for number, node in enumerate(ast.walk(tree)):
        line = getattr(node, "lineno", None)
        if line in lines:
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


def clear_bytecode(path):
    """Delete Python's cached compiled copy of the file, so the tests always load the mutant we just wrote."""
    cache_dir = path.parent / "__pycache__"
    for cached in cache_dir.glob(f"{path.stem}.*.pyc"):
        cached.unlink(missing_ok=True)


def tests_fail(test_file, timeout):
    """True if the test file fails, meaning the planted bug was caught."""
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
    try:
        result = subprocess.run(
            [sys.executable, "-m", "pytest", "-x", "-q", "-p", "no:cacheprovider", test_file],
            capture_output=True, timeout=timeout, env=env,
        )
    except subprocess.TimeoutExpired:
        return True  # a bug that makes the tests hang is also a bug they noticed
    return result.returncode != 0

def safe_path(raw, required_folder):
    """Turn a command-line path into a safe absolute path, or stop.

    The path must point to an existing .py file INSIDE the repo's `required_folder` (src or tests).
    This blocks path traversal (e.g. "../../elsewhere.py") and anything that pytest could mistake
    for an option (e.g. "-p something"), because only a resolved absolute path is ever used.
    """
    root = Path.cwd().resolve()
    path = (root / raw).resolve()
    if not path.is_relative_to(root / required_folder):
        sys.exit(f"Refusing {raw!r}: it is not inside {required_folder}/")
    if path.suffix != ".py" or not path.is_file():
        sys.exit(f"Refusing {raw!r}: not an existing .py file")
    return path

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", required=True)
    parser.add_argument("--lines", required=True)
    parser.add_argument("--test", required=True)
    parser.add_argument("--max", type=int, default=12)
    parser.add_argument("--timeout", type=int, default=60)
    args = parser.parse_args()

    path = safe_path(args.source, "src")
    test_path = str(safe_path(args.test, "tests"))
    with open(path, encoding="utf-8", newline="") as handle:  # newline="" keeps the file's exact line endings
        original = handle.read()

    candidates = find_candidates(ast.parse(original), parse_lines(args.lines))
    chosen = spread(candidates, args.max)
    killed, survived = 0, []
    try:
        for number, position, description in chosen:
            with open(path, "w", encoding="utf-8", newline="") as handle:
                handle.write(make_mutant(original, number, position))
            clear_bytecode(path)
            if tests_fail(test_path, args.timeout):
                killed += 1
            else:
                survived.append(description)
    finally:
        # ALWAYS put the real code back, even if something crashes mid-way.
        # (If the power dies here, the Skeptic's "git checkout --force" restores it on the next run.)
        with open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(original)
        clear_bytecode(path)

    print(json.dumps({"candidates": len(candidates), "tested": len(chosen), "killed": killed, "survived": survived}))


if __name__ == "__main__":
    main()
