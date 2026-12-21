"""Merge commits, the merge's reference pass, and the attachment policy from
Python: all run in the shared core, so Python gets Node's behaviour, codes and
issues (specs/behaviors/merge.md "Merge commits", specs/behaviors/references.md
"On merge", specs/behaviors/attachments.md "Attachment policy")."""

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

ORGS = "[gitsheet]\nroot = 'orgs'\npath = '${{ slug }}'\n"
MEMBERS = "[gitsheet]\nroot = 'members'\npath = '${{ slug }}'\n\n[gitsheet.fields.org]\nreference = { sheet = 'orgs' }\n"
PNG = bytes([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])


def _git(args, cwd, **kw) -> str:
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, env=_ENV, **kw).stdout.decode().strip()


def _write(d, files):
    for path, text in files.items():
        os.makedirs(os.path.join(d, os.path.dirname(path)), exist_ok=True)
        with open(os.path.join(d, path), "w") as fh:
            fh.write(text)


@pytest.fixture()
def repo():
    """main: orgs city + septa, member jane of city; `import` at the same commit."""
    d = tempfile.mkdtemp(prefix="gs-merge-") + "/repo"
    os.makedirs(d)
    _git(["init", "-q", "-b", "main", d], cwd=os.path.dirname(d))
    _write(d, {
        ".gitsheets/orgs.toml": ORGS,
        ".gitsheets/members.toml": MEMBERS,
        "orgs/city.toml": 'slug = "city"\n',
        "orgs/septa.toml": 'slug = "septa"\n',
        "members/jane.toml": 'org = "city"\nslug = "jane"\n',
    })
    _git(["add", "."], cwd=d)
    _git(["commit", "-q", "-m", "seed"], cwd=d)
    _git(["branch", "import"], cwd=d)
    try:
        yield d
    finally:
        shutil.rmtree(os.path.dirname(d), ignore_errors=True)


def _commit_on(d, branch, files, message, remove=()):
    _git(["checkout", "-q", branch], cwd=d)
    _write(d, files)
    for path in remove:
        _git(["rm", "-q", path], cwd=d)
    _git(["add", "."], cwd=d)
    _git(["commit", "-q", "-m", message], cwd=d)
    _git(["checkout", "-q", "main"], cwd=d)
    return _git(["rev-parse", branch], cwd=d)


def _merge(d, **kw):
    return gitsheets.merge_sheets(os.path.join(d, ".git"), "refs/heads/main", "import", 1_700_000_000, **kw)


def test_fast_forward_false_writes_a_merge_commit_with_trailers(repo):
    base = _git(["rev-parse", "main"], cwd=repo)
    theirs = _commit_on(repo, "import", {"orgs/new.toml": 'slug = "new"\n'}, "theirs")
    pairs = [("Action", "submission.accept"), ("Subject-Id", "a"), ("Subject-Id", "b")]
    r = _merge(repo, fast_forward=False, message="Accept", trailers=pairs, author=("jane", "jane@noreply.invalid"))
    assert r["outcome"] == "merged"
    assert r["issues"] == []
    assert r["base"] == base
    assert _git(["log", "-1", "--format=%P", "main"], cwd=repo) == f"{base} {theirs}"
    info = gitsheets.commit_read(os.path.join(repo, ".git"), r["commit"])
    assert info["trailers"] == [{"key": k, "value": v} for k, v in pairs]
    assert info["author"]["name"] == "jane"
    assert info["committer"]["name"] == "jane"


def test_fast_forward_is_the_default_and_bad_trailers_refuse(repo):
    theirs = _commit_on(repo, "import", {"orgs/new.toml": 'slug = "new"\n'}, "theirs")
    with pytest.raises(gitsheets.TransactionError) as e:
        _merge(repo, trailers=[("bad key", "v")])
    assert e.value.code == "trailer_invalid"
    assert _merge(repo, trailers=[("Action", "unused")])["outcome"] == "fast-forward"
    assert _git(["rev-parse", "main"], cwd=repo) == theirs


def test_a_dangling_combination_is_refused_and_the_dry_run_reports_it(repo):
    ours = _commit_on(repo, "main", {}, "ours drops septa", remove=["orgs/septa.toml"])
    _commit_on(repo, "import", {"members/bob.toml": 'org = "septa"\nslug = "bob"\n'}, "theirs adds bob")
    with pytest.raises(gitsheets.ValidationError) as e:
        _merge(repo)
    assert e.value.code == "reference_unresolved"
    assert e.value.status == 422
    assert [(i["record"], i["path"], i["value"]) for i in e.value.issues] == [("bob", ["org"], "septa")]
    assert _git(["rev-parse", "main"], cwd=repo) == ours
    dry = _merge(repo, commit=False)
    assert dry["outcome"] == "dry-run"
    assert [(i["record"], i["source"]) for i in dry["issues"]] == [("bob", "reference")]
    assert _git(["rev-parse", "main"], cwd=repo) == ours


# metadata kept: the refusal fixtures are signatures, not whole files.
POLICY = "[gitsheet]\nroot = 'users'\npath = '${{ slug }}'\n\n[gitsheet.attachments]\nmaxSize = 16\ntypes = ['image/png']\nmaxCount = 1\nmetadata = 'keep'\n"

