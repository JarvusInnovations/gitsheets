"""The headline deliverable: cross-binding byte-identical proof.

A record written via the **Python** binding and the same logical record written
via the **Node** (napi) binding — both over the same `gitsheets-core` — must
produce byte-identical trees, blobs, and commits. If these ever diverge it means
something binding-specific leaked into the on-disk bytes (a bytes-authority
leak), which is exactly the failure this binding exists to catch.

The Node side is driven through `_node_writer.mjs` (the napi binding). It is
skipped if the napi addon isn't built or `node` is unavailable; CI builds the
addon so the proof runs for real there.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import shutil
import subprocess
import tempfile

import pytest

import gitsheets

_HERE = os.path.dirname(os.path.abspath(__file__))
_NODE_WRITER = os.path.join(_HERE, "_node_writer.mjs")
_NAPI_DIR = os.path.abspath(os.path.join(_HERE, "..", "..", "gitsheets-napi"))
_NAPI_BINDING = os.path.join(_NAPI_DIR, "binding.cjs")


def _napi_built() -> bool:
    if shutil.which("node") is None or not os.path.exists(_NAPI_BINDING):
        return False
    # The compiled addon is gitsheets-core.<triple>.node next to index.js.
    return any(f.endswith(".node") for f in os.listdir(_NAPI_DIR))


pytestmark = pytest.mark.skipif(
    not _napi_built(),
    reason="napi addon not built (run `npm run build` in rust/gitsheets-napi)",
)


def _run_node(*args) -> dict:
    env = dict(os.environ, GITSHEETS_NAPI_BINDING=_NAPI_BINDING)
    proc = subprocess.run(
        ["node", _NODE_WRITER, *args], capture_output=True, env=env, cwd=_HERE
    )
    if proc.returncode != 0:
        raise AssertionError(f"node helper failed: {proc.stderr.decode()}")
    return json.loads(proc.stdout.decode())


def _git(args, cwd=None):
    subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True)


# Fixtures mirrored from _node_writer.mjs — the same logical data in Python
# natives. The byte-identity is the assertion.
PY_FIXTURES = {
    "basic": {"email": "jane@x.org", "slug": "jane", "tags": ["a", "b"], "age": 30},
    "typed": {
        "slug": "jane",
        "count": 7,
        "ratio": 1.5,
        "when": dt.datetime(2026, 6, 26, 12, 0, 0, tzinfo=dt.timezone.utc),
    },
    # Nullish keys are dropped at the marshal boundary in every binding (the
    # 1.x drop semantics, #232). The JS side also carries `bio: undefined`,
    # which Python expresses by never setting the key — same bytes either way.
    "nullish": {
        "slug": "jane",
        "middleName": None,
        "contact": {"email": "jane@x.org", "phone": None},
        "roles": [{"title": "chair", "until": None}],
    },
    # Whole-valued floats, which JS cannot tell from integers (#389).
    "whole_floats": {"slug": "jane", "lat": 0.0, "lon": -75.0, "zero": -0.0, "big": 1e20, "list": [1.0, 2.5]},
}


@pytest.mark.parametrize("fixture", ["basic", "typed", "nullish", "whole_floats"])
def test_tree_and_blob_bytes_identical_across_bindings(fixture):
    """record_write from Python and Node yields identical tree + blob hashes."""
    py_dir = tempfile.mkdtemp(prefix="gs-py-")
    node_dir = tempfile.mkdtemp(prefix="gs-node-")
    try:
        _git(["init", "-q", py_dir])
        _git(["init", "-q", node_dir])
        py = gitsheets.record_write(
            os.path.join(py_dir, ".git"),
            gitsheets.EMPTY_TREE_HASH,
            "people",
            ["jane"],
            [PY_FIXTURES[fixture]],
        )
        node = _run_node("record-write", fixture, os.path.join(node_dir, ".git"))
        assert py["tree_hash"] == node["treeHash"], "tree bytes diverged across bindings"
        assert py["blob_hashes"] == node["blobHashes"], "blob bytes diverged across bindings"
    finally:
        shutil.rmtree(py_dir, ignore_errors=True)
        shutil.rmtree(node_dir, ignore_errors=True)


def test_a_whole_float_survives_a_rewrite_from_either_binding(tmp_path):
    """The flip in #389: Python wrote ``lat = 0.0``, Node rewrote ``lat = 0``."""
    d = str(tmp_path / "r")
    _git(["init", "-q", "-b", "main", d])
    git_dir = os.path.join(d, ".git")
    config = (
        "[gitsheet]\npath = '${{ id }}'\nroot = 'places'\n[gitsheet.schema]\ntype = 'object'\nrequired = ['id']\n"
        "[gitsheet.schema.properties.lat]\ntype = 'number'\n[gitsheet.schema.properties.floor]\ntype = 'integer'\n"
    )

    def write(record):
        with gitsheets.transact(git_dir, "w", 1_700_000_000, author=("S", "s@x.org")) as tx:
            tx.write_file(".gitsheets/places.toml", config)
            tx.open_sheet("places", ".gitsheets/places.toml")
            out = tx.upsert("places", record)["record"]
        return tx.result["commit_hash"], out

    commit, out = write({"id": "a", "lat": 0.0, "floor": 3.0})
    assert commit is not None
    assert out == {"id": "a", "lat": 0, "floor": 3}
    shown = subprocess.run(["git", "show", "main:places/a.toml"], cwd=d, check=True, capture_output=True).stdout
    assert shown == b'floor = 3\nid = "a"\nlat = 0\n'
    # What Node would write for the same record, so neither side flips it.
    assert write({"id": "a", "lat": 0, "floor": 3})[0] is None
    assert write({"id": "a", "lat": 0.0, "floor": 3.0})[0] is None
    # A float filter still finds it.
    found = gitsheets.record_query(git_dir, "main", "places", "${{ id }}", {"lat": 0.0})
    assert [e["path"] for e in found] == ["a"]


