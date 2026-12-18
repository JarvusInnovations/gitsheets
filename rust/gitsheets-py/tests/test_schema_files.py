"""Schema files: a sheet schema `$ref` to a JSON file in the tree
(specs/behaviors/validation.md "Schema files", issue #391)."""

from __future__ import annotations

import json
import os
import subprocess

import pytest

import gitsheets

T = 1_700_000_000
AUTHOR = ("Jane Doe", "jane@x.org")

ITEMS = "[gitsheet]\nroot = 'items'\npath = '${{ slug }}'\n\n[gitsheet.schema]\n\"$ref\" = './schemas/item.schema.json'\n"
ITEM_SCHEMA = json.dumps(
    {"type": "object", "required": ["slug"], "properties": {"slug": {"type": "string"}, "n": {"type": "integer"}}}
)


def git(cwd, *args) -> str:
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Seed",
        "GIT_AUTHOR_EMAIL": "seed@x.org",
        "GIT_COMMITTER_NAME": "Seed",
        "GIT_COMMITTER_EMAIL": "seed@x.org",
    }
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True, env=env).stdout.strip()


@pytest.fixture
def repo(tmp_path) -> str:
    path = str(tmp_path / "r")
    git(None, "init", "-q", "-b", "main", path)
    os.makedirs(os.path.join(path, ".gitsheets", "schemas"))
    with open(os.path.join(path, ".gitsheets", "items.toml"), "w") as fh:
        fh.write(ITEMS)
    with open(os.path.join(path, ".gitsheets", "schemas", "item.schema.json"), "w") as fh:
        fh.write(ITEM_SCHEMA)
    git(path, "add", ".")
    git(path, "commit", "-q", "-m", "seed")
    return os.path.join(path, ".git")


def test_transaction_upsert_validates_through_the_file(repo):
    with gitsheets.transact(repo, "add a", T, author=AUTHOR) as tx:
        tx.open_sheet("items", ".gitsheets/items.toml")
        tx.upsert("items", {"slug": "a", "n": 1})
    with pytest.raises(gitsheets.ValidationError):
        with gitsheets.transact(repo, "add b", T, author=AUTHOR) as tx:
            tx.open_sheet("items", ".gitsheets/items.toml")
            tx.upsert("items", {"slug": "b", "n": "x"})


def test_missing_schema_file_is_config_invalid(repo):
    with pytest.raises(gitsheets.ConfigError) as exc:
        with gitsheets.transact(repo, "x", T, author=AUTHOR) as tx:
            tx.write_file(".gitsheets/items.toml", ITEMS.replace("item.schema.json", "missing.json"))
            tx.open_sheet("items", ".gitsheets/items.toml")
    assert exc.value.code == "config_invalid"
    assert ".gitsheets/schemas/missing.json" in str(exc.value)


def test_validate_batch_with_location(repo):
    schema = {"$ref": "./schemas/item.schema.json"}
    where = {"git_dir": repo, "tree_ref": "HEAD", "config_path": ".gitsheets/items.toml"}
    ok, bad = gitsheets.validate_batch(schema, [{"slug": "a", "n": 1}, {"slug": "b", "n": "x"}], **where)
    assert ok == []
    assert bad and bad[0]["path"] == ["n"]


def test_validate_batch_without_location_says_so():
    with pytest.raises(gitsheets.ConfigError) as exc:
        gitsheets.validate_batch({"$ref": "./schemas/item.schema.json"}, [{"slug": "a"}])
    assert exc.value.code == "config_invalid"
    assert "./schemas/item.schema.json" in str(exc.value)


def test_validate_batch_location_args_go_together(repo):
    with pytest.raises(TypeError):
        gitsheets.validate_batch({"type": "object"}, [{}], git_dir=repo)
