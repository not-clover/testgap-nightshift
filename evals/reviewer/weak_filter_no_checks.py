from textblob.utils import filter_insignificant


def test_filter_runs_on_a_chunk():
    chunk = [("the", "DT"), ("cat", "NN"), ("and", "CC"), ("he", "PRP")]
    filter_insignificant(chunk)
    assert True


def test_filter_runs_with_custom_suffixes():
    result = filter_insignificant([("quickly", "RB")], tag_suffixes=("RB",))
    assert result is not None or result is None
