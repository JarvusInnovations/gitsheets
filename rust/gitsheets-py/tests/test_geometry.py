"""Geometry from Python (specs/behaviors/geometry.md): the keyword is compiled
and asserted in the shared core, so a sheet or contract carrying it opens, a
write with out-of-range coordinates raises the same `ValidationError` issues as
Node, `validate_batch` and `check_records` report them, and `sheet_geometry`
returns the effective declaration."""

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

PLACES = (
    "[gitsheet]\nroot = 'places'\npath = '${{ slug }}'\n\n"
    "[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n"
    "x-gitsheets-geometry = { latitude = 'lat', longitude = 'lng' }\n\n"
    "[gitsheet.schema.properties.lat]\ntype = 'number'\n\n"
    "[gitsheet.schema.properties.lng]\ntype = 'number'\n"
)

FILES = {
    ".gitsheets/places.toml": PLACES,
    "places/a.toml": 'lat = 39.95\nlng = -75.16\nslug = "a"\n',
    "places/b.toml": 'lat = 95\nlng = 0\nslug = "b"\n',
}


def _git(args, cwd):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, env=_ENV).stdout.decode()


@pytest.fixture()
def repo():
    d = tempfile.mkdtemp(prefix="gs-geo-") + "/repo"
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


def test_sheet_geometry_returns_the_declaration(repo):
    git_dir = os.path.join(repo, ".git")
    assert gitsheets.sheet_geometry(git_dir, "HEAD", "places") == {"latitude": "lat", "longitude": "lng"}


def test_an_out_of_range_write_is_refused_with_the_geometry_issue(repo):
    git_dir = os.path.join(repo, ".git")
    with pytest.raises(gitsheets.ValidationError) as e:
        with _tx(git_dir) as tx:
            tx.open_sheet("places", ".gitsheets/places.toml")
            tx.upsert("places", {"slug": "c", "lat": 0.0, "lng": 200.0})
    assert e.value.code == "validation_failed"
    assert e.value.issues == [
        {
            "path": ["lng"],
            "message": "longitude must be between -180 and 180",
            "source": "json-schema",
            "schema_path": "#/x-gitsheets-geometry",
            "code": "x-gitsheets-geometry",
            "contract": None,
            "record": None,
        }
    ]


def test_a_placed_and_an_unplaced_write_pass(repo):
    git_dir = os.path.join(repo, ".git")
    with _tx(git_dir) as tx:
        tx.open_sheet("places", ".gitsheets/places.toml")
        tx.upsert("places", {"slug": "c", "lat": 1.5, "lng": 2.5})
        tx.upsert("places", {"slug": "d"})
    assert tx.result["commit_hash"]  # type: ignore[attr-defined]


def test_check_records_reports_the_stored_out_of_range_record(repo):
    git_dir = os.path.join(repo, ".git")
    issues = gitsheets.check_records(git_dir, "HEAD", "places")
    assert [(i["record"], i["path"], i["code"], i["message"]) for i in issues] == [
        ("b", ["lat"], "x-gitsheets-geometry", "latitude must be between -90 and 90")
    ]


def test_validate_batch_asserts_the_keyword():
    schema = {
        "type": "object",
        "x-gitsheets-geometry": {"latitude": "lat", "longitude": "lng"},
        "properties": {"lat": {"type": "number"}, "lng": {"type": "number"}},
    }
    ok, half = gitsheets.validate_batch(schema, [{"lat": 1, "lng": 2}, {"lat": 1}])
    assert ok == []
    assert [(i["path"], i["code"]) for i in half] == [(["lng"], "x-gitsheets-geometry")]


def test_a_nested_keyword_is_an_unknown_keyword():
    schema = {"type": "object", "properties": {"p": {"type": "object", "x-gitsheets-geometry": {"field": "s"}}}}
    with pytest.raises(gitsheets.ConfigError) as e:
        gitsheets.validate_batch(schema, [{}])
    assert e.value.code == "config_invalid"