def test_commit_bytes_identical_across_bindings():
    """A full upsert→commit produces the same commit hash from both bindings.

    Both bindings start from an identical seed commit (the same repo copied), get
    identical author/committer/time/message/trailers + the same record, so the
    resulting commit object must be byte-identical.
    """
    seed = tempfile.mkdtemp(prefix="gs-seed-")
    _git(["init", "-q", "-b", "main", seed])
    _git(["config", "user.name", "Seed"], cwd=seed)
    _git(["config", "user.email", "seed@x.org"], cwd=seed)
    os.makedirs(os.path.join(seed, ".gitsheets"))
    with open(os.path.join(seed, ".gitsheets", "people.toml"), "w") as fh:
        fh.write("[gitsheet]\npath = '${{ slug }}'\nroot = 'people'\n")
    _git(["add", ".gitsheets/people.toml"], cwd=seed)
    # Fixed identity + date so the seed commit is reproducible (identical in both
    # copies — guaranteed anyway since we copy the dir).
    env = dict(
        os.environ,
        GIT_AUTHOR_DATE="2020-01-01T00:00:00Z",
        GIT_COMMITTER_DATE="2020-01-01T00:00:00Z",
    )
    subprocess.run(
        ["git", "commit", "-q", "-m", "init"], cwd=seed, check=True, capture_output=True, env=env
    )

    py_dir = tempfile.mkdtemp(prefix="gs-py-") + "/repo"
    node_dir = tempfile.mkdtemp(prefix="gs-node-") + "/repo"
    try:
        shutil.copytree(seed, py_dir)
        shutil.copytree(seed, node_dir)

        with gitsheets.transact(
            os.path.join(py_dir, ".git"),
            "people: add jane",
            1_700_000_000,
            offset_minutes=-300,
            author=("Jane Doe", "jane@x.org"),
            branch="refs/heads/main",
            trailers=[("Action", "person.create")],
        ) as tx:
            tx.open_sheet("people", ".gitsheets/people.toml")
            tx.upsert("people", {"slug": "jane", "email": "jane@x.org"})
        py_commit = tx.result["commit_hash"]

        node = _run_node("commit", os.path.join(node_dir, ".git"))

        assert py_commit is not None
        assert py_commit == node["commitHash"], "commit bytes diverged across bindings"
        assert tx.result["tree_hash"] == node["treeHash"]
    finally:
        shutil.rmtree(os.path.dirname(py_dir), ignore_errors=True)
        shutil.rmtree(os.path.dirname(node_dir), ignore_errors=True)
        shutil.rmtree(seed, ignore_errors=True)


