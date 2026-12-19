from textblob.utils import filter_insignificant


def test_default_suffixes_drop_determiners_conjunctions_and_pronouns():
    chunk = [("the", "DT"), ("cat", "NN"), ("and", "CC"), ("his", "PRP$"), ("dog", "NN"), ("he", "PRP")]
    assert filter_insignificant(chunk) == [("cat", "NN"), ("dog", "NN")]


def test_tag_suffix_match_is_on_the_end_of_the_tag():
    # "WDT" ends with "DT", so it is dropped too; "DTX" does not end with it, so it stays.
    assert filter_insignificant([("which", "WDT"), ("odd", "DTX")]) == [("odd", "DTX")]


def test_custom_suffixes_replace_the_defaults():
    chunk = [("the", "DT"), ("quickly", "RB"), ("ran", "VBD")]
    assert filter_insignificant(chunk, tag_suffixes=("RB",)) == [("the", "DT"), ("ran", "VBD")]


def test_empty_chunk_gives_empty_list():
    assert filter_insignificant([]) == []
