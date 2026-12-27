"""Record checks and generated ids from Python (specs/behaviors/checks.md,
specs/behaviors/generated-ids.md), and their parity with the Node binding."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile

import pytest

import gitsheets
from test_cross_binding import _napi_built, _run_node

LEDGER = """[gitsheet]
root = 'ledger'
path = '${{ id }}'

[gitsheet.fields.id]
generate = 'microid'

[gitsheet.fields.uid]
generate = 'ulid'

[[gitsheet.checks]]
name = 'balanced'
expr = 'lines.reduce((s, l) => s + l, 0) === 0'
message = 'lines must sum to zero'

[[gitsheet.checks]]
name = 'throws'
expr = 'lines[1].toString() !== ""'
"""
CHECKS = [{"name": "balanced", "expr": "lines.reduce((s, l) => s + l, 0) === 0"}]
MICROID = re.compile(r"^[0-9a-hjkmnp-tv-z]{8}$")

_ENV = dict(
    os.environ,
    GIT_AUTHOR_NAME="Seed",
    GIT_AUTHOR_EMAIL="seed@x.org",
    GIT_COMMITTER_NAME="Seed",
    GIT_COMMITTER_EMAIL="seed@x.org",
    GIT_AUTHOR_DATE="1600000000 +0000",
    GIT_COMMITTER_DATE="1600000000 +0000",
)


def _git(args, cwd=None):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, env=_ENV).stdout.decode()


@pytest.fixture()
def repo():
    parent = tempfile.mkdtemp(prefix="gs-checks-")
    d = parent + "/repo"
    _git(["init", "-q", "-b", "main", d])
    os.makedirs(d + "/.gitsheets")
    with open(d + "/.gitsheets/ledger.toml", "w") as fh:
        fh.write(LEDGER)
    _git(["add", "."], cwd=d)
    _git(["commit", "-q", "-m", "seed"], cwd=d)
    try:
        yield d
    finally:
        shutil.rmtree(parent, ignore_errors=True)


def _tx(git_dir, **kwargs):
    return gitsheets.transact(git_dir, "x", 1_700_000_000, author=("J", "j@x.org"), branch="refs/heads/main", **kwargs)


def test_every_failing_check_is_reported_and_nothing_is_written(repo):
    git_dir = os.path.join(repo, ".git")
    head = _git(["rev-parse", "HEAD"], repo)
    with pytest.raises(gitsheets.ValidationError) as e:
        with _tx(git_dir) as tx:
            tx.open_sheet("ledger", ".gitsheets/ledger.toml")
            tx.upsert("ledger", {"lines": [1]})
    assert e.value.code == "validation_failed"
    first, second = e.value.issues
    assert (first["source"], first["code"], first["message"], first["path"]) == (
        "check",
        "balanced",
        "lines must sum to zero",
        [],
    )
    assert second["code"] == "throws"
    assert second["message"].startswith('check "throws" failed (the check threw TypeError')
    assert _git(["rev-parse", "HEAD"], repo) == head


def test_a_create_returns_the_full_record_and_an_update_generates_nothing(repo):
    git_dir = os.path.join(repo, ".git")
    seen = []

    def validator(record):
        seen.append(record["id"])
        return record

    with _tx(git_dir) as tx:
        tx.open_sheet("ledger", ".gitsheets/ledger.toml")
        with pytest.raises(gitsheets.PathTemplateError):
            tx.will_change("ledger", {"lines": [0, 0]})
        first = tx.upsert("ledger", {"lines": [1, -1]}, validate=validator)
        second = tx.upsert("ledger", {"id": "", "lines": [2, -2]})
        own = tx.upsert("ledger", {"id": "mine", "lines": [3, -3]})
        again = tx.upsert("ledger", {"id": "mine", "lines": [4, -4]})
    assert MICROID.match(first["path"]) and first["path"] != second["path"]
    assert seen == [first["path"]], "the validator saw the filled record"
    assert first["record"]["id"] == first["path"]
    assert len(own["record"]["uid"]) == 26
    assert again["record"] == {"id": "mine", "lines": [4, -4]}
    assert _git(["show", f"HEAD:ledger/{second['path']}.toml"], repo).count(second["path"]) == 1


def test_a_taken_path_is_drawn_again_until_the_draws_run_out(repo):
    git_dir = os.path.join(repo, ".git")
    tx = gitsheets.CoreTransaction.begin(
        git_dir, "x", 1_700_000_000, author=("J", "j@x.org"), id_clock_ms=1_577_836_860_000, id_entropy=bytes([7])
    )
    try:
        tx.open_sheet("ledger", ".gitsheets/ledger.toml", ".", "")
        compiled = tx.snippet_count("ledger")
        c = tx.prepare_upsert("ledger", {"lines": [0, 0]})
        assert c["path"].startswith("00001") and c["generated"]["id"] == c["path"]
        tx.stage_upsert("ledger")
        for record, opts in (({"lines": [0, 0]}, {}), ({"id": c["path"], "lines": [0, 0]}, {"must_create": True})):
            with pytest.raises(gitsheets.TransactionError) as e:
                tx.prepare_upsert("ledger", record, **opts)
            assert (e.value.code, e.value.status) == ("id_generation_failed", 409)
        assert tx.snippet_count("ledger") == compiled
    finally:
        tx.discard()


def test_validate_batch_and_check_records_run_checks(repo):
    git_dir = os.path.join(repo, ".git")
    ok, bad = gitsheets.validate_batch({}, [{"lines": [1, -1]}, {"lines": [1]}], checks=CHECKS)
    assert ok == []
    assert [(i["source"], i["message"]) for i in bad] == [("check", 'check "balanced" failed')]
    with pytest.raises(gitsheets.ConfigError):
        gitsheets.validate_batch({}, [], checks=[{"name": "x", "expr": "("}])

    os.makedirs(repo + "/ledger")
    with open(repo + "/ledger/old.toml", "w") as fh:
        fh.write('id = "old"\nlines = [ 1, 1 ]\n')
    _git(["add", "."], cwd=repo)
    _git(["commit", "-q", "-m", "by hand"], cwd=repo)
    for references in (True, False):
        issues = gitsheets.check_records(git_dir, "HEAD", "ledger", references=references)
        assert [(i["record"], i["code"]) for i in issues] == [("old", "balanced")]


def _commit_ledger(git_dir):
    """Mirrored in _node_writer.mjs (`checks-and-ids`)."""
    tx = gitsheets.CoreTransaction.begin(
        git_dir,
        "ledger",
        1_700_000_000,
        author=("Jane Doe", "jane@x.org"),
        branch="refs/heads/main",
        id_clock_ms=1_700_000_123_456,
        id_entropy=bytes(range(256)),
    )
    tx.open_sheet("ledger", ".gitsheets/ledger.toml", ".", "")
    paths = []
    for n in (1, 2, 3, 4):
        paths.append(tx.prepare_upsert("ledger", {"lines": [n, -n]})["path"])
        tx.stage_upsert("ledger")
    with pytest.raises(gitsheets.ValidationError) as e:
        tx.prepare_upsert("ledger", {"lines": [1]})
    issues = [{k: i[k] for k in ("path", "message", "source", "code")} for i in e.value.issues]
    r = tx.finalize()
    return {"paths": paths, "commitHash": r["commit_hash"], "treeHash": r["tree_hash"], "issues": issues}


@pytest.mark.skipif(not _napi_built(), reason="napi addon not built (run `npm run build` in rust/gitsheets-napi)")
def test_ids_bytes_and_issues_are_identical_across_bindings(repo):
    copy = repo + "-node"
    shutil.copytree(repo, copy)
    py = _commit_ledger(os.path.join(repo, ".git"))
    node = _run_node("checks-and-ids", os.path.join(copy, ".git"))
    assert py == node
    assert len(set(py["paths"])) == 4