def test_attachment_commit_bytes_identical_across_bindings():
    """A record + an attachment staged in one transaction produces the same
    commit from both bindings.

    This is the attachment-staging analogue of the commit-parity proof: the
    record upsert AND the attachment blob are placed into the SAME transaction
    tree (atomic), and the fixed binary attachment content is shared with the
    Node side, so the tree + commit bytes must be byte-identical. If they ever
    diverge, either the blob hashing or the tree placement leaked something
    binding-specific.
    """
    # Fixed binary attachment content — mirrored on the Node side in
    # _node_writer.mjs (commit-attachment op).
    attach_bytes = bytes([0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0xFF, 0x2A])

    seed = tempfile.mkdtemp(prefix="gs-seed-")
    _git(["init", "-q", "-b", "main", seed])
    _git(["config", "user.name", "Seed"], cwd=seed)
    _git(["config", "user.email", "seed@x.org"], cwd=seed)
    os.makedirs(os.path.join(seed, ".gitsheets"))
    with open(os.path.join(seed, ".gitsheets", "people.toml"), "w") as fh:
        fh.write("[gitsheet]\npath = '${{ slug }}'\nroot = 'people'\n")
    _git(["add", ".gitsheets/people.toml"], cwd=seed)
    env = dict(
        os.environ,
        GIT_AUTHOR_DATE="2020-01-01T00:00:00Z",
        GIT_COMMITTER_DATE="2020-01-01T00:00:00Z",
    )
    subprocess.run(
        ["git", "commit", "-q", "-m", "init"], cwd=seed, check=True, capture_output=True, env=env
    )

    py_dir = tempfile.mkdtemp(prefix="gs-py-") + "/repo"
    node_dir = tempfile.mkdtemp(prefix="gs-node-") + "/repo"
    try:
        shutil.copytree(seed, py_dir)
        shutil.copytree(seed, node_dir)

        py_git_dir = os.path.join(py_dir, ".git")
        with gitsheets.transact(
            py_git_dir,
            "people: add jane + avatar",
            1_700_000_000,
            offset_minutes=-300,
            author=("Jane Doe", "jane@x.org"),
            branch="refs/heads/main",
            trailers=[("Action", "person.create")],
        ) as tx:
            tx.open_sheet("people", ".gitsheets/people.toml")
            tx.upsert("people", {"slug": "jane", "email": "jane@x.org"})
            py_blob = gitsheets.write_blob(py_git_dir, attach_bytes)
            tx.set_attachment("people", "jane", "avatar.bin", py_blob)
        py_result = tx.result

        node = _run_node("commit-attachment", os.path.join(node_dir, ".git"))

        assert py_result["commit_hash"] is not None
        assert py_blob == node["blobHash"], "attachment blob bytes diverged across bindings"
        assert py_result["tree_hash"] == node["treeHash"], "tree bytes diverged across bindings"
        assert py_result["commit_hash"] == node["commitHash"], "commit bytes diverged across bindings"
    finally:
        shutil.rmtree(os.path.dirname(py_dir), ignore_errors=True)
        shutil.rmtree(os.path.dirname(node_dir), ignore_errors=True)
        shutil.rmtree(seed, ignore_errors=True)


# A JPEG whose comment, Exif ImageDescription and trailing bytes say "secret
# place", with Exif orientation 6; and the bytes it strips to (SOI, the minimal
# big-endian Exif with orientation 6, EOI). Mirrored in
# test_merge_and_attachment_policy.py and the napi suite.
JPEG_WITH_METADATA = bytes.fromhex(
    "ffd8fffe000e73656372657420706c616365ffe1003b45786966000049492a000800000002000e0102000d"
    "000000260000001201030001000000060000000000000073656372657420706c61636500ffd973656372"
    "657420706c616365"
)
JPEG_STRIPPED = bytes.fromhex(
    "ffd8ffe100224578696600004d4d002a00000008000101120003000000010006000000000000ffd9"
)


