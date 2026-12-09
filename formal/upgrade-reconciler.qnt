module UpgradeReconciler {
  var phase: str
  var autoDrift: int
  var blockedDrift: int
  var plannedAuto: int
  var plannedBlocked: int
  var unitFailed: bool
  var unitStale: bool
  var appliedCount: int
  var reobserved: bool
  var outcome: str
  var totalMutations: int

  action initWith(initialAuto: int, initialBlocked: int): bool = all {
    phase' = "idle",
    autoDrift' = initialAuto,
    blockedDrift' = initialBlocked,
    plannedAuto' = 0,
    plannedBlocked' = 0,
    unitFailed' = false,
    unitStale' = false,
    appliedCount' = 0,
    reobserved' = false,
    outcome' = "none",
    totalMutations' = 0,
  }

  action init = {
    nondet a = oneOf(Set(0, 1, 2))
    nondet b = oneOf(Set(0, 1))
    initWith(a, b)
  }

  action observe = all {
    phase == "idle" or phase == "verified",
    phase' = "observed",
    autoDrift' = autoDrift,
    blockedDrift' = blockedDrift,
    plannedAuto' = autoDrift,
    plannedBlocked' = blockedDrift,
    unitFailed' = false,
    unitStale' = false,
    appliedCount' = 0,
    reobserved' = false,
    outcome' = "none",
    totalMutations' = totalMutations,
  }

  action executeApplied = all {
    phase == "observed",
    plannedAuto > 0,
    phase' = "executed",
    autoDrift' = if (autoDrift >= plannedAuto) autoDrift - plannedAuto else 0,
    blockedDrift' = blockedDrift,
    plannedAuto' = plannedAuto,
    plannedBlocked' = plannedBlocked,
    unitFailed' = false,
    unitStale' = false,
    appliedCount' = plannedAuto,
    reobserved' = false,
    outcome' = "none",
    totalMutations' = totalMutations + plannedAuto,
  }

  action executeStale = all {
    phase == "observed",
    plannedAuto > 0,
    phase' = "executed",
    autoDrift' = autoDrift,
    blockedDrift' = blockedDrift,
    plannedAuto' = plannedAuto,
    plannedBlocked' = plannedBlocked,
    unitFailed' = false,
    unitStale' = true,
    appliedCount' = 0,
    reobserved' = false,
    outcome' = "none",
    totalMutations' = totalMutations,
  }

  action executeFailed = all {
    phase == "observed",
    plannedAuto > 0,
    phase' = "executed",
    autoDrift' = autoDrift,
    blockedDrift' = blockedDrift,
    plannedAuto' = plannedAuto,
    plannedBlocked' = plannedBlocked,
    unitFailed' = true,
    unitStale' = false,
    appliedCount' = 0,
    reobserved' = false,
    outcome' = "none",
    totalMutations' = totalMutations,
  }

  action concurrentDriftBeforeVerify = all {
    phase == "executed",
    autoDrift < 2,
    phase' = phase,
    autoDrift' = autoDrift + 1,
    blockedDrift' = blockedDrift,
    plannedAuto' = plannedAuto,
    plannedBlocked' = plannedBlocked,
    unitFailed' = unitFailed,
    unitStale' = unitStale,
    appliedCount' = appliedCount,
    reobserved' = reobserved,
    outcome' = outcome,
    totalMutations' = totalMutations,
  }

  action verifyAfterExecute = all {
    phase == "executed",
    phase' = "verified",
    autoDrift' = autoDrift,
    blockedDrift' = blockedDrift,
    plannedAuto' = plannedAuto,
    plannedBlocked' = plannedBlocked,
    unitFailed' = unitFailed,
    unitStale' = unitStale,
    appliedCount' = appliedCount,
    reobserved' = true,
    outcome' = if (unitFailed) "failed"
      else if (unitStale or autoDrift > 0) "incomplete"
      else if (blockedDrift > 0) "needs-attention"
      else "clean",
    totalMutations' = totalMutations,
  }

  action verifyNoOp = all {
    phase == "observed",
    plannedAuto == 0,
    phase' = "verified",
    autoDrift' = autoDrift,
    blockedDrift' = blockedDrift,
    plannedAuto' = plannedAuto,
    plannedBlocked' = plannedBlocked,
    unitFailed' = false,
    unitStale' = false,
    appliedCount' = 0,
    reobserved' = false,
    outcome' = if (autoDrift > 0) "incomplete"
      else if (blockedDrift > 0) "needs-attention"
      else "clean",
    totalMutations' = totalMutations,
  }

  action stutter = all {
    phase' = phase,
    autoDrift' = autoDrift,
    blockedDrift' = blockedDrift,
    plannedAuto' = plannedAuto,
    plannedBlocked' = plannedBlocked,
    unitFailed' = unitFailed,
    unitStale' = unitStale,
    appliedCount' = appliedCount,
    reobserved' = reobserved,
    outcome' = outcome,
    totalMutations' = totalMutations,
  }

  action step = any {
    observe,
    executeApplied,
    executeStale,
    executeFailed,
    concurrentDriftBeforeVerify,
    verifyAfterExecute,
    verifyNoOp,
    stutter,
  }

  val cleanRequiresConvergedState =
    (outcome == "clean") implies (
      autoDrift == 0
        and blockedDrift == 0
        and not(unitFailed)
        and not(unitStale)
        and (plannedAuto == 0 or reobserved)
    )

  val blockedNeverReportsClean =
    (blockedDrift > 0) implies (outcome != "clean")

  val noOpWhenAlreadyConverged =
    (phase == "verified" and plannedAuto == 0) implies (appliedCount == 0)

  val safetyInvariant = all {
    cleanRequiresConvergedState,
    blockedNeverReportsClean,
    noOpWhenAlreadyConverged,
  }

  run convergeAndIdempotentWitnessTest =
    initWith(1, 0)
      .then(observe)
      .then(executeApplied)
      .then(verifyAfterExecute)
      .expect(outcome == "clean" and reobserved and totalMutations == 1)
      .then(observe)
      .then(verifyNoOp)
      .expect(outcome == "clean" and appliedCount == 0 and totalMutations == 1)
}
