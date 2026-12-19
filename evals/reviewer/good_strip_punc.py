from textblob.utils import lowerstrip, strip_punc


def test_strip_punc_removes_only_outer_punctuation_by_default():
    assert strip_punc("  Hello, world!!  ") == "Hello, world"
    assert strip_punc("...wait...") == "wait"


def test_strip_punc_all_removes_inner_punctuation_too():
    assert strip_punc("Hello, world!", all=True) == "Hello world"
    assert strip_punc("it's a-ok.", all=True) == "its aok"


def test_strip_punc_on_text_without_punctuation_is_unchanged():
    assert strip_punc("plain text") == "plain text"
    assert strip_punc("", all=True) == ""


def test_lowerstrip_lowercases_before_stripping():
    assert lowerstrip("  ¡HOLA, Amigo!  ") == "¡hola, amigo"
    assert lowerstrip("Don't STOP.", all=True) == "dont stop"