def test_stripped_attachment_bytes_identical_across_bindings():
    """The same JPEG written under a stripping policy is stored as the same
    stripped blob, in the same commit, from Python and from Node
    (specs/behaviors/attachments.md "Metadata stripping")."""
    seed = tempfile.mkdtemp(prefix="gs-seed-")
    _git(["init", "-q", "-b", "main", seed])
    _git(["config", "user.name", "Seed"], cwd=seed)
    _git(["config", "user.email", "seed@x.org"], cwd=seed)
    os.makedirs(os.path.join(seed, ".gitsheets"))
    with open(os.path.join(seed, ".gitsheets", "users.toml"), "w") as fh:
        fh.write(
            "[gitsheet]\npath = '${{ slug }}'\nroot = 'users'\n\n[gitsheet.attachments]\n"
            "maxSize = 4096\ntypes = ['image/jpeg']\nmaxCount = 1\n"
        )
    _git(["add", ".gitsheets/users.toml"], cwd=seed)
    env = dict(
        os.environ,
        GIT_AUTHOR_DATE="2020-01-01T00:00:00Z",
        GIT_COMMITTER_DATE="2020-01-01T00:00:00Z",
    )
    subprocess.run(
        ["git", "commit", "-q", "-m", "init"], cwd=seed, check=True, capture_output=True, env=env
    )
    py_dir = tempfile.mkdtemp(prefix="gs-py-") + "/repo"
    node_dir = tempfile.mkdtemp(prefix="gs-node-") + "/repo"
    try:
        shutil.copytree(seed, py_dir)
        shutil.copytree(seed, node_dir)
        py_git_dir = os.path.join(py_dir, ".git")
        with gitsheets.transact(
            py_git_dir,
            "users: jane + photo",
            1_700_000_000,
            author=("Jane Doe", "jane@x.org"),
            branch="refs/heads/main",
        ) as tx:
            tx.open_sheet("users", ".gitsheets/users.toml")
            tx.upsert("users", {"slug": "jane"})
            py_hash = tx.set_attachment(
                "users", "jane", "photo.jpg", gitsheets.write_blob(py_git_dir, JPEG_WITH_METADATA)
            )
        node = _run_node("strip-attachment", os.path.join(node_dir, ".git"), JPEG_WITH_METADATA.hex())
        assert gitsheets.blob_read(py_git_dir, py_hash) == JPEG_STRIPPED
        assert py_hash == node["hash"], "stripped bytes diverged across bindings"
        assert node["size"] == len(JPEG_STRIPPED)
        assert tx.result["commit_hash"] == node["commitHash"], "commit bytes diverged across bindings"
    finally:
        shutil.rmtree(os.path.dirname(py_dir), ignore_errors=True)
        shutil.rmtree(os.path.dirname(node_dir), ignore_errors=True)
        shutil.rmtree(seed, ignore_errors=True)


def test_embedded_engine_comparator_identical_across_bindings():
    """The same definition-embedded JS snippet yields identical results."""
    rule = "return (a.name > b.name) - (a.name < b.name)"
    a = {"name": "amy"}
    b = {"name": "zoe"}
    py = gitsheets.run_comparator(rule, a, b)
    node = _run_node("comparator", rule, json.dumps(a), json.dumps(b))
    assert py == node["result"]


def test_local_time_path_expression_identical_across_bindings(monkeypatch):
    """A path expression reading host local time renders the same path in
    Python and Node with a non-UTC TZ set — both run the deterministic realm
    (specs/rust-core.md "Determinism rule for definition snippets", #362), so
    local-time `Date` methods read UTC on every host."""
    for tz in ("America/New_York", "Asia/Kolkata"):
        _local_time_parity_under(monkeypatch, tz)


def _local_time_parity_under(monkeypatch, tz):
    import time

    monkeypatch.setenv("TZ", tz)
    time.tzset()
    try:
        template = "${{ at.getFullYear() }}/${{ at.getDate() }}/${{ at.getHours() }}/${{ slug }}"
        when = dt.datetime(2026, 3, 4, 2, 6, 7, tzinfo=dt.timezone.utc)
        # New York local time would be 2026-03-03 21:06.
        (py,) = gitsheets.render_paths_batch(template, [{"at": when, "slug": "x"}])
        assert py == "2026/4/2/x"
        node = _run_node(
            "render", template, json.dumps({"at": {"$date": when.isoformat()}, "slug": "x"})
        )
        assert node["core"] == py, "napi core diverged from Python"
        if os.environ.get("CI"):
            assert node["host"] is not None, "CI must build packages/gitsheets/dist for the host leg"
        if node["host"] is not None:
            assert node["host"] == py, "the exported Node Template diverged from the core"
    finally:
        monkeypatch.delenv("TZ")
        time.tzset()


