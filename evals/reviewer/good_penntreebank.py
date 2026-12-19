import pytest

from textblob._text import penntreebank2universal


@pytest.mark.parametrize(
    ("tag", "expected"),
    [
        ("NN", "NN"),
        ("NNPS", "NN"),
        ("VBD", "VB"),
        ("JJS", "JJ"),
        ("WRB", "RB"),
        ("PRP$", "PR"),
        ("EX", "DT"),
        ("IN", "PP"),
        ("CD", "NO"),
        ("CC", "CJ"),
        ("UH", "UH"),
        ("TO", "PT"),
        ("#", "."),
        ("FW", "X"),
    ],
)
def test_penn_tags_map_to_universal_tags(tag, expected):
    assert penntreebank2universal("word", tag) == ("word", expected)


def test_proper_noun_with_suffix_keeps_the_suffix():
    assert penntreebank2universal("Paris", "NNP-LOC") == ("Paris", "NN-LOC")
