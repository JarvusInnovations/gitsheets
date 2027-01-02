"""Record titles from Python (specs/behaviors/titles.md): the shared core makes
them, so the config rules, the fallbacks and the text are Node's."""

from __future__ import annotations

import pytest

import gitsheets

STAFF = (
    "[gitsheet]\nroot = 'staff'\npath = '${{ slug }}'\n"
    "title = '${{ last.toUpperCase() }}, ${{ first }}'\n"
    "[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n"
    "[gitsheet.schema.properties]\nfirst = {}\nlast = {}\nphone = { type = 'string' }\n"
)
FILES = {
    ".gitsheets/staff.toml": STAFF,
    "staff/ines.toml": 'first = "Ines"\nlast = "Hollowbrook"\nphone = 5\nslug = "ines"\n',
    "staff/temp.toml": 'phone = 6\nslug = "temp"\n',
    ".gitsheets/notes.toml": (
        "[gitsheet]\nroot = 'notes'\npath = '${{ slug }}'\n[gitsheet.format]\ntype = 'markdown'\nbody = 'body'\n"
    ),
    "notes/a.md": '+++\nslug = "a"\n+++\n\n# Opening day\n',
}


@pytest.fixture()
def tree(tmp_path):
    """A git dir, and a tree holding FILES."""
    import subprocess

    def git(*args):
        return subprocess.run(["git", *args], cwd=tmp_path, check=True, capture_output=True, text=True).stdout.strip()

    git("init", "-q")
    for path, text in FILES.items():
        (tmp_path / path).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / path).write_text(text)
    git("add", ".")
    return str(tmp_path / ".git"), git("write-tree")


def test_sheet_titles_gives_each_title_and_its_source(tree):
    assert gitsheets.sheet_titles(*tree, "staff") == {
        "ines": {"title": "HOLLOWBROOK, Ines", "source": "template"},
        "temp": {"title": "temp", "source": "key"},
    }
    assert gitsheets.sheet_titles(*tree, "notes") == {"a": {"title": "Opening day", "source": "heading"}}


def test_an_issue_carries_the_title_of_its_record(tree):
    ines, temp = gitsheets.check_records(*tree, "staff")
    assert (ines["record"], ines["title"]) == ("ines", "HOLLOWBROOK, Ines")
    assert temp["record"] == "temp" and "title" not in temp