def test_canonical_contract_hash_identical_across_bindings():
    """canonical_contract_hash agrees across Python and Node, and across the
    three input forms (parsed data, JSON text, TOML text) within each binding —
    the identity primitive specs/behaviors/contracts.md builds `contracts-cli`
    and `contracts-consumer-verify` on.
    """
    name = "example.com/c/v1"
    data = {"$id": f"https://{name}", "type": "object"}
    json_text = json.dumps(data)
    toml_text = f"'$id' = 'https://{name}'\ntype = 'object'\n"

    py_data = gitsheets.canonical_contract_hash(data)
    py_json = gitsheets.canonical_contract_hash(json_text, format="json")
    py_toml = gitsheets.canonical_contract_hash(toml_text, format="toml")
    assert py_data == py_json == py_toml

    node_data = _run_node("contract-hash", "data", json.dumps(data))["hash"]
    node_json = _run_node("contract-hash", "json", json_text)["hash"]
    node_toml = _run_node("contract-hash", "toml", toml_text)["hash"]
    assert node_data == node_json == node_toml

    assert py_data == node_data, "contract identity diverged across bindings"


def _init_people_repo(d: str) -> None:
    """A minimal repo with `.gitsheets/people.toml` (no `implements`) committed
    on `main` — the shared fixture both bindings verify against."""
    _git(["init", "-q", "-b", "main", d])
    _git(["config", "user.name", "Seed"], cwd=d)
    _git(["config", "user.email", "seed@x.org"], cwd=d)
    os.makedirs(os.path.join(d, ".gitsheets"))
    with open(os.path.join(d, ".gitsheets", "people.toml"), "w") as fh:
        fh.write("[gitsheet]\npath = '${{ slug }}'\nroot = 'people'\n")
    _git(["add", ".gitsheets/people.toml"], cwd=d)


def test_verify_sheet_contract_structural_pass_report_identical_across_bindings():
    """A rung-2 (structural) conformance report — name/rung/conforming and an
    empty issue set — agrees across Python and Node for the same fixture
    (specs/behaviors/contracts.md 'Consumer verification')."""
    d = tempfile.mkdtemp(prefix="gs-verify-")
    try:
        _init_people_repo(d)
        os.makedirs(os.path.join(d, "people"))
        with open(os.path.join(d, "people", "jane.toml"), "w") as fh:
            fh.write(gitsheets.serialize_records([{"slug": "jane", "email": "jane@x.org"}])[0])
        _git(["add", "people"], cwd=d)
        _git(["commit", "-q", "-m", "init"], cwd=d)

        git_dir = os.path.join(d, ".git")
        doc = {
            "$id": "https://example.com/people/v1",
            "type": "object",
            "required": ["email"],
            "properties": {"email": {"type": "string"}},
        }
        py_report = gitsheets.verify_sheet_contract(git_dir, "HEAD", "people", doc, mode="structural")
        node = _run_node("verify-contract", git_dir, json.dumps(doc), "structural")

        assert node["ok"] is True
        assert py_report["name"] == node["report"]["name"]
        assert py_report["rung"] == node["report"]["rung"]
        assert py_report["conforming"] == node["report"]["conforming"]
        assert py_report["issues"] == node["report"]["issues"] == []
    finally:
        shutil.rmtree(d, ignore_errors=True)


def test_verify_sheet_contract_failure_issue_set_identical_across_bindings():
    """A rung-2 failure's `ContractError` — code, contract name, and the
    per-record issue set (record/code/contract) — agrees across Python and
    Node for the same non-conforming fixture."""
    d = tempfile.mkdtemp(prefix="gs-verify-")
    try:
        _init_people_repo(d)
        os.makedirs(os.path.join(d, "people"))
        for slug, fields in [("jane", {"email": "jane@x.org"}), ("bob", {})]:
            with open(os.path.join(d, "people", f"{slug}.toml"), "w") as fh:
                fh.write(gitsheets.serialize_records([{"slug": slug, **fields}])[0])
        _git(["add", "people"], cwd=d)
        _git(["commit", "-q", "-m", "init"], cwd=d)

        git_dir = os.path.join(d, ".git")
        doc = {
            "$id": "https://example.com/people/v1",
            "type": "object",
            "required": ["email"],
            "properties": {"email": {"type": "string"}},
        }
        with pytest.raises(gitsheets.ContractError) as ei:
            gitsheets.verify_sheet_contract(git_dir, "HEAD", "people", doc)
        py_err = ei.value

        node = _run_node("verify-contract", git_dir, json.dumps(doc))

        assert node["ok"] is False
        assert py_err.code == node["code"] == "contract_unsatisfied"
        assert py_err.contract == node["contract"] == "example.com/people/v1"

        py_issue_set = {(i["record"], i["code"], i["contract"]) for i in py_err.issues}
        node_issue_set = {(i["record"], i["code"], i["contract"]) for i in node["issues"]}
        assert py_issue_set == node_issue_set == {("bob", "required", "example.com/people/v1")}
    finally:
        shutil.rmtree(d, ignore_errors=True)


