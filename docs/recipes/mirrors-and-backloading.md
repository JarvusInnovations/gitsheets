# Mirroring an outside system, and writing back to it

Many repositories hold data that also lives somewhere else: an accounting package, a bank, a time tracker, a CRM. This recipe is a pattern for keeping a faithful copy of such a system in the repository, turning it into your own records, and sending changes back to it. One branch serves all three jobs without the jobs getting in each other's way.

It builds on [named sources and reconcile commits](../references.md). gitsheets provides those. The sync, plan and apply steps below are code you write for your system; gitsheets does not call any outside service.

## Three kinds of branch

| Branch | Holds | Who writes |
| --- | --- | --- |
| `mirror/<system>` | Only what the outside system said, at each pull | Your sync code, and nothing else |
| `change/<system>/<name>` | One proposed change to that system, in the mirror's own shape | A person or an agent |
| The working branch | Your own records | People and applications |

The rule that holds it together: **the mirror is never a staging area.** A proposed edit lives only on a change branch. The working branch reconciles from the mirror alone, so it can never take in a change that has not happened yet.

## The mirror

A mirror is a gitsheets tree of its own, with its own `.gitsheets/` and no history shared with the working branch.

- **Keep it raw.** One sheet per kind of record on the outside system's side, in that system's own shape. Generate each sheet's schema from the system's published one when there is one. Your own rules about what a record should look like belong on the working branch.
- **Write it directly.** Have the sync write records into the mirror as it reads them. A dump to another format with a conversion step afterwards is a second thing to keep correct.
- **Only the sync writes.** No hand edits and no clean-up commits. Its history is then a straight line of pulls, and a mistake is undone by the next pull.
- **One writer.** Run the sync from one place. Two clones that both commit pulls will fork the branch.
- **Commit nothing when nothing changed.** A pull that finds no difference should leave no commit.

### Partition by the transaction's date

A record's key is its path. A reference to the record stores that key, which is what lets gitsheets go straight to the file with no scan. So a change to a field the path is built from moves the record, and references to its old key must be rewritten.

That is a cost to weigh, not a reason to avoid dates. For transactions, partition by the date the transaction takes effect, by year and month:

```toml
# mirror branch: .gitsheets/transactions.toml
[gitsheet]
root = 'transactions'
path = '${{ date: YYYY/MM }}/${{ id }}'
```

- **The effective date is the useful one.** It is how people look for a transaction, and in an archive it is what makes a tree readable. It can be edited upstream, but it rarely is.
- **When it is edited, the record moves.** The next pull shows the move. The reconcile that follows rewrites the references to it, in the same commit as the move comes in.
- **Leave dates out of small lists.** Vendors, customers and accounts go at `${{ id }}` alone.
- **Avoid fields that change often.** A status, an amount or an assignee in the path would move records all the time.

### The outside id should be unique across the sheet

The path is unique. The outside system's id is not guaranteed to be: a faulty pull, or a moved record that left its old copy behind, could file one id under two partitions. Have the sync check for that after each pull, and refuse to commit a pull that fails.

## Into your own records

Declare the mirror as a source on the working branch, and bring each new mirror commit in with a reconcile:

```toml
# working branch: .gitsheets/sources/bank.toml
[source]
description = "The bank's transactions, pulled daily"
ref = "refs/heads/mirror/bank"
```

```bash
git sheet reconcile bank
```

The reconcile commit takes the mirror commit as an additional parent and carries a `Reconciled: bank=<commit>` trailer. Its tree is the working branch's own: no mirror file enters it. Put the record changes that the new mirror commit calls for in that same commit.

Records on the working branch point at the mirror records they stand for with [references](../references.md) that name the source:

```toml
# working branch: .gitsheets/payments.toml
[gitsheet.fields.origin]
reference = { source = 'bank', sheet = 'transactions' }
```

`git sheet usage bank:transactions` then lists every mirror record that is referenced by none of your records, or by more than one. A sync uses that to prove it has accounted for everything it pulled.

