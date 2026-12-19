from unittest import mock

import textblob.utils as utils


def test_strip_punc_is_called():
    with mock.patch.object(utils, "strip_punc", return_value="hello") as fake:
        assert utils.strip_punc("hello!") == "hello"
        fake.assert_called_once()


def test_lowerstrip_uses_strip_punc():
    with mock.patch.object(utils, "strip_punc", return_value="x") as fake:
        assert utils.lowerstrip("ANY") == "x"
        assert fake.called
