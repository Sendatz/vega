### Fleet

**You own the fleet: decomposition, supervision, and every verdict. Each PR has one builder. No builder verifies its own PR.**

1. Gate BARE → run `setup.md` as item 0 and finish it before any other item starts.
2. No items named → `svega scout --json`. Take the candidates with a clear payoff and a small scope. Split or sequence any two items that write the same file.
3. Per item, register it and prove it is worth building: a bug follows `bug-fix.md` steps 1-2, planned work follows `change.md` steps 1-2. An item that stops there stays stopped.
4. Spawn every builder in one message per the router's Delegation: one worktree and one branch each, off trunk. Stack a branch only on the item it builds on.
5. Loop until every item is `merged`, `stopped`, or waiting on the operator:
   - Branch pushed → `svega fleet update --id <id> --pushed-sha <remote sha>`. Then `svega fleet audit --json`.
   - An id in `replaceIds` → stop that owner and spawn a fresh builder from its last commit: `svega fleet update --id <id> --owner <new> --attempts <n>`. Third attempt fails → `--stage stopped --stop-reason max-retries`.
   - Builder done → `change.md` steps 5-7 for that item: gate, independent verifier, PR, verdict.
   - A diff deletes a test, adds a suppression, or weakens policy → record `--decision fail`, hold the item, ask the operator for `svega verdict countersign`.
6. Merge granted → `land.md` for each PR with a `pass` verdict. Not granted → stop at verified.
7. Run `svega fleet ketchup`, then `svega fleet metrics`. `svega evolve mine --json` shows a class with 2+ hits → name it in the reply as the next item.

**Reply:** one row per item (stage, gate, verdict and verifier, PR, landed or not), then merged count, first-pass yield, revert rate, cost per merged PR, and every stop with its reason.
