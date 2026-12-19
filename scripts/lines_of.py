"""Prints the line range of a function or method, e.g. "131-140". Used by the reviewer eval.

Run INSIDE the target repo:  python lines_of.py src/textblob/utils.py strip_punc
For a method, give "ClassName.method".
"""
import ast
import sys
from pathlib import Path


def find_range(source, qualified_name):
    """(first line, last line) of the named function, or None."""
    parts = qualified_name.split(".")
    nodes = ast.parse(source).body
    found = None
    for part in parts:
        found = next(
            (node for node in nodes if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name == part),
            None,
        )
        if found is None:
            return None
        nodes = found.body
    return found.lineno, found.end_lineno


def main():
    if len(sys.argv) != 3:
        sys.exit("usage: lines_of.py <file.py> <function or Class.method>")
    root = Path.cwd().resolve()
    path = (root / sys.argv[1]).resolve()
    if not path.is_relative_to(root) or path.suffix != ".py" or not path.is_file():
        sys.exit(f"Refusing {sys.argv[1]!r}")
    found = find_range(path.read_text(encoding="utf-8"), sys.argv[2])
    if found is None:
        sys.exit(f"{sys.argv[2]} not found in {sys.argv[1]}")
    print(f"{found[0]}-{found[1]}")


if __name__ == "__main__":
    main()
