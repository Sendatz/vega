### Fleet

**You own the fleet: decomposition, supervision, and every verdict. Each PR has one builder. No builder verifies its own PR.**

1. Check setup is `built-in-only` → run `setup.md` as item 0 and finish it before any other item starts.
2. No items named → `svega scout --json`. Take the candidates with a clear payoff and a small scope. Split or sequence any two items that write the same file.
3. Per item, register it and prove it is worth building: a bug follows `bug-fix.md` steps 1-2, planned work follows `change.md` steps 1-2. An item that stops there stays stopped.
4. Spawn every builder in one message per the router's Delegation: one worktree and one branch each, off trunk. Stack a branch only on the item it builds on.
5. Loop on `svega work next` until every item is `merged`, `stopped`, or waiting on the operator:
   - The engine observes remotes, CI, and branch heads automatically on `svega work status` and `svega work next`.
   - Stuck item → spawn a fresh builder from its last commit.
   - Builder done → `change.md` steps 5-7 for that item: `svega work gate <id>`, independent verifier, PR, `svega work verdict <id>`.
   - A diff deletes a test, adds a suppression, or weakens policy → record `--fail`, hold the item, ask the operator for `svega verdict countersign`.
6. Merge granted → `land.md` for each item in `verified`. Not granted → stop at `verified`.
7. Run `svega work status`. `svega evolve mine --json` shows a class with 2+ hits → name it in the reply as the next item.

**Reply:** one row per item (stage, gate, verdict and verifier, PR, landed or not), then merged count, first-pass verify rate, strong-repro ratio, and every stop with its reason.
