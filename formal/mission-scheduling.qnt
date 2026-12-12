module MissionScheduling {
  // Jobs: 0 -> 1 (dependency), 1 -> 2 (dependency), 3 independent; jobs 2 and 3 share a resource.
  // State per job: 0 pending, 1 running, 2 passed, 3 failed, 4 skipped.
  var state0: int
  var state1: int
  var state2: int
  var state3: int

  pure def depsOk(s: int): bool = s == 2
  pure def settled(s: int): bool = s >= 2
  pure def bad(s: int): bool = s == 3 or s == 4
  pure def runningCount(a: int, b: int, c: int, d: int): int =
    (if (a == 1) 1 else 0) + (if (b == 1) 1 else 0) + (if (c == 1) 1 else 0) + (if (d == 1) 1 else 0)

  action init = all {
    state0' = 0,
    state1' = 0,
    state2' = 0,
    state3' = 0,
  }

  action start0 = all {
    state0 == 0,
    runningCount(state0, state1, state2, state3) < 2,
    state0' = 1, state1' = state1, state2' = state2, state3' = state3,
  }
  action start1 = all {
    state1 == 0, depsOk(state0),
    runningCount(state0, state1, state2, state3) < 2,
    state0' = state0, state1' = 1, state2' = state2, state3' = state3,
  }
  action start2 = all {
    state2 == 0, depsOk(state1),
    state3 != 1,
    runningCount(state0, state1, state2, state3) < 2,
    state0' = state0, state1' = state1, state2' = 1, state3' = state3,
  }
  action start3 = all {
    state3 == 0,
    state2 != 1,
    runningCount(state0, state1, state2, state3) < 2,
    state0' = state0, state1' = state1, state2' = state2, state3' = 1,
  }
  action skip1 = all {
    state1 == 0, bad(state0),
    state0' = state0, state1' = 4, state2' = state2, state3' = state3,
  }
  action skip2 = all {
    state2 == 0, bad(state1),
    state0' = state0, state1' = state1, state2' = 4, state3' = state3,
  }
  action finishWith0(outcome: int): bool = all {
    state0 == 1,
    state0' = outcome, state1' = state1, state2' = state2, state3' = state3,
  }
  action finish0 = {
    nondet outcome = oneOf(Set(2, 3))
    finishWith0(outcome)
  }
  action finishWith1(outcome: int): bool = all {
    state1 == 1,
    state0' = state0, state1' = outcome, state2' = state2, state3' = state3,
  }
  action finish1 = {
    nondet outcome = oneOf(Set(2, 3))
    finishWith1(outcome)
  }
  action finishWith2(outcome: int): bool = all {
    state2 == 1,
    state0' = state0, state1' = state1, state2' = outcome, state3' = state3,
  }
  action finish2 = {
    nondet outcome = oneOf(Set(2, 3))
    finishWith2(outcome)
  }
  action finishWith3(outcome: int): bool = all {
    state3 == 1,
    state0' = state0, state1' = state1, state2' = state2, state3' = outcome,
  }
  action finish3 = {
    nondet outcome = oneOf(Set(2, 3))
    finishWith3(outcome)
  }
  action idle = all {
    settled(state0), settled(state1), settled(state2), settled(state3),
    state0' = state0, state1' = state1, state2' = state2, state3' = state3,
  }

  action step = any {
    start0, start1, start2, start3, skip1, skip2, finish0, finish1, finish2, finish3, idle,
  }

  val dependencyOrder: bool =
    (state1 != 1 or state0 == 2)
    and (state1 != 2 or state0 == 2)
    and (state2 != 1 or state1 == 2)
    and (state2 != 2 or state1 == 2)
  val noDispatchAfterFailure: bool =
    (bad(state0) implies state1 != 1 and state1 != 2)
    and (bad(state1) implies state2 != 1 and state2 != 2)
  val resourceExclusion: bool = not (state2 == 1 and state3 == 1)
  val boundedConcurrency: bool = runningCount(state0, state1, state2, state3) <= 2

  val safetyInvariant: bool = dependencyOrder and noDispatchAfterFailure and resourceExclusion and boundedConcurrency

  val allPassed: bool = state0 == 2 and state1 == 2 and state2 == 2 and state3 == 2
  val witnessNotReached: bool = not(allPassed)

  run allPassedWitnessTest = {
    init
      .then(start0).then(start3).then(finishWith0(2)).then(finishWith3(2))
      .then(start1).then(finishWith1(2))
      .then(start2).then(finishWith2(2))
      .expect(allPassed)
  }
}