# ── default-branch binding parity ─────────────────────────────────────────────
# specs/behaviors/default-branch.md "Python binding": the same clone, env, and
# git config bind identically from openRepo and resolve_binding — git dir,
# branch (or detached null/None), submodule — and a refused binding is the
# same error class and code from both.


def _node_bind(git_dir: str, opts: dict, env: dict) -> dict:
    proc = subprocess.run(
        ["node", _NODE_WRITER, "bind", git_dir, json.dumps(opts)],
        capture_output=True,
        env=dict(env, GITSHEETS_NAPI_BINDING=_NAPI_BINDING),
        cwd=_HERE,
    )
    if proc.returncode != 0:
        raise AssertionError(f"node helper failed: {proc.stderr.decode()}")
    out = json.loads(proc.stdout.decode())
    if out.get("skipped"):
        pytest.skip("packages/gitsheets/dist not built (npm run build -w gitsheets)")
    return out


def _py_bind(git_dir: str, opts: dict) -> dict:
    kwargs = {k: (False if v is None else v) for k, v in opts.items()}
    try:
        b = gitsheets.resolve_binding(git_dir, **kwargs)
    except gitsheets.GitsheetsError as err:
        return {"ok": False, "name": type(err).__name__, "code": err.code}
    return {"ok": True, "gitDir": b.git_dir, "branch": b.branch, "submodule": b.submodule}


def test_default_branch_binding_identical_across_bindings(tmp_path, monkeypatch):
    for key in ("GITSHEETS_BRANCH", "GITSHEETS_SUBMODULE", "GITSHEETS_STAGE_POINTER", "GIT_DIR"):
        monkeypatch.delenv(key, raising=False)
    global_cfg = tmp_path / "gitconfig-global"
    global_cfg.write_text("")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(global_cfg))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    for k, v in (("NAME", "Seed"), ("EMAIL", "seed@x.org")):
        monkeypatch.setenv(f"GIT_AUTHOR_{k}", v)
        monkeypatch.setenv(f"GIT_COMMITTER_{k}", v)

    def repo(name):
        d = str(tmp_path / name)
        _git(["init", "-q", "-b", "main", d])
        _git(["commit", "-q", "--allow-empty", "-m", "seed"], cwd=d)
        return d

    plain = repo("plain")
    _git(["tag", "v1"], cwd=plain)
    _git(["remote", "add", "origin", "https://example.invalid/x.git"], cwd=plain)
    _git(["update-ref", "refs/remotes/origin/remote-only", "HEAD"], cwd=plain)
    data = repo("data-origin")
    sup = repo("super")
    _git(["-c", "protocol.file.allow=always", "submodule", "add", "-q", data, "data"], cwd=sup)
    _git(["config", "gitsheets.branch", "records"], cwd=os.path.join(sup, "data"))
    detached = repo("detached")
    _git(["checkout", "-q", "--detach"], cwd=detached)

    # (label, git dir, opts — None = opt out, env, local config)
    cases = [
        ("head", plain, {}, {}, {}),
        ("config", plain, {}, {}, {"gitsheets.branch": "data"}),
        ("env over config", plain, {}, {"GITSHEETS_BRANCH": "envb"}, {"gitsheets.branch": "data"}),
        ("empty env is unset", plain, {}, {"GITSHEETS_BRANCH": ""}, {"gitsheets.branch": "data"}),
        ("option", plain, {"branch": "refs/heads/opt"}, {"GITSHEETS_BRANCH": "envb"}, {}),
        ("opt-out", plain, {"branch": None}, {"GITSHEETS_BRANCH": "envb"}, {"gitsheets.branch": "data"}),
        ("tag refused", plain, {"branch": "v1"}, {}, {}),
        ("tag ref refused", plain, {"branch": "refs/tags/v1"}, {}, {}),
        ("remote-only refused", plain, {}, {"GITSHEETS_BRANCH": "remote-only"}, {}),
        ("detached", detached, {}, {}, {}),
        ("submodule config", sup, {}, {}, {"gitsheets.submodule": "./data/"}),
        ("submodule env", sup, {}, {"GITSHEETS_SUBMODULE": "data"}, {}),
        ("submodule branch opt-out", sup, {"branch": None}, {"GITSHEETS_SUBMODULE": "data"}, {}),
        ("submodule opt-out", sup, {"submodule": None}, {"GITSHEETS_SUBMODULE": "data"}, {}),
        ("not a submodule", sup, {}, {"GITSHEETS_SUBMODULE": "nope"}, {}),
        ("bad submodule path", sup, {"submodule": "../x"}, {}, {}),
    ]
    for label, d, opts, env, config in cases:
        for key, value in config.items():
            _git(["config", key, value], cwd=d)
        with monkeypatch.context() as m:
            for key, value in env.items():
                m.setenv(key, value)
            node = _node_bind(os.path.join(d, ".git"), opts, dict(os.environ))
            py = _py_bind(os.path.join(d, ".git"), opts)
        for key in config:
            _git(["config", "--unset", key], cwd=d)
        if node.get("ok"):
            node["gitDir"] = os.path.realpath(node["gitDir"])
            py["gitDir"] = os.path.realpath(py["gitDir"])
        assert py == node, label
        refused = "refused" in label or label.startswith(("not a", "bad"))
        assert node["ok"] is not refused, (label, node)


