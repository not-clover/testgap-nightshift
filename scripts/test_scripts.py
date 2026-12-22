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


def pick_candidate(source, position, line):
    """The one candidate of a kind on a line, identified independently of its node number."""
    source = textwrap.dedent(source)
    candidates = mutate.find_candidates(ast.parse(source), set(range(1, len(source.splitlines()) + 1)))
    matches = [
        candidate for candidate in candidates
        if candidate[1] == position and candidate[2].startswith(f"line {line}:")
    ]
    assert len(matches) == 1, matches
    return matches[0]


def assert_caught_and_missed(repo, source, good_tests, weak_tests, candidate):
    """Run one planted bug against good tests (must fail) and weak tests (must pass)."""
    source = textwrap.dedent(source)
    (repo / "src" / "pkg" / "mod.py").write_text(source)
    (repo / "tests" / "test_good.py").write_text(textwrap.dedent(good_tests))
    (repo / "tests" / "test_weak.py").write_text(textwrap.dedent(weak_tests))
    survivor_id = mutate.candidate_id(candidate)
    caught = run_mutate(
        repo, "--lines", "1-999", "--test", "tests/test_good.py", "--ids", survivor_id,
    )
    assert caught["tested"] == 1, caught
    assert caught["killed"] == 1, caught
    missed = run_mutate(
        repo, "--lines", "1-999", "--test", "tests/test_weak.py", "--ids", survivor_id,
    )
    assert missed["tested"] == 1, missed
    assert missed["killed"] == 0, missed
    assert missed["survived_ids"] == [survivor_id], missed
    assert (repo / "src" / "pkg" / "mod.py").read_text() == source
    return survivor_id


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
    assert result["tested"] == 5
    assert result["killed"] == 5
    assert result["survived"] == []
    assert result["survived_ids"] == []
    assert (repo / "src" / "pkg" / "mod.py").read_text() == SOURCE  # the real code is restored


def test_weak_tests_let_bugs_survive_and_ids_replant_them(repo):
    weak = run_mutate(repo, "--lines", "1-6", "--test", "tests/test_weak.py")
    assert weak["killed"] == 0
    assert weak["tested"] == 5
    assert len(weak["survived_ids"]) == 5
    again = run_mutate(repo, "--lines", "1-6", "--test", "tests/test_good.py", "--ids", ",".join(weak["survived_ids"]))
    assert again["tested"] == 5
    assert again["killed"] == 5


def test_a_folder_of_tests_can_be_hunted(repo):
    result = run_mutate(repo, "--lines", "1-10", "--exclude", "10", "--test", "tests")
    assert result["tested"] == 5
    assert result["killed"] == 5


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
    assert result["candidates"] == 5
    assert result["tested"] == 0
    assert result["killed"] == 0


def test_a_bug_that_hangs_counts_as_caught(repo):
    (repo / "src" / "pkg" / "loop.py").write_text("def wait(n):\n    while n > 0:\n        n = n - 1\n    return n\n")
    (repo / "tests" / "test_loop.py").write_text("from pkg.loop import wait\n\ndef test_wait():\n    assert wait(3) == 0\n")
    result = subprocess.run(
        [sys.executable, str(SCRIPTS / "mutate.py"), "--source", "src/pkg/loop.py", "--lines", "3", "--test", "tests/test_loop.py", "--timeout", "1"],
        cwd=repo, capture_output=True, text=True, check=True,
    )
    outcome = json.loads(result.stdout.strip().splitlines()[-1])
    assert outcome["tested"] == 3
    assert outcome["killed"] == 3  # "n - 1" -> "n + 1", 1 -> 2 and deleting the assignment all break the loop
    assert (repo / "src" / "pkg" / "loop.py").read_text().startswith("def wait(n):\n    while n > 0:")


def test_integer_constants_good_tests_catch_weak_tests_miss(repo):
    source = """\
        def first(items):
            return items[0]
    """
    candidate = pick_candidate(source, "integer", 2)
    assert "constant 0 -> 1" in candidate[2]
    number, position, _ = candidate
    assert "return items[1]" in mutate.make_mutant(textwrap.dedent(source), number, position)
    assert_caught_and_missed(repo, source, """\
        from pkg.mod import first

        def test_first():
            assert first(["a", "b"]) == "a"
    """, """\
        from pkg.mod import first

        def test_runs():
            first(["a", "b"])
    """, candidate)


