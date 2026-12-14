module StepLifetime {
  // One service step: stop, deadline, exit and launch failure compete to decide its outcome.
  // Process: 0 launching, 1 running, 2 kill sent (exit undelivered), 3 exited (close pending), 4 closed.
  // Outcome: 0 undecided, 1 exit zero, 2 exit nonzero, 3 stopped by runner, 4 timeout, 5 launch error.
  var process: int
  var outcome: int
  var firstOutcome: int
  var timedOut: bool
  var succeeded: bool

  pure def alive(p: int): bool = p == 1 or p == 2
  pure def firstOf(first: int, code: int): int = if (first == 0) code else first
  pure def success(o: int): bool = o == 1 or o == 3

  action init = all {
    process' = 0,
    outcome' = 0,
    firstOutcome' = 0,
    timedOut' = false,
    succeeded' = false,
  }

  action unchanged = all {
    process' = process, outcome' = outcome, firstOutcome' = firstOutcome,
    timedOut' = timedOut, succeeded' = succeeded,
  }

  action launch = all {
    process == 0,
    process' = 1, outcome' = outcome, firstOutcome' = firstOutcome,
    timedOut' = timedOut, succeeded' = succeeded,
  }
  action launchError = all {
    process == 0,
    process' = 4, outcome' = 5, firstOutcome' = firstOf(firstOutcome, 5),
    timedOut' = timedOut, succeeded' = succeeded,
  }
  action exitWith(code: int): bool = all {
    process == 1,
    process' = 3, outcome' = code, firstOutcome' = firstOf(firstOutcome, code),
    timedOut' = timedOut, succeeded' = succeeded,
  }
  action naturalExit = {
    nondet code = oneOf(Set(1, 2))
    exitWith(code)
  }
  action requestStop = all {
    process == 1,
    process' = 2, outcome' = 3, firstOutcome' = firstOf(firstOutcome, 3),
    timedOut' = timedOut, succeeded' = succeeded,
  }
  action fireTimer = all {
    alive(process),
    outcome == 0,
    process' = 2, outcome' = 4, firstOutcome' = firstOf(firstOutcome, 4),
    timedOut' = true, succeeded' = succeeded,
  }
  action signalExit = all {
    process == 2,
    process' = 3, outcome' = outcome, firstOutcome' = firstOutcome,
    timedOut' = timedOut, succeeded' = succeeded,
  }
  action close = all {
    process == 3,
    process' = 4, outcome' = outcome, firstOutcome' = firstOutcome,
    timedOut' = timedOut, succeeded' = success(outcome),
  }
  action repeatStop = all { outcome != 0, unchanged }
  action lateTimer = all { process >= 3, unchanged }
  action idle = all { process == 4, unchanged }

  action step = any {
    launch, launchError, naturalExit, requestStop, fireTimer, signalExit, close, repeatStop, lateTimer, idle,
  }

  val stableFirstOutcome: bool = outcome == firstOutcome
  val noTimeoutAfterStop: bool = firstOutcome == 3 implies not(timedOut)
  val noSuccessAfterTimeout: bool = timedOut implies not(succeeded)

  val safetyInvariant: bool = stableFirstOutcome and noTimeoutAfterStop and noSuccessAfterTimeout

  run stopFirstWitnessTest = {
    init
      .then(launch).then(requestStop).then(signalExit).then(lateTimer).then(close)
      .expect(process == 4 and outcome == 3 and not(timedOut) and succeeded and safetyInvariant)
  }
  run timerFirstWitnessTest = {
    init
      .then(launch).then(fireTimer).then(repeatStop).then(signalExit).then(close)
      .expect(process == 4 and outcome == 4 and timedOut and not(succeeded) and safetyInvariant)
  }
  run repeatedStopWitnessTest = {
    init
      .then(launch).then(requestStop).then(repeatStop).then(signalExit).then(repeatStop).then(close).then(repeatStop)
      .expect(process == 4 and outcome == 3 and succeeded and safetyInvariant)
  }
  run launchErrorWitnessTest = {
    init
      .then(launchError).then(repeatStop).then(lateTimer).then(idle)
      .expect(process == 4 and outcome == 5 and not(timedOut) and not(succeeded) and safetyInvariant)
  }
}
