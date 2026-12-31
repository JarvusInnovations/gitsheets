"""References from Python (specs/behaviors/references.md): the commit-time
pass runs in the shared core, so a refused write raises the same
`ValidationError` (`reference_unresolved`) with the same issues as Node, and
`check_records` reports dangling references without writing."""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile

import pytest

import gitsheets

_ENV = dict(
    os.environ,
    GIT_AUTHOR_NAME="Seed",
    GIT_AUTHOR_EMAIL="seed@x.org",
    GIT_COMMITTER_NAME="Seed",
    GIT_COMMITTER_EMAIL="seed@x.org",
)

FILES = {
    ".gitsheets/orgs.toml": "[gitsheet]\nroot = 'orgs'\npath = '${{ slug }}'\n",
    ".gitsheets/datasets.toml": (
        "[gitsheet]\nroot = 'datasets'\npath = '${{ slug }}'\n\n"
        "[gitsheet.fields.organization]\nreference = { sheet = 'orgs', field = 'title' }\n"
    ),
    "orgs/city.toml": 'slug = "city"\ntitle = "City of Philadelphia"\n',
    "datasets/trees.toml": 'organization = "City of Philadelphia"\nslug = "trees"\n',
    "datasets/old.toml": 'organization = "Gone"\nslug = "old"\n',
}


def _git(args, cwd):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, env=_ENV).stdout.decode()


@pytest.fixture()
def repo():
    d = tempfile.mkdtemp(prefix="gs-ref-") + "/repo"
    os.makedirs(d)
    _git(["init", "-q", "-b", "main", d], cwd=os.path.dirname(d))
    for path, text in FILES.items():
        os.makedirs(os.path.join(d, os.path.dirname(path)), exist_ok=True)
        with open(os.path.join(d, path), "w") as fh:
            fh.write(text)
    _git(["add", "."], cwd=d)
    _git(["commit", "-q", "-m", "seed"], cwd=d)
    try:
        yield d
    finally:
        shutil.rmtree(os.path.dirname(d), ignore_errors=True)


def _tx(git_dir):
    return gitsheets.transact(git_dir, "x", 1_700_000_000, author=("J", "j@x.org"), branch="refs/heads/main")


def test_unresolved_reference_is_refused_with_structured_issues(repo):
    git_dir = os.path.join(repo, ".git")
    head = _git(["rev-parse", "HEAD"], repo)
    with pytest.raises(gitsheets.ValidationError) as e:
        with _tx(git_dir) as tx:
            tx.open_sheet("datasets", ".gitsheets/datasets.toml")
            tx.upsert("datasets", {"slug": "bus", "organization": "City of Philly"})
    err = e.value
    assert err.code == "reference_unresolved"
    assert str(err) == 'datasets/bus: organization: "City of Philly" matches no orgs record (by title)'
    assert err.issues == [
        {
            "path": ["organization"],
            "message": '"City of Philly" matches no orgs record (by title)',
            "source": "reference",
            "schema_path": None,
            "code": "reference",
            "contract": None,
            "record": "bus",
            "sheet": "datasets",
            "target": "orgs",
            "value": "City of Philly",
        }
    ]
    assert _git(["rev-parse", "HEAD"], repo) == head


def test_a_resolving_write_and_an_untouched_dangling_record(repo):
    git_dir = os.path.join(repo, ".git")
    with _tx(git_dir) as tx:
        tx.open_sheet("datasets", ".gitsheets/datasets.toml")
        tx.upsert("datasets", {"slug": "bus", "organization": "City of Philadelphia"})
    assert tx.result["commit_hash"]  # type: ignore[attr-defined]


def test_deleting_a_target_in_use_is_refused(repo):
    git_dir = os.path.join(repo, ".git")
    with pytest.raises(gitsheets.ValidationError) as e:
        with _tx(git_dir) as tx:
            tx.open_sheet("orgs", ".gitsheets/orgs.toml")
            tx.delete("orgs", "city")
    assert e.value.code == "reference_unresolved"
    assert [i["record"] for i in e.value.issues] == ["trees"]