def test_integer_constants_include_index_steps_but_not_bools():
    source = """\
        def previous(x, i):
            return x[i - 1]
    """
    candidate = pick_candidate(source, "integer", 2)
    number, position, _ = candidate
    assert "constant 1 -> 2" in candidate[2]
    assert "return x[i - 2]" in mutate.make_mutant(textwrap.dedent(source), number, position)

    negative = "def previous(x, i):\n    return x[-1]\n"
    candidate = pick_candidate(negative, "integer", 2)
    number, position, _ = candidate
    assert "constant -1 -> 0" in candidate[2]
    assert "return x[0]" in mutate.make_mutant(negative, number, position)

    bool_source = "def yes():\n    return True\n"
    bool_candidates = mutate.find_candidates(ast.parse(bool_source), {2})
    assert [candidate[1] for candidate in bool_candidates if candidate[1] == "integer"] == []
    assert any("True -> False" in candidate[2] for candidate in bool_candidates)


def test_string_constants_good_tests_catch_weak_tests_miss(repo):
    source = """\
        def label():
            return "item"
    """
    candidate = pick_candidate(source, "string", 2)
    number, position, _ = candidate
    assert "itemXX" in mutate.make_mutant(textwrap.dedent(source), number, position)
    assert_caught_and_missed(repo, source, """\
        from pkg.mod import label

        def test_label():
            assert label() == "item"
    """, """\
        from pkg.mod import label

        def test_runs():
            label()
    """, candidate)


def test_string_constants_skip_docstrings_fstring_parts_and_annotations():
    source = '''\
        """module docs"""
        from typing import Annotated, Literal, NamedTuple, TypedDict, cast

        def f(value: "Value") -> "Result":
            """function docs"""
            mapping = {"runtime": "yes"}
            text = f"hello {mapping['runtime']}"
            return mapping

        class K:
            """class docs"""
            field: Literal["kind"]

        type Alias = "Forward"
        Movie = TypedDict("Movie", {"name": str, "kind": Literal["film"]})
        Point = NamedTuple("Point", [("x", int)])
        Other = Literal["alias"]
        Meta = Annotated[int, "meta"]
        value = cast("Thing", object())

        class Generic[T: "Base"]:
            pass

        def identity[T: "Bound"](item: T) -> T:
            return item

        type Aliased[T: "AliasBound"] = list[T]
    '''
    candidates = mutate.find_candidates(ast.parse(textwrap.dedent(source)), set(range(1, 30)))
    strings = [candidate[2] for candidate in candidates if candidate[1] == "string"]
    assert sum("'runtime'" in description for description in strings) == 2  # dict key and f-string expression
    assert any("'yes'" in description for description in strings)
    for forbidden in (
        "module docs", "function docs", "class docs", "'hello '",
        "'Value'", "'Result'", "'kind'", "'Forward'",
        "'name'", "'film'", "'x'", "'alias'", "'meta'", "'Thing'",
        "'Base'", "'Bound'", "'AliasBound'",
    ):
        assert not any(forbidden in description for description in strings), (forbidden, strings)


def test_not_removal_good_tests_catch_weak_tests_miss(repo):
    source = """\
        def negate(flag):
            return not flag
    """
    candidate = pick_candidate(source, "not", 2)
    number, position, _ = candidate
    assert "return flag" in mutate.make_mutant(textwrap.dedent(source), number, position)
    assert_caught_and_missed(repo, source, """\
        from pkg.mod import negate

        def test_negate():
            assert negate(False) is True
            assert negate(True) is False
    """, """\
        from pkg.mod import negate

        def test_runs():
            negate(False)
    """, candidate)


def test_condition_forcing_good_tests_catch_weak_tests_miss(repo):
    source = """\
        def sign(number):
            if number >= 0:
                return "non-negative"
            return "negative"
    """
    for position in ("condition_true", "condition_false"):
        candidate = pick_candidate(source, position, 2)
        assert candidate[2] == f"line 2: condition -> {position.removeprefix('condition_').capitalize()}"
        assert_caught_and_missed(repo, source, """\
            from pkg.mod import sign

            def test_sign():
                assert sign(1) == "non-negative"
                assert sign(-1) == "negative"
        """, """\
            from pkg.mod import sign

            def test_runs():
                sign(1)
        """, candidate)


def test_elif_while_and_conditional_expression_conditions_have_both_mutants():
    source = """\
        def forms(value):
            if value > 0:
                result = 1
            elif value < 0:
                result = 2
            else:
                result = 3
            while value > 10:
                value -= 1
            return "big" if value > 5 else "small"
    """
    for line, template in (
        (2, "if {}:\n"),
        (4, "elif {}:\n"),
        (8, "while {}:\n"),
        (10, "if {} else"),
    ):
        for position, value in (("condition_true", "True"), ("condition_false", "False")):
            candidate = pick_candidate(source, position, line)
            number, position, _ = candidate
            mutant = mutate.make_mutant(textwrap.dedent(source), number, position)
            assert template.format(value) in mutant, (line, value, mutant)


