from textblob._text import penntreebank2universal


def test_penn_mapping_is_consistent():
    for tag in ["NN", "VBD", "JJ", "RB", "PRP", "DT", "IN", "CD", "CC", "UH", "TO", "#", "FW"]:
        assert penntreebank2universal("word", tag) == penntreebank2universal("word", tag)


def test_penn_mapping_returns_something():
    assert penntreebank2universal("Paris", "NNP-LOC") is not None
    assert penntreebank2universal("x", "NN")