def test_commit_shape_bytes_identical_across_bindings():
    """An empty commit with an additional parent and its replacement are byte-identical
    from both bindings (also_parents / allow_empty / replace)."""
    seed = tempfile.mkdtemp(prefix="gs-seed-")
    _git(["init", "-q", "-b", "main", seed])
    env = dict(
        os.environ,
        GIT_AUTHOR_DATE="2020-01-01T00:00:00Z",
        GIT_COMMITTER_DATE="2020-01-01T00:00:00Z",
        GIT_AUTHOR_NAME="Seed",
        GIT_AUTHOR_EMAIL="seed@x.org",
        GIT_COMMITTER_NAME="Seed",
        GIT_COMMITTER_EMAIL="seed@x.org",
    )
    subprocess.run(["git", "commit", "-q", "--allow-empty", "-m", "init"], cwd=seed, check=True, capture_output=True, env=env)
    extra = subprocess.run(
        ["git", "commit-tree", "-m", "world", "4b825dc642cb6eb9a060e54bf8d69288fbee4904"],
        cwd=seed, check=True, capture_output=True, env=env,
    ).stdout.decode().strip()

    py_dir = tempfile.mkdtemp(prefix="gs-py-") + "/repo"
    node_dir = tempfile.mkdtemp(prefix="gs-node-") + "/repo"
    try:
        shutil.copytree(seed, py_dir)
        shutil.copytree(seed, node_dir)
        git_dir = os.path.join(py_dir, ".git")
        with gitsheets.transact(
            git_dir, "cycle 1", 1_700_000_000, offset_minutes=-300,
            author=("Loop", "loop@x.org"), branch="refs/heads/main",
            trailers=[("State", "0")], also_parents=[extra], allow_empty=True,
        ) as tx:
            pass
        first = tx.result["commit_hash"]
        with gitsheets.transact(
            git_dir, "cycle 1", 1_700_000_000, offset_minutes=-300,
            author=("Loop", "loop@x.org"), branch="refs/heads/main",
            trailers=[("State", "1")], replace=first, allow_empty=True,
        ) as tx2:
            pass

        node = _run_node("commit-shape", os.path.join(node_dir, ".git"), extra)
        assert first == node["first"]
        assert tx2.result["commit_hash"] == node["second"]
        assert tx2.result["replaced_commit_hash"] == node["replaced"] == first
    finally:
        shutil.rmtree(os.path.dirname(py_dir), ignore_errors=True)
        shutil.rmtree(os.path.dirname(node_dir), ignore_errors=True)
        shutil.rmtree(seed, ignore_errors=True)


REPEATED_TRAILERS = [
    ("Action", "record.write"),
    ("Subject-Type", "people"),
    ("Subject-Id", "jane"),
    ("Subject-Type", "events"),
    ("Subject-Id", "2026/meetup"),
]