def test_check_records_reports_dangling_references(repo):
    git_dir = os.path.join(repo, ".git")
    issues = gitsheets.check_records(git_dir, "HEAD", "datasets")
    assert [(i["record"], i["path"], i["source"], i["value"]) for i in issues] == [
        ("old", ["organization"], "reference", "Gone")
    ]
    assert gitsheets.check_records(git_dir, "HEAD", "orgs") == []


def test_check_records_and_a_write_resolve_a_schema_file(repo):
    """check_records and a transact write both validate through a `$ref`
    schema file read from the tree, alongside the reference pass."""
    git_dir = os.path.join(repo, ".git")
    os.makedirs(os.path.join(repo, ".gitsheets", "schemas"))
    with open(os.path.join(repo, ".gitsheets", "schemas", "dataset.schema.json"), "w") as fh:
        fh.write('{"type": "object", "required": ["slug"], "properties": {"slug": {"type": "string"}, "year": {"type": "integer"}}}')
    with open(os.path.join(repo, ".gitsheets", "datasets.toml"), "a") as fh:
        fh.write("\n[gitsheet.schema]\n\"$ref\" = './schemas/dataset.schema.json'\n")
    with open(os.path.join(repo, "datasets", "y.toml"), "w") as fh:
        fh.write('organization = "City of Philadelphia"\nslug = "y"\nyear = "1999"\n')
    _git(["add", "."], cwd=repo)
    _git(["commit", "-q", "-m", "schema file"], cwd=repo)

    issues = gitsheets.check_records(git_dir, "HEAD", "datasets")
    assert [(i["record"], i["path"], i["source"]) for i in issues] == [
        ("old", ["organization"], "reference"),
        ("y", ["year"], "json-schema"),
    ]

    with pytest.raises(gitsheets.ValidationError) as e:
        with _tx(git_dir) as tx:
            tx.open_sheet("datasets", ".gitsheets/datasets.toml")
            tx.upsert("datasets", {"slug": "z", "organization": "City of Philadelphia", "year": "soon"})
    assert e.value.code == "validation_failed"
    with pytest.raises(gitsheets.ValidationError) as e:
        with _tx(git_dir) as tx:
            tx.open_sheet("datasets", ".gitsheets/datasets.toml")
            tx.upsert("datasets", {"slug": "z", "organization": "Nobody", "year": 2020})
    assert e.value.code == "reference_unresolved"


def test_check_records_reports_duplicates_in_a_unique_field(repo):
    git_dir = os.path.join(repo, ".git")
    with open(os.path.join(repo, ".gitsheets", "orgs.toml"), "a") as fh:
        fh.write("\n[gitsheet.fields.code]\nunique = true\n")
    for slug, code in (("u1", '"5"'), ("u2", "5"), ("u3", '"5"')):
        with open(os.path.join(repo, "orgs", f"{slug}.toml"), "w") as fh:
            fh.write(f'code = {code}\nslug = "{slug}"\ntitle = "{slug}"\n')
    _git(["add", "."], cwd=repo)
    _git(["commit", "-q", "-m", "duplicates"], cwd=repo)

    # A write that adds one more is not refused: only the check looks.
    with _tx(git_dir) as tx:
        tx.open_sheet("orgs", ".gitsheets/orgs.toml")
        tx.upsert("orgs", {"slug": "u4", "title": "u4", "code": 5})

    issues = gitsheets.check_records(git_dir, "HEAD", "orgs")
    assert [(i["source"], i["code"], i["path"], i["record"], i["value"], i["records"], i["message"]) for i in issues] == [
        ("unique", "unique", ["code"], "u1", "5", ["u1", "u3"], '"5" is held by 2 records: u1, u3'),
        ("unique", "unique", ["code"], "u2", "5", ["u2", "u4"], "5 is held by 2 records: u2, u4"),
    ]