def test_deleted_assignments_augassign_and_bare_calls_are_caught_and_missed(repo):
    source = """\
        def update(holder, items, value):
            holder["value"] = value
            total = 0
            total += value
            items.append(total)
            return total
    """
    good_tests = """\
        from pkg.mod import update

        def test_update():
            holder, items = {}, []
            assert update(holder, items, 1) == 1
            assert holder == {"value": 1}
            assert items == [1]
    """
    weak_tests = """\
        from pkg.mod import update

        def test_runs():
            update({}, [], 1)
    """
    for line in (2, 4, 5):
        candidate = pick_candidate(source, "delete", line)
        assert candidate[2] == f"line {line}: statement deleted"
        number, position, _ = candidate
        assert "pass" in mutate.make_mutant(textwrap.dedent(source), number, position)
        assert_caught_and_missed(repo, source, good_tests, weak_tests, candidate)


def test_ids_replant_each_new_kind_exactly(repo):
    source = """\
        def exercise(items, flag):
            count = 0
            text = "x"
            previous = items[1]
            inverted = not flag
            if flag:
                count = 1
            elif count:
                count = 2
            else:
                count = 3
            while flag:
                flag = False
            chosen = "yes" if flag else "no"
            items.append(count)
            return previous
    """
    wanted = [
        pick_candidate(source, "integer", 2),
        pick_candidate(source, "string", 3),
        pick_candidate(source, "not", 5),
        pick_candidate(source, "condition_true", 6),
        pick_candidate(source, "condition_false", 6),
        pick_candidate(source, "condition_true", 8),
        pick_candidate(source, "condition_false", 8),
        pick_candidate(source, "condition_true", 12),
        pick_candidate(source, "condition_false", 12),
        pick_candidate(source, "condition_true", 14),
        pick_candidate(source, "condition_false", 14),
        pick_candidate(source, "delete", 15),
    ]
    ids = [mutate.candidate_id(candidate) for candidate in wanted]
    assert len(set(ids)) == len(ids)
    (repo / "src" / "pkg" / "mod.py").write_text(textwrap.dedent(source))
    (repo / "tests" / "test_weak.py").write_text(
        "from pkg.mod import exercise\n\ndef test_runs():\n    pass\n"
    )
    result = run_mutate(
        repo, "--lines", "1-999", "--test", "tests/test_weak.py", "--ids", ",".join(ids),
    )
    assert result["tested"] == len(wanted)
    assert result["killed"] == 0
    assert len(result["survived_ids"]) == len(wanted)
    assert set(result["survived_ids"]) == set(ids)
    dedented = textwrap.dedent(source)
    for number, position, _ in wanted:
        first = mutate.make_mutant(dedented, number, position)
        second = mutate.make_mutant(dedented, number, position)
        assert first == second
        assert first != dedented


def test_max_choice_is_deterministic_and_spreads_across_kinds_and_lines():
    candidates = [
        (1, "integer", "line 10: constant 1 -> 2"),
        (2, "integer", "line 20: constant 1 -> 2"),
        (3, "integer", "line 30: constant 1 -> 2"),
        (4, 0, "line 40: Gt -> LtE"),
        (5, 0, "line 50: Add -> Sub"),
        (6, 0, "line 60: return value -> None"),
    ]
    first = mutate.choose(candidates, [], 5)
    assert [mutate.candidate_id(candidate) for candidate in first] == [
        mutate.candidate_id(candidate) for candidate in mutate.choose(candidates, [], 5)
    ]
    assert [candidate[2] for candidate in first] == [
        "line 40: Gt -> LtE",
        "line 50: Add -> Sub",
        "line 60: return value -> None",
        "line 10: constant 1 -> 2",
        "line 20: constant 1 -> 2",
    ]
    assert mutate.choose(candidates, [], 0) == []


def test_original_kinds_keep_their_integer_positions():
    source = """\
        def f(a, b):
            if a >= b:
                return a + b
            return True
    """
    candidates = mutate.find_candidates(ast.parse(textwrap.dedent(source)), {2, 3, 4})
    for text in ("GtE -> Lt", "Add -> Sub", "return value -> None", "True -> False"):
        candidate = next(candidate for candidate in candidates if text in candidate[2])
        assert isinstance(candidate[1], int), (text, candidate)
        assert mutate.candidate_id(candidate) == f"{candidate[0]}:{candidate[1]}"