def test_repeated_trailer_keys_identical_across_bindings():
    """Trailers that repeat a key are written in order, byte-identically, from
    both bindings (specs/behaviors/transactions.md "Repeated keys and order")."""
    seed = tempfile.mkdtemp(prefix="gs-seed-")
    _git(["init", "-q", "-b", "main", seed])
    env = dict(
        os.environ,
        GIT_AUTHOR_DATE="2020-01-01T00:00:00Z",
        GIT_COMMITTER_DATE="2020-01-01T00:00:00Z",
        GIT_AUTHOR_NAME="Seed",
        GIT_AUTHOR_EMAIL="seed@x.org",
        GIT_COMMITTER_NAME="Seed",
        GIT_COMMITTER_EMAIL="seed@x.org",
    )
    subprocess.run(["git", "commit", "-q", "--allow-empty", "-m", "init"], cwd=seed, check=True, capture_output=True, env=env)
    py_dir = tempfile.mkdtemp(prefix="gs-py-") + "/repo"
    node_dir = tempfile.mkdtemp(prefix="gs-node-") + "/repo"
    try:
        shutil.copytree(seed, py_dir)
        shutil.copytree(seed, node_dir)
        git_dir = os.path.join(py_dir, ".git")
        with gitsheets.transact(
            git_dir, "two changes", 1_700_000_000, offset_minutes=-300,
            author=("Loop", "loop@x.org"), branch="refs/heads/main",
            trailers=REPEATED_TRAILERS, allow_empty=True,
        ) as tx:
            pass
        node = _run_node("repeated-trailers", os.path.join(node_dir, ".git"))
        assert tx.result["commit_hash"] == node["commitHash"]
        info = gitsheets.commit_read(git_dir)
        assert info["trailers"] == [{"key": k, "value": v} for k, v in REPEATED_TRAILERS]
    finally:
        shutil.rmtree(os.path.dirname(py_dir), ignore_errors=True)
        shutil.rmtree(os.path.dirname(node_dir), ignore_errors=True)
        shutil.rmtree(seed, ignore_errors=True)


def test_merge_commit_bytes_identical_across_bindings():
    """A refused fast-forward with repeated trailers writes the same merge
    commit from both bindings (specs/behaviors/merge.md "Merge commits")."""
    seed = tempfile.mkdtemp(prefix="gs-seed-")
    _git(["init", "-q", "-b", "main", seed])
    env = dict(
        os.environ,
        GIT_AUTHOR_DATE="2020-01-01T00:00:00Z",
        GIT_COMMITTER_DATE="2020-01-01T00:00:00Z",
        GIT_AUTHOR_NAME="Seed",
        GIT_AUTHOR_EMAIL="seed@x.org",
        GIT_COMMITTER_NAME="Seed",
        GIT_COMMITTER_EMAIL="seed@x.org",
    )
    run = lambda *a: subprocess.run(["git", *a], cwd=seed, check=True, capture_output=True, env=env)  # noqa: E731
    run("commit", "-q", "--allow-empty", "-m", "init")
    run("checkout", "-q", "-b", "import")
    with open(os.path.join(seed, "note.txt"), "w") as fh:
        fh.write("hi\n")
    run("add", "note.txt")
    run("commit", "-q", "-m", "theirs")
    run("checkout", "-q", "main")
    py_dir = tempfile.mkdtemp(prefix="gs-py-") + "/repo"
    node_dir = tempfile.mkdtemp(prefix="gs-node-") + "/repo"
    try:
        shutil.copytree(seed, py_dir)
        shutil.copytree(seed, node_dir)
        r = gitsheets.merge_sheets(
            os.path.join(py_dir, ".git"), "refs/heads/main", "import", 1_700_000_000, offset_minutes=-300,
            fast_forward=False, message="Accept submission 3f9c", trailers=REPEATED_TRAILERS,
            author=("jane", "jane@noreply.invalid"),
        )
        node = _run_node("merge-no-ff", os.path.join(node_dir, ".git"))
        assert r["outcome"] == node["outcome"] == "merged"
        assert r["commit"] == node["commit"]
    finally:
        shutil.rmtree(os.path.dirname(py_dir), ignore_errors=True)
        shutil.rmtree(os.path.dirname(node_dir), ignore_errors=True)
        shutil.rmtree(seed, ignore_errors=True)
