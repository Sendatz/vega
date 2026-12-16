module TaskLifecycle {
  var stage: str
  var headSha: int
  var gateHeadSha: int
  var verdictHeadSha: int
  var owner: int
  var reviewer: int
  var failedVerdicts: int
  var protectedMergeAllowed: bool
  var matchesRejection: bool
  var isBug: bool

  action initTask(bug: bool): bool = all {
    isBug' = bug,
    stage' = "created",
    headSha' = 0,
    gateHeadSha' = -1,
    verdictHeadSha' = -1,
    owner' = 1,
    reviewer' = 0,
    failedVerdicts' = 0,
    protectedMergeAllowed' = false,
    matchesRejection' = false,
  }

  action initBug = initTask(true)

  action initChange = initTask(false)

  action init = any {
    initBug,
    initChange,
  }

  action recordRepro = all {
    stage == "created",
    stage' = "base-result-recorded",
    headSha' = headSha,
    gateHeadSha' = gateHeadSha,
    verdictHeadSha' = verdictHeadSha,
    owner' = owner,
    reviewer' = reviewer,
    failedVerdicts' = failedVerdicts,
    protectedMergeAllowed' = false,
    matchesRejection' = matchesRejection,
    isBug' = isBug,
  }

  action commitCandidate(known: bool): bool = all {
    (stage == "created" and not(isBug))
      or stage == "base-result-recorded"
      or stage == "in-progress"
      or stage == "checks-passed"
      or stage == "review-passed",
    headSha < 3,
    known implies failedVerdicts > 0,
    stage' = "in-progress",
    headSha' = headSha + 1,
    gateHeadSha' = gateHeadSha,
    verdictHeadSha' = verdictHeadSha,
    owner' = owner,
    reviewer' = reviewer,
    failedVerdicts' = failedVerdicts,
    protectedMergeAllowed' = false,
    matchesRejection' = known,
    isBug' = isBug,
  }

  action commitChange = commitCandidate(false)

  action resubmitRejected = commitCandidate(true)

  action passChecks = all {
    stage == "in-progress" or stage == "checks-passed",
    headSha > 0,
    stage' = "checks-passed",
    headSha' = headSha,
    gateHeadSha' = headSha,
    verdictHeadSha' = verdictHeadSha,
    owner' = owner,
    reviewer' = reviewer,
    failedVerdicts' = failedVerdicts,
    protectedMergeAllowed' = false,
    matchesRejection' = matchesRejection,
    isBug' = isBug,
  }

  action failChecks = all {
    stage == "in-progress" or stage == "checks-passed",
    headSha > 0,
    stage' = "in-progress",
    headSha' = headSha,
    gateHeadSha' = -1,
    verdictHeadSha' = verdictHeadSha,
    owner' = owner,
    reviewer' = reviewer,
    failedVerdicts' = failedVerdicts,
    protectedMergeAllowed' = false,
    matchesRejection' = matchesRejection,
    isBug' = isBug,
  }

  action recordReviewPass(actor: int): bool = all {
    stage == "checks-passed",
    gateHeadSha == headSha,
    actor != owner,
    actor != 0,
    not(matchesRejection),
    stage' = "review-passed",
    headSha' = headSha,
    gateHeadSha' = gateHeadSha,
    verdictHeadSha' = headSha,
    owner' = owner,
    reviewer' = actor,
    failedVerdicts' = failedVerdicts,
    protectedMergeAllowed' = true,
    matchesRejection' = matchesRejection,
    isBug' = isBug,
  }

  action recordReviewFail(actor: int): bool = all {
    stage == "checks-passed",
    actor != owner,
    actor != 0,
    failedVerdicts < 3,
    failedVerdicts' = failedVerdicts + 1,
    stage' = if (failedVerdicts + 1 >= 3) "stopped" else "in-progress",
    headSha' = headSha,
    gateHeadSha' = gateHeadSha,
    verdictHeadSha' = verdictHeadSha,
    owner' = owner,
    reviewer' = reviewer,
    protectedMergeAllowed' = false,
    matchesRejection' = true,
    isBug' = isBug,
  }

  action mergeProtected = all {
    stage == "review-passed",
    protectedMergeAllowed,
    gateHeadSha == headSha,
    verdictHeadSha == headSha,
    reviewer != 0,
    reviewer != owner,
    stage' = "merged",
    headSha' = headSha,
    gateHeadSha' = gateHeadSha,
    verdictHeadSha' = verdictHeadSha,
    owner' = owner,
    reviewer' = reviewer,
    failedVerdicts' = failedVerdicts,
    protectedMergeAllowed' = protectedMergeAllowed,
    matchesRejection' = matchesRejection,
    isBug' = isBug,
  }

  action stopTask = all {
    stage != "merged",
    stage != "stopped",
    stage' = "stopped",
    headSha' = headSha,
    gateHeadSha' = gateHeadSha,
    verdictHeadSha' = verdictHeadSha,
    owner' = owner,
    reviewer' = reviewer,
    failedVerdicts' = failedVerdicts,
    protectedMergeAllowed' = false,
    matchesRejection' = matchesRejection,
    isBug' = isBug,
  }

  action stutter = all {
    stage' = stage,
    headSha' = headSha,
    gateHeadSha' = gateHeadSha,
    verdictHeadSha' = verdictHeadSha,
    owner' = owner,
    reviewer' = reviewer,
    failedVerdicts' = failedVerdicts,
    protectedMergeAllowed' = protectedMergeAllowed,
    matchesRejection' = matchesRejection,
    isBug' = isBug,
  }

  action step = any {
    recordRepro,
    commitChange,
    resubmitRejected,
    passChecks,
    failChecks,
    { nondet actor = oneOf(Set(1, 2)); recordReviewPass(actor) },
    { nondet actor = oneOf(Set(1, 2)); recordReviewFail(actor) },
    mergeProtected,
    stopTask,
    stutter,
  }

  val mergeRequiresFreshIndependentReview =
    (stage == "merged" or protectedMergeAllowed) implies (
      headSha > 0
        and gateHeadSha == headSha
        and verdictHeadSha == headSha
        and reviewer != 0
        and reviewer != owner
        and failedVerdicts < 3
    )

  val threeFailuresStopTask =
    (failedVerdicts >= 3) implies (stage == "stopped")

  val reviewPassedRequiresFreshChecksAndIndependentReviewer =
    (stage == "review-passed") implies (
      headSha > 0
        and gateHeadSha == headSha
        and verdictHeadSha == headSha
        and reviewer != 0
        and reviewer != owner
    )

  val knownRejectionCannotBeApproved =
    (stage == "review-passed" or stage == "merged") implies not(matchesRejection)

  val safetyInvariant = all {
    mergeRequiresFreshIndependentReview,
    threeFailuresStopTask,
    reviewPassedRequiresFreshChecksAndIndependentReviewer,
    knownRejectionCannotBeApproved,
  }

  run fullLifecycleWitnessTest =
    initBug
      .then(recordRepro)
      .then(commitChange)
      .then(passChecks)
      .then(recordReviewPass(2))
      .then(commitChange)
      .then(passChecks)
      .then(recordReviewPass(2))
      .then(mergeProtected)
      .expect(stage == "merged" and headSha == 2 and verdictHeadSha == 2 and reviewer == 2)

  run svegaCliTraceTest =
    initBug
      .expect(and { stage == "created", headSha == 0, gateHeadSha == -1, verdictHeadSha == -1, failedVerdicts == 0, protectedMergeAllowed == false, safetyInvariant })
      .then(recordRepro)
      .expect(and { stage == "base-result-recorded", headSha == 0, gateHeadSha == -1, verdictHeadSha == -1, failedVerdicts == 0, protectedMergeAllowed == false, safetyInvariant })
      .then(commitChange)
      .expect(and { stage == "in-progress", headSha == 1, gateHeadSha == -1, verdictHeadSha == -1, failedVerdicts == 0, protectedMergeAllowed == false, safetyInvariant })
      .then(passChecks)
      .expect(and { stage == "checks-passed", headSha == 1, gateHeadSha == 1, verdictHeadSha == -1, failedVerdicts == 0, protectedMergeAllowed == false, safetyInvariant })
      .then(recordReviewFail(2))
      .expect(and { stage == "in-progress", headSha == 1, gateHeadSha == 1, verdictHeadSha == -1, failedVerdicts == 1, protectedMergeAllowed == false, safetyInvariant })
      .then(commitChange)
      .expect(and { stage == "in-progress", headSha == 2, gateHeadSha == 1, verdictHeadSha == -1, failedVerdicts == 1, protectedMergeAllowed == false, safetyInvariant })
      .then(passChecks)
      .expect(and { stage == "checks-passed", headSha == 2, gateHeadSha == 2, verdictHeadSha == -1, failedVerdicts == 1, protectedMergeAllowed == false, safetyInvariant })
      .then(recordReviewPass(2))
      .expect(and { stage == "review-passed", headSha == 2, gateHeadSha == 2, verdictHeadSha == 2, failedVerdicts == 1, protectedMergeAllowed == true, safetyInvariant })
      .then(commitChange)
      .expect(and { stage == "in-progress", headSha == 3, gateHeadSha == 2, verdictHeadSha == 2, failedVerdicts == 1, protectedMergeAllowed == false, safetyInvariant })

  run changeTaskCommitsFromCreatedWitnessTest =
    initChange
      .then(commitChange)
      .expect(stage == "in-progress" and headSha == 1)

  run bugTaskCannotCommitBeforeBaseResultTest =
    initBug.then(commitChange).fail()

  run rejectedRecheckCannotPassReviewWitnessTest =
    initChange
      .then(commitChange)
      .then(passChecks)
      .then(recordReviewFail(2))
      .then(passChecks)
      .then(recordReviewPass(2))
      .fail()

  run resubmittedRejectionCannotPassReviewWitnessTest =
    initChange
      .then(commitChange)
      .then(passChecks)
      .then(recordReviewFail(2))
      .then(resubmitRejected)
      .then(passChecks)
      .then(recordReviewPass(2))
      .fail()

  run freshContentAfterRejectionCanMergeWitnessTest =
    initChange
      .then(commitChange)
      .then(passChecks)
      .then(recordReviewFail(2))
      .then(commitChange)
      .then(passChecks)
      .then(recordReviewPass(2))
      .then(mergeProtected)
      .expect(stage == "merged" and headSha == 2 and matchesRejection == false and safetyInvariant)

  run threeRejectedAttemptsStopWitnessTest =
    initChange
      .then(commitChange)
      .then(passChecks)
      .then(recordReviewFail(2))
      .then(commitChange)
      .then(passChecks)
      .then(recordReviewFail(2))
      .then(commitChange)
      .then(passChecks)
      .then(recordReviewFail(2))
      .expect(stage == "stopped" and failedVerdicts == 3 and matchesRejection == true and safetyInvariant)
}
