"""Named sources and reference tables from Python (specs/behaviors/sources.md,
specs/behaviors/references.md): reconcile through ``transact``, the moved-pin
check with ``allow_unresolved``, ``sources`` / ``check_sources``, ``follow``,
``read_reference`` and ``reference_usage`` — all run by the shared core."""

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
    GIT_AUTHOR_EMAIL="seed@example.org",
    GIT_COMMITTER_NAME="Seed",
    GIT_COMMITTER_EMAIL="seed@example.org",
)

WORKING = {
    ".gitsheets/invoices.toml": "[gitsheet]\nroot = 'invoices'\npath = '${{ number }}'\n",
    ".gitsheets/deals.toml": (
        "[gitsheet]\nroot = 'deals'\npath = '${{ slug }}'\n\n"
        "[gitsheet.fields.account]\nreference = { source = 'crm', sheet = 'accounts' }\n\n"
        "[gitsheet.fields.links]\nreference = { targets = ['crm:*', 'invoices'] }\n"
    ),
    "invoices/2026-014.toml": 'number = "2026-014"\n',
}

MIRROR = {
    ".gitsheets/accounts.toml": "[gitsheet]\nroot = 'accounts'\npath = '${{ id }}'\n",
    "accounts/a1.toml": 'id = "a1"\nname = "Account one"\n',
    "accounts/a2.toml": 'id = "a2"\nname = "Account two"\n',
}


def _git(args, cwd):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, env=_ENV).stdout.decode().strip()


def _write(d, files):
    for path, text in files.items():
        os.makedirs(os.path.join(d, os.path.dirname(path)), exist_ok=True)
        with open(os.path.join(d, path), "w") as fh:
            fh.write(text)


@pytest.fixture()
def repo():
    d = tempfile.mkdtemp(prefix="gs-src-") + "/repo"
    os.makedirs(d)
    _git(["init", "-q", "-b", "main", d], cwd=os.path.dirname(d))
    _write(d, WORKING)
    _git(["add", "."], cwd=d)
    _git(["commit", "-q", "-m", "seed"], cwd=d)
    _git(["checkout", "-q", "--orphan", "mirror/crm"], cwd=d)
    _git(["rm", "-rq", "--cached", "."], cwd=d)
    for sub in (".gitsheets", "invoices"):
        shutil.rmtree(os.path.join(d, sub))
    _write(d, MIRROR)
    _git(["add", "."], cwd=d)
    _git(["commit", "-q", "-m", "mirror 1"], cwd=d)
    mirror = _git(["rev-parse", "HEAD"], cwd=d)
    _git(["checkout", "-qf", "main"], cwd=d)
    try:
        yield d, mirror
    finally:
        shutil.rmtree(os.path.dirname(d), ignore_errors=True)


def _tx(git_dir, **kw):
    return gitsheets.transact(git_dir, "Reconcile crm", 1_700_000_000, author=("J", "j@example.org"), branch="refs/heads/main", **kw)


def test_reconcile_writes_parent_trailer_and_pin(repo):
    d, mirror = repo
    git_dir = os.path.join(d, ".git")
    before = _git(["rev-parse", "HEAD"], d)
    with _tx(git_dir, reconcile=[("crm", "mirror/crm")]) as tx:
        tx.open_sheet("deals", ".gitsheets/deals.toml")
        tx.upsert("deals", {"slug": "d1", "account": "a1", "links": [{"sheet": "invoices", "key": "2026-014"}]})
    assert tx.result["issues"] == []  # type: ignore[attr-defined]
    info = gitsheets.commit_read(git_dir, "HEAD")
    assert info["parents"] == [before, mirror]
    assert info["trailers"] == [{"key": "Reconciled", "value": f"crm={mirror}"}]
    assert gitsheets.sources(git_dir, "HEAD") == [{"name": "crm", "description": None, "commit": mirror}]
    report = gitsheets.check_sources(git_dir, "HEAD")
    assert report["problems"] == []
    assert report["commit"] == info["hash"]


def test_source_references_resolve_through_the_pin(repo):
    d, mirror = repo
    git_dir = os.path.join(d, ".git")
    with pytest.raises(gitsheets.ValidationError) as e:
        with _tx(git_dir) as tx:
            tx.open_sheet("deals", ".gitsheets/deals.toml")
            tx.upsert("deals", {"slug": "d0", "account": "a1"})
    issue = e.value.issues[0]
    assert issue["target"] == "accounts"
    assert issue["target_source"] == "crm"
    assert "is not declared" in issue["message"]


def test_a_lost_record_refuses_the_reconcile_unless_allowed(repo):
    d, mirror = repo
    git_dir = os.path.join(d, ".git")
    with _tx(git_dir, reconcile=[("crm", mirror)]) as tx:
        tx.open_sheet("deals", ".gitsheets/deals.toml")
        tx.upsert("deals", {"slug": "d1", "account": "a1"})
    pinned_at_one = _git(["rev-parse", "HEAD"], d)
    _git(["checkout", "-qf", "mirror/crm"], d)
    _git(["rm", "-q", "accounts/a1.toml"], d)
    _git(["commit", "-qm", "a1 deleted upstream"], d)
    _git(["checkout", "-qf", "main"], d)

    with pytest.raises(gitsheets.ValidationError) as e:
        with _tx(git_dir, reconcile=[("crm", "mirror/crm")]):
            pass
    assert e.value.code == "reference_unresolved"
    assert [i["record"] for i in e.value.issues] == ["d1"]

    with _tx(git_dir, reconcile=[("crm", "mirror/crm")], allow_unresolved=True) as tx:
        pass
    assert [i["record"] for i in tx.result["issues"]] == ["d1"]  # type: ignore[attr-defined]
    assert [i["record"] for i in gitsheets.check_records(git_dir, "HEAD", "deals")] == ["d1"]
    assert gitsheets.check_records(git_dir, pinned_at_one, "deals") == []


def test_reconcile_invalid(repo):
    d, mirror = repo
    git_dir = os.path.join(d, ".git")
    with pytest.raises(gitsheets.TransactionError) as e:
        with _tx(git_dir, reconcile=[("bad name", mirror)]):
            pass
    assert e.value.code == "reconcile_invalid"


def test_follow_read_reference_and_usage(repo):
    d, mirror = repo
    git_dir = os.path.join(d, ".git")
    with _tx(git_dir, reconcile=[("crm", mirror)]) as tx:
        tx.open_sheet("deals", ".gitsheets/deals.toml")
        tx.upsert("deals", {"slug": "d1", "account": "a1"})
    followed = gitsheets.follow(git_dir, "HEAD", "deals", "d1", "account")
    assert followed == [
        {
            "path": ["account"],
            "target": {"source": "crm", "sheet": "accounts", "key": "a1"},
            "record": {"id": "a1", "name": "Account one"},
        }
    ]
    assert gitsheets.read_reference(git_dir, "HEAD", "accounts", "a2", source="crm") == {
        "source": "crm",
        "sheet": "accounts",
        "key": "a2",
        "record": {"id": "a2", "name": "Account two"},
    }
    assert gitsheets.read_reference(git_dir, "HEAD", "accounts", "zz", source="crm") is None
    usage = gitsheets.reference_usage(git_dir, "HEAD", "accounts", source="crm")
    assert usage == {
        "target": {"source": "crm", "sheet": "accounts"},
        "total": 2,
        "unreferenced": ["a2"],
        "once": [{"key": "a1", "by": {"sheet": "deals", "record": "d1", "path": ["account"]}}],
        "multiple": [],
    }
