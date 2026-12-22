"""Mutation tester: plants one small bug at a time in chosen lines, and checks whether the tests notice.

Run INSIDE the target repo, with the target repo's Python:
    python mutate.py --source src/pkg/mod.py --lines "548, 554-559" --test tests/test_x.py --max 12
    python mutate.py --source src/pkg/mod.py --lines "1-40" --exclude "12, 30" --test tests --max 8
    python mutate.py --source src/pkg/mod.py --lines "1-40" --ids "57:0,81:1" --test tests/test_new.py
Prints one JSON line at the end:
    {"candidates": ..., "tested": ..., "killed": ..., "survived": [...], "survived_ids": [...]}

A candidate's id is "<node number>:<position>": the node's place in ast.walk() order (identical every time the
same source is parsed) and the operator's position inside it (an integer for the original kinds, a name for
the new ones). Ids stay valid while the source file is unchanged, so a bug that survived one run can be
planted again, exactly, in a later run.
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

COMPARISON_NAMES = {
    "Eq", "NotEq", "Lt", "GtE", "Gt", "LtE", "In", "NotIn", "Is", "IsNot",
}
OLD_KINDS = {"comparison", "operator", "boolean constant", "return"}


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


def candidates_for(
    number, node, line, skip_strings=frozenset(), skip_integers=frozenset(), signed_integers=None,
):
    """Every bug that can be planted in ONE node of the code tree (often none).

    New kinds use a word as their position; the original kinds keep their integer positions, so their
    "<node>:<position>" ids are unchanged. `skip_strings` holds ast.walk() numbers of string constants that
    are docstrings, f-string literal parts, or part of a type annotation. `signed_integers` maps a unary
    +/- node's ast.walk() number to its signed value; `skip_integers` holds the constant nodes inside them.
    """
    found = []
    if isinstance(node, ast.Compare):
        found.extend(
            (number, position, describe_swap(line, op))
            for position, op in enumerate(node.ops) if type(op) in SWAPS
        )
    if isinstance(node, (ast.BinOp, ast.BoolOp)) and type(node.op) in SWAPS:
        found.append((number, 0, describe_swap(line, node.op)))
    if isinstance(node, ast.Constant):
        if isinstance(node.value, bool):
            found.append((number, 0, f"line {line}: {node.value} -> {not node.value}"))
        elif isinstance(node.value, int) and number not in skip_integers:
            found.append((number, "integer", f"line {line}: constant {node.value} -> {node.value + 1}"))
        elif isinstance(node.value, str) and number not in skip_strings:
            found.append((number, "string", f"line {line}: string {node.value!r} -> {node.value + 'XX'!r}"))
    if signed_integers and number in signed_integers:
        value = signed_integers[number]
        found.append((number, "integer", f"line {line}: constant {value} -> {value + 1}"))
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
        found.append((number, "not", f"line {line}: not removed"))
    if isinstance(node, (ast.If, ast.While, ast.IfExp)):
        found.append((number, "condition_true", f"line {line}: condition -> True"))
        found.append((number, "condition_false", f"line {line}: condition -> False"))
    if (
        isinstance(node, (ast.Assign, ast.AugAssign))
        or (isinstance(node, ast.Expr) and isinstance(node.value, ast.Call))
    ):
        found.append((number, "delete", f"line {line}: statement deleted"))
    if isinstance(node, ast.Return) and node.value is not None:
        found.append((number, 0, f"line {line}: return value -> None"))
    return found


def string_exclusions(tree):
    """ast.walk() numbers of string constants that must not be mutated.

    These are docstrings, the literal chunks of f-strings, and strings inside annotations (including
    forward references and Literal[...] values). Strings in ordinary expressions, including dict keys
    evaluated at runtime, are still candidates.
    """
    numbers = {id(node): number for number, node in enumerate(ast.walk(tree))}
    skipped = set()

    def skip(node):
        number = numbers.get(id(node))
        if number is not None:
            skipped.add(number)

    def skip_annotation(annotation):
        if annotation is None:
            return
        for child in ast.walk(annotation):
            if isinstance(child, ast.Constant) and isinstance(child.value, str):
                skip(child)

    def construct_name(node):
        if isinstance(node, ast.Name):
            return node.id
        if isinstance(node, ast.Attribute):
            return node.attr
        return ""

    def skip_type_params(owner):
        for type_param in getattr(owner, "type_params", ()):
            skip_annotation(getattr(type_param, "bound", None))
            skip_annotation(getattr(type_param, "default_value", None))

    type_alias = getattr(ast, "TypeAlias", ())
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            body = node.body
            if (
                body
                and isinstance(body[0], ast.Expr)
                and isinstance(body[0].value, ast.Constant)
                and isinstance(body[0].value.value, str)
            ):
                skip(body[0].value)
        if isinstance(node, ast.JoinedStr):
            for part in node.values:
                if isinstance(part, ast.Constant) and isinstance(part.value, str):
                    skip(part)
        if isinstance(node, ast.Subscript) and construct_name(node.value) in {"Literal", "Annotated"}:
            skip_annotation(node.slice)
        if isinstance(node, ast.Call):
            name = construct_name(node.func)
            if name in {"TypedDict", "NamedTuple"} and len(node.args) >= 2:
                skip_annotation(node.args[1])
            elif name == "cast" and node.args:
                skip_annotation(node.args[0])
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if not isinstance(node, ast.ClassDef):
                skip_annotation(node.returns)
            skip_type_params(node)
        elif isinstance(node, ast.AnnAssign):
            skip_annotation(node.annotation)
        elif isinstance(node, ast.arg):
            skip_annotation(node.annotation)
        elif type_alias and isinstance(node, type_alias):
            skip_annotation(node.value)
            skip_type_params(node)
    return skipped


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


def signed_integer_literals(tree):
    """Unaries that are really a signed integer literal: node number -> signed value, plus their operands."""
    numbers = {id(node): number for number, node in enumerate(ast.walk(tree))}
    signed = {}
    operands = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
            operand = node.operand
            if isinstance(operand, ast.Constant) and type(operand.value) is int:
                sign = -1 if isinstance(node.op, ast.USub) else 1
                signed[numbers[id(node)]] = sign * operand.value
                operands.add(numbers[id(operand)])
    return signed, operands


def find_candidates(tree, lines, exclude=frozenset()):
    """Every place on the chosen lines where one small bug can be planted.

    A candidate is (node number, position, description). Nodes inside a statement that starts on an
    excluded line are skipped: those statements never run in the tests, so a bug there proves nothing.
    """
    owner = statement_lines(tree) if exclude else {}
    skip_strings = string_exclusions(tree)
    signed_integers, signed_operands = signed_integer_literals(tree)
    found = []
    for number, node in enumerate(ast.walk(tree)):
        line = getattr(node, "lineno", None)
        if line in lines and owner.get(number) not in exclude:
            found.extend(candidates_for(number, node, line, skip_strings, signed_operands, signed_integers))
    return found


def replace_node(tree, target, replacement):
    """Replace one AST node, found by identity, without disturbing the rest of the tree."""
    class Replacer(ast.NodeTransformer):
        def visit(self, node):
            if node is target:
                return replacement
            return super().visit(node)

    return Replacer().visit(tree)


def make_mutant(source, number, position):
    """A copy of the source code with exactly one bug planted."""
    tree = ast.parse(source)
    node = list(ast.walk(tree))[number]
    if isinstance(position, str):
        if position == "integer":
            if isinstance(node, ast.Constant):
                node.value += 1
            else:
                sign = -1 if isinstance(node.op, ast.USub) else 1
                tree = replace_node(tree, node, ast.Constant(value=sign * node.operand.value + 1))
        elif position == "string":
            node.value += "XX"
        elif position == "not":
            tree = replace_node(tree, node, node.operand)
        elif position == "condition_true":
            node.test = ast.Constant(value=True)
        elif position == "condition_false":
            node.test = ast.Constant(value=False)
        elif position == "delete":
            tree = replace_node(tree, node, ast.Pass())
        else:
            raise ValueError(f"unknown mutation position {position!r}")
    elif isinstance(node, ast.Compare):
        node.ops[position] = SWAPS[type(node.ops[position])]()
    elif isinstance(node, (ast.BinOp, ast.BoolOp)):
        node.op = SWAPS[type(node.op)]()
    elif isinstance(node, ast.Constant) and isinstance(node.value, bool):
        node.value = not node.value
    elif isinstance(node, ast.Return):
        node.value = ast.Constant(value=None)
    return ast.unparse(ast.fix_missing_locations(tree))


def spread(items, limit):
    """Pick up to `limit` items spread evenly across the list. Deterministic: same input, same picks."""
    if limit <= 0:
        return []
    if len(items) <= limit:
        return items
    step = len(items) / limit
    return [items[int(i * step)] for i in range(limit)]


def candidate_id(candidate):
    number, position, _ = candidate
    return f"{number}:{position}"


def candidate_line(candidate):
    """The source line a candidate describes (all descriptions start with 'line N:')."""
    try:
        return int(candidate[2].split(":", 1)[0].removeprefix("line "))
    except (ValueError, IndexError):
        return 0


def candidate_kind(candidate):
    """The mutation family, used to stop one family from crowding all the others out."""
    _, position, description = candidate
    if position in ("condition_true", "condition_false"):
        return "condition"
    if isinstance(position, str):
        return position
    text = description.split(": ", 1)[-1]
    if text == "return value -> None":
        return "return"
    old_value = text.split(" -> ", 1)[0]
    if old_value in ("True", "False"):
        return "boolean constant"
    if old_value in COMPARISON_NAMES:
        return "comparison"
    return "operator"


def spread_candidates(candidates, limit):
    """Choose deterministically, fairly across mutation kinds and source lines.

    Original kinds get their turn before newer ones (so a file full of constants cannot hide the
    comparison/operator/return mutants). Within a turn, each kind takes one candidate; the candidate whose
    line has been picked least often wins, so selections spread across the file as well as across kinds.
    """
    if limit <= 0:
        return []
    if len(candidates) <= limit:
        return list(candidates)

    groups = {}
    for candidate in candidates:
        groups.setdefault(candidate_kind(candidate), []).append(candidate)
    kinds = [kind for kind in groups if kind in OLD_KINDS]
    kinds += [kind for kind in groups if kind not in OLD_KINDS]
    remaining = {kind: list(groups[kind]) for kind in kinds}

    chosen = []
    line_counts = {}
    while len(chosen) < limit:
        added = False
        for kind in kinds:
            items = remaining[kind]
            if not items:
                continue

            def least_used_line(index):
                line = candidate_line(items[index])
                return (line_counts.get(line, 0), line)

            picked = items.pop(min(range(len(items)), key=least_used_line))
            chosen.append(picked)
            line = candidate_line(picked)
            line_counts[line] = line_counts.get(line, 0) + 1
            added = True
            if len(chosen) == limit:
                break
        if not added:
            break
    return chosen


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
    """The candidates to test: exactly the requested ids, or a fair spread of at most `limit`."""
    if ids:
        wanted = set(ids)
        return [candidate for candidate in candidates if candidate_id(candidate) in wanted]
    return spread_candidates(candidates, limit)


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
