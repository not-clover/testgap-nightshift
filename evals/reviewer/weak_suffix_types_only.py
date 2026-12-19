from textblob._text import _suffix_rules


def test_suffix_rules_returns_a_list():
    result = _suffix_rules("running")
    assert isinstance(result, list)


def test_suffix_rules_returns_two_items():
    assert len(_suffix_rules("cats")) == 2
    assert len(_suffix_rules("dangerous")) == 2


def test_suffix_rules_keeps_the_token():
    assert _suffix_rules("jumped")[0] == "jumped"
