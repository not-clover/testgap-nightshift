"""Tests for mutate.py and lines_of.py, on a tiny throwaway repo with the layout they expect (src/, tests/)."""
import ast
import json
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import lines_of  # noqa: E402
import mutate  # noqa: E402

SCRIPTS = Path(__file__).parent

SOURCE = textwrap.dedent('''\
    def is_adult(age):
        return age >= 18


    def total(a, b):
        return a + b


    def never_called(x):
        return x == 1
''')

GOOD_TESTS = textwrap.dedent('''\
    from pkg.mod import is_adult, total

    def test_is_adult():
        assert is_adult(18) is True
        assert is_adult(17) is False

    def test_total():
        assert total(2, 3) == 5
''')

WEAK_TESTS = textwrap.dedent('''\
    from pkg.mod import is_adult, total

    def test_runs():
        is_adult(30)
        total(1, 1)
''')


@pytest.fixture
def repo(tmp_path, monkeypatch):
    (tmp_path / "src" / "pkg").mkdir(parents=True)
    (tmp_path / "src" / "pkg" / "__init__.py").write_text("")
    (tmp_path / "src" / "pkg" / "mod.py").write_text(SOURCE)
    (tmp_path / "tests").mkdir()
    (tmp_path / "tests" / "test_good.py").write_text(GOOD_TESTS)
    (tmp_path / "tests" / "test_weak.py").write_text(WEAK_TESTS)
    (tmp_path / "conftest.py").write_text("import sys, pathlib\nsys.path.insert(0, str(pathlib.Path(__file__).parent / 'src'))\n")
    monkeypatch.chdir(tmp_path)
    return tmp_path


def run_mutate(repo, *args):
    result = subprocess.run(
        [sys.executable, str(SCRIPTS / "mutate.py"), "--source", "src/pkg/mod.py", *args],
        cwd=repo, capture_output=True, text=True, check=True,
    )
    return json.loads(result.stdout.strip().splitlines()[-1])


def test_parse_lines():
    assert mutate.parse_lines("1, 3-5") == {1, 3, 4, 5}
    assert mutate.parse_lines("") == set()


def test_candidates_cover_comparisons_arithmetic_and_returns():
    found = mutate.find_candidates(ast.parse(SOURCE), {2, 6})
    descriptions = [description for _, _, description in found]
    assert "line 2: GtE -> Lt" in descriptions
    assert "line 6: Add -> Sub" in descriptions
    assert descriptions.count("line 2: return value -> None") == 1


def test_exclude_skips_statements_that_never_run():
    tree = ast.parse(SOURCE)
    assert mutate.find_candidates(tree, {10}) != []
    assert mutate.find_candidates(tree, {10}, frozenset({10})) == []


def test_make_mutant_plants_exactly_one_bug():
    number, position, _ = next(c for c in mutate.find_candidates(ast.parse(SOURCE), {6}) if "Add" in c[2])
    mutant = mutate.make_mutant(SOURCE, number, position)
    assert "return a - b" in mutant
    assert "return age >= 18" in mutant


def test_spread_is_even_and_deterministic():
    assert mutate.spread(list(range(10)), 3) == [0, 3, 6]
    assert mutate.spread([1, 2], 5) == [1, 2]


def test_good_tests_catch_every_planted_bug(repo):
    result = run_mutate(repo, "--lines", "1-6", "--test", "tests/test_good.py")
    assert result["tested"] == 4
    assert result["killed"] == 4
    assert result["survived"] == []
    assert result["survived_ids"] == []
    assert (repo / "src" / "pkg" / "mod.py").read_text() == SOURCE  # the real code is restored


def test_weak_tests_let_bugs_survive_and_ids_replant_them(repo):
    weak = run_mutate(repo, "--lines", "1-6", "--test", "tests/test_weak.py")
    assert weak["killed"] == 0
    assert weak["tested"] == 4
    assert len(weak["survived_ids"]) == 4
    again = run_mutate(repo, "--lines", "1-6", "--test", "tests/test_good.py", "--ids", ",".join(weak["survived_ids"]))
    assert again["tested"] == 4
    assert again["killed"] == 4


def test_a_folder_of_tests_can_be_hunted(repo):
    result = run_mutate(repo, "--lines", "1-10", "--exclude", "10", "--test", "tests")
    assert result["tested"] == 4
    assert result["killed"] == 4


def test_paths_outside_the_repo_are_refused(repo):
    result = subprocess.run(
        [sys.executable, str(SCRIPTS / "mutate.py"), "--source", "../evil.py", "--lines", "1", "--test", "tests"],
        cwd=repo, capture_output=True, text=True,
    )
    assert result.returncode != 0
    assert "Refusing" in result.stderr


def test_lines_of_finds_functions_and_methods():
    source = "def a():\n    pass\n\nclass K:\n    def m(self):\n        return 1\n"
    assert lines_of.find_range(source, "a") == (1, 2)
    assert lines_of.find_range(source, "K.m") == (5, 6)
    assert lines_of.find_range(source, "missing") is None


def test_mutate_main_in_process(repo, monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["mutate.py", "--source", "src/pkg/mod.py", "--lines", "5-6", "--test", "tests/test_weak.py", "--max", "1"])
    mutate.main()
    result = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert result == {"candidates": 2, "tested": 1, "killed": 0, "survived": ["line 6: return value -> None"], "survived_ids": result["survived_ids"]}


def test_lines_of_main_in_process(repo, monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["lines_of.py", "src/pkg/mod.py", "total"])
    lines_of.main()
    assert capsys.readouterr().out.strip() == "5-6"


def test_deadline_in_the_past_plants_nothing(repo):
    result = run_mutate(repo, "--lines", "1-6", "--test", "tests/test_good.py", "--deadline", "1")
    assert result["candidates"] == 4
    assert result["tested"] == 0
    assert result["killed"] == 0


def test_a_bug_that_hangs_counts_as_caught(repo):
    (repo / "src" / "pkg" / "loop.py").write_text("def wait(n):\n    while n > 0:\n        n = n - 1\n    return n\n")
    (repo / "tests" / "test_loop.py").write_text("from pkg.loop import wait\n\ndef test_wait():\n    assert wait(3) == 0\n")
    result = subprocess.run(
        [sys.executable, str(SCRIPTS / "mutate.py"), "--source", "src/pkg/loop.py", "--lines", "3", "--test", "tests/test_loop.py", "--timeout", "3"],
        cwd=repo, capture_output=True, text=True, check=True,
    )
    outcome = json.loads(result.stdout.strip().splitlines()[-1])
    assert outcome["tested"] == 1
    assert outcome["killed"] == 1  # "n - 1" -> "n + 1" never ends
    assert (repo / "src" / "pkg" / "loop.py").read_text().startswith("def wait(n):\n    while n > 0:")
