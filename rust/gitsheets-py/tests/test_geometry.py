"""Geometry from Python (specs/behaviors/geometry.md): the marks are `x-`
annotations read by the shared core, so a sheet or contract carrying them opens,
`sheet_geometry` returns the effective declaration, an unusable mark raises
`ConfigError`, and annotations never change a validation result."""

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
    "[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n\n"
    "[gitsheet.schema.properties.lat]\ntype = 'number'\nminimum = -90\nmaximum = 90\n"
    "x-gitsheets-role = 'latitude'\n\n"
    "[gitsheet.schema.properties.lng]\ntype = 'number'\nminimum = -180\nmaximum = 180\n"
    "x-gitsheets-role = 'longitude'\n"
)

ROUTES = (
    "[gitsheet]\nroot = 'routes'\npath = '${{ slug }}'\n\n"
    "[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n\n"
    "[gitsheet.schema.properties.footprint]\nx-ogc-role = 'primary-geometry'\n"
    "format = 'geometry-multipolygon'\n"
)

FILES = {
    ".gitsheets/places.toml": PLACES,
    ".gitsheets/routes.toml": ROUTES,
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


def test_sheet_geometry_returns_either_form(repo):
    git_dir = os.path.join(repo, ".git")
    assert gitsheets.sheet_geometry(git_dir, "HEAD", "places") == {
        "form": "pair",
        "latitude": "lat",
        "longitude": "lng",
    }
    assert gitsheets.sheet_geometry(git_dir, "HEAD", "routes") == {
        "form": "field",
        "field": "footprint",
        "format": "geometry-multipolygon",
    }


def test_an_unusable_mark_raises_config_error(repo):
    git_dir = os.path.join(repo, ".git")
    with open(os.path.join(repo, ".gitsheets", "places.toml"), "w") as fh:
        fh.write(PLACES.replace("x-gitsheets-role = 'longitude'\n", ""))
    _git(["commit", "-q", "-am", "drop a role"], cwd=repo)
    with pytest.raises(gitsheets.ConfigError) as e:
        gitsheets.sheet_geometry(git_dir, "HEAD", "places")
    assert e.value.code == "config_invalid"


def test_ranges_come_from_minimum_and_maximum(repo):
    git_dir = os.path.join(repo, ".git")
    with pytest.raises(gitsheets.ValidationError) as e:
        with _tx(git_dir) as tx:
            tx.open_sheet("places", ".gitsheets/places.toml")
            tx.upsert("places", {"slug": "c", "lat": 0.0, "lng": 200.0})
    assert [(i["path"], i["code"]) for i in e.value.issues] == [(["lng"], "maximum")]
    issues = gitsheets.check_records(git_dir, "HEAD", "places")
    assert [(i["record"], i["path"], i["code"]) for i in issues] == [("b", ["lat"], "maximum")]


def test_x_annotations_change_no_validation_result():
    plain = {"type": "object", "properties": {"lat": {"type": "number", "maximum": 90}}}
    annotated = {
        "type": "object",
        "x-note": {"type": "bogus"},
        "properties": {"lat": {"type": "number", "maximum": 90, "x-gitsheets-role": "latitude"}},
    }
    records = [{"lat": 1}, {"lat": 95}, {"lat": "x"}]

    def codes(schema):
        return [[i["code"] for i in issues] for issues in gitsheets.validate_batch(schema, records)]

    assert codes(annotated) == codes(plain)
    with pytest.raises(gitsheets.ConfigError):
        gitsheets.validate_batch({"type": "object", "frobnicate": True}, [{}])