# Mirrored from test_cross_binding.py: a JPEG with "secret place" metadata and
# Exif orientation 6, and what it strips to.
JPEG_WITH_METADATA = bytes.fromhex(
    "ffd8fffe000e73656372657420706c616365ffe1003b45786966000049492a000800000002000e0102000d"
    "000000260000001201030001000000060000000000000073656372657420706c61636500ffd973656372"
    "657420706c616365"
)
JPEG_STRIPPED = bytes.fromhex(
    "ffd8ffe100224578696600004d4d002a00000008000101120003000000010006000000000000ffd9"
)


@pytest.fixture()
def policy_repo():
    d = tempfile.mkdtemp(prefix="gs-policy-") + "/repo"
    os.makedirs(d)
    _git(["init", "-q", "-b", "main", d], cwd=os.path.dirname(d))
    _write(d, {".gitsheets/users.toml": POLICY})
    _git(["add", "."], cwd=d)
    _git(["commit", "-q", "-m", "seed"], cwd=d)
    try:
        yield os.path.join(d, ".git")
    finally:
        shutil.rmtree(os.path.dirname(d), ignore_errors=True)


def test_attachment_policy_refusals(policy_repo):
    gd = policy_repo
    png = gitsheets.write_blob(gd, PNG)
    big = gitsheets.write_blob(gd, PNG + bytes(9))
    with gitsheets.transact(gd, "policy", 1_700_000_000, author=("J", "j@x.org"), branch="refs/heads/main") as tx:
        tx.open_sheet("users", ".gitsheets/users.toml", ".", "")
        tx.upsert("users", {"slug": "jane"})
        for name, blob, code, status, key in [
            ("a.gif", png, "attachment_type_refused", 415, "types"),
            ("a.jpg", png, "attachment_type_refused", 415, "types"),
            ("big.png", big, "attachment_too_large", 413, "maxSize"),
        ]:
            with pytest.raises(gitsheets.ValidationError) as e:
                tx.set_attachment("users", "jane", name, blob)
            assert (e.value.code, e.value.status) == (code, status)
            assert e.value.issues[0]["source"] == "attachment"
            assert e.value.issues[0]["code"] == key
            assert e.value.issues[0]["path"] == [name]
            assert e.value.issues[0]["record"] == "jane"
        tx.set_attachment("users", "jane", "a.png", png)
        with pytest.raises(gitsheets.ValidationError) as e:
            tx.set_attachments("users", "jane", {"b.png": png})
        assert (e.value.code, e.value.status) == ("attachment_count_exceeded", 422)
        tx.set_attachment("users", "jane", "a.png", png)  # replacing never fails the count
        assert list(tx.get_attachments("users", "jane")) == ["a.png"]
    assert tx.result["commit_hash"] is not None


def test_a_malformed_policy_is_config_invalid(policy_repo):
    gd = policy_repo
    d = os.path.dirname(gd)
    _write(d, {".gitsheets/users.toml": POLICY.replace("maxCount = 1", "maxCount = 0")})
    _git(["commit", "-q", "-am", "bad policy"], cwd=d)
    with pytest.raises(gitsheets.ConfigError) as e:
        with gitsheets.transact(gd, "x", 1_700_000_000, author=("J", "j@x.org"), branch="refs/heads/main") as tx:
            tx.open_sheet("users", ".gitsheets/users.toml", ".", "")
    assert e.value.code == "config_invalid"
    assert "gitsheet.attachments.maxCount must be a positive integer" in str(e.value)


def _policy(gd, metadata_line):
    d = os.path.dirname(gd)
    _write(d, {".gitsheets/users.toml": POLICY.replace("maxSize = 16", "maxSize = 4096")
               .replace("'image/png'", "'image/jpeg'").replace("metadata = 'keep'\n", metadata_line)})
    _git(["commit", "-q", "-am", "jpeg policy"], cwd=d)


def test_a_policy_strips_metadata_by_default_and_returns_the_stored_hash(policy_repo):
    gd = policy_repo
    _policy(gd, "")
    given = gitsheets.write_blob(gd, JPEG_WITH_METADATA)
    with gitsheets.transact(gd, "strip", 1_700_000_000, author=("J", "j@x.org"), branch="refs/heads/main") as tx:
        tx.open_sheet("users", ".gitsheets/users.toml", ".", "")
        tx.upsert("users", {"slug": "jane"})
        stored = tx.set_attachments("users", "jane", {"a.jpg": given})
        assert stored == {"a.jpg": gitsheets.write_blob(gd, JPEG_STRIPPED)}
        assert stored["a.jpg"] != given
        assert tx.get_attachment("users", "jane", "a.jpg") == stored["a.jpg"]
        with pytest.raises(gitsheets.ValidationError) as e:
            tx.set_attachment("users", "jane", "b.jpg", gitsheets.write_blob(gd, JPEG_WITH_METADATA[:10]))
        assert (e.value.code, e.value.status) == ("attachment_malformed", 422)
        assert e.value.issues[0]["code"] == "metadata"
        assert e.value.issues[0]["path"] == ["b.jpg"]
    assert gitsheets.blob_read(gd, stored["a.jpg"]) == JPEG_STRIPPED


def test_metadata_keep_stores_the_given_bytes(policy_repo):
    gd = policy_repo
    _policy(gd, "metadata = 'keep'\n")
    given = gitsheets.write_blob(gd, JPEG_WITH_METADATA)
    with gitsheets.transact(gd, "keep", 1_700_000_000, author=("J", "j@x.org"), branch="refs/heads/main") as tx:
        tx.open_sheet("users", ".gitsheets/users.toml", ".", "")
        tx.upsert("users", {"slug": "jane"})
        assert tx.set_attachment("users", "jane", "a.jpg", given) == given
