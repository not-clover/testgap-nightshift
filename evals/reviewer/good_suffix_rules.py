import pytest

from textblob._text import _suffix_rules


@pytest.mark.parametrize(
    ("token", "expected_tag"),
    [
        ("running", "VBG"),
        ("quickly", "RB"),
        ("cats", "NNS"),
        ("glass", "NN"),        # ends in "ss": not a plural
        ("analysis", "NN"),     # ends in "is": not a plural
        ("dangerous", "JJ"),    # "ous" is an adjective suffix, not a plural
        ("well-known", "JJ"),   # a hyphen makes an adjective
        ("jumped", "VBN"),
        ("realize", "VBP"),
        ("table", "JJ"),        # ends in "able", so the rule calls it an adjective
    ],
)
def test_suffix_rules_assign_the_expected_tag(token, expected_tag):
    assert _suffix_rules(token) == [token, expected_tag]


def test_suffix_rules_keep_the_given_tag_when_no_rule_matches():
    assert _suffix_rules("dog", "NNP") == ["dog", "NNP"]


def test_suffix_rules_accept_a_token_tag_pair():
    assert _suffix_rules(("walking", "NN")) == ["walking", "VBG"]
    assert _suffix_rules(["box", "XX"]) == ["box", "XX"]