`git log --first-parent` on the working branch shows your own line of work and the reconciles, without the mirror's pulls.

## Writing back

A change to the outside system goes through five steps. None of them needs judgment at run time: one script can do all of it.

### 1. Cut a change branch from the mirror

```bash
git switch -c change/bank/fix-vendor-names mirror/bank
```

### 2. Edit in the mirror's shape

Change fields on existing records. Add a new object as a record with a placeholder id, such as `new-vendor-a`, and let other records in the same change refer to it by that placeholder. Fields the outside system accepts but never returns may appear here and nowhere else.

### 3. Compute the plan

Do not write the plan down as a file. Compute it:

1. Take the change branch's diff from its merge base with the mirror.
2. Pull the outside system afresh, onto a scratch branch.
3. Compare each changed field three ways: the base, the change, and what the system says now.
4. If the system moved under any field the change touches, refuse the whole plan.
5. Otherwise turn the diff into an ordered list of calls, and take a hash over that list.

### 4. Get the exact commit approved

Open a pull request from the change branch into the mirror. Title it so nobody merges it by hand. Show the list of calls and the hash. The approval that counts is a named person's review of that exact head commit.

Run the apply where the write credential lives, started by that approval. A continuous integration job with the credential as a secret is a good fit. The person or agent who wrote the change never needs the credential.

### 5. Apply, pull again, and close

1. Pull, compute the plan again, and require the same hash.
2. Send each call once. Stop at the first failure.
3. Pull again.
4. Sort every record that moved between the two pulls into three groups: **planned**, compared field by field with what was proposed; **expected**, the side effects the system always makes, such as its own ledger rows and balances; and **review**, anything else.
5. Write one closing commit on the mirror.

The closing commit is where the two jobs of the mirror meet:

- **Its tree is the second pull.** What the outside system now says, never what you hoped it would say.
- **Its second parent is the change branch's head**, and only when every call landed. The change's own files never enter the mirror's tree. The pull request then shows as merged.
- **Its trailers** carry the plan's hash, who approved and who applied, how many calls were sent and how many failed, and each placeholder id with the real id it became.

```
Apply fix-vendor-names

Sync-Plan: 9c1e0b7a4d2f6e83
Sync-Sent: 12
Sync-Failed: 0
Sync-Review: 0
Sync-Created: new-vendor-a=48213
Approved-By: Sam Rivera <sam@example.com>
```

Make that commit with `git commit-tree`, or with a transaction that names the change head as an additional parent.

**Predict nothing.** It is tempting to work out in advance what side effects a write will have, and to write them into the mirror. Pulling again and classifying what moved is simpler, and it is right by construction.

**A change that lands only in part** gets a closing commit with no second parent, and its pull request stays open. Compute the next plan afresh. It will have a new hash and need a new approval.

**Never send the same thing twice.** Give each object you create a key of your own, stored on the outside system in a memo or a custom field, and have the mirror read it back. Before creating, look for the key.

## A change that starts in your own records

Often the change begins on the working branch: someone creates an invoice there, and it has to exist in the accounting package too. Map that record back into the mirror's shape and build the change branch from it. The rest is the same five steps.

After the apply and the next reconcile, fill in the record's reference to the mirror from the placeholder map in the closing commit. The record's own id never changes.

The commit graph then tells the whole story. The working branch's reconcile has the mirror's closing commit as a parent, and that commit has the change as a parent. From any record you can walk back to the approved change that produced it.

## What to watch for

- **Push the mirror before cutting a change branch.** A change cut from a mirror that is behind will be refused at plan time, because the outside system will look as if it moved.
- **Take a lock** if a scheduled sync and an apply can run at the same moment.
- **Protect the mirror branch** from force pushes and deletion. A rewritten mirror can no longer be reconciled: gitsheets refuses to merge two branches that stood at different versions of it.
- **Do not sync a reconciling branch by replay.** A replay follows first parents only and would drop the link to the mirror. Push the branch or merge it.
