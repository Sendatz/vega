module Dispatch {
  var epoch: int
  var owner: int
  var handoffs: int
  var time: int
  var requestId: int
  var taskId: int
  var expiredRequestId: int
  var expiresAt: int
  var phase: int
  var requestCount: int
  var sentCount: int
  var completedCount: int
  var releasedCount: int
  var task1Sent: bool
  var task2Sent: bool
  var task1Confirmed: bool
  var task2Confirmed: bool
  var task1Completed: bool
  var task2Completed: bool
  var expiredPreIssue: bool
  var duplicateSend: bool
  var duplicateCompletion: bool
  var staleWrite: bool

  def stageFor(task: int): int = 1
  def revisionFor(task: int): int = task

  action init = all {
    epoch' = 1, owner' = 1, handoffs' = 0, time' = 0,
    requestId' = 0, taskId' = 0, expiredRequestId' = 0, expiresAt' = 0,
    phase' = 0, requestCount' = 0, sentCount' = 0,
    completedCount' = 0, releasedCount' = 0,
    task1Sent' = false, task2Sent' = false,
    task1Confirmed' = false, task2Confirmed' = false,
    task1Completed' = false, task2Completed' = false,
    expiredPreIssue' = false, duplicateSend' = false,
    duplicateCompletion' = false, staleWrite' = false,
  }

  action change(
    actor: int,
    nextOwner: int,
    nextTime: int,
    nextRequest: int,
    nextTask: int,
    nextExpiredRequest: int,
    nextExpiry: int,
    nextPhase: int,
    addRequest: bool,
    releaseRequest: bool,
    isSending: bool,
    isConfirming: bool,
    isCompleting: bool,
    isExpiring: bool,
  ): bool = all {
    actor == epoch,
    epoch' = epoch, owner' = nextOwner, handoffs' = handoffs,
    time' = nextTime, requestId' = nextRequest, taskId' = nextTask,
    expiredRequestId' = nextExpiredRequest, expiresAt' = nextExpiry,
    phase' = nextPhase,
    requestCount' = if (addRequest) requestCount + 1 else requestCount,
    sentCount' = if (isSending) sentCount + 1 else sentCount,
    completedCount' = if (isCompleting) completedCount + 1 else completedCount,
    releasedCount' = if (releaseRequest) releasedCount + 1 else releasedCount,
    task1Sent' = (task1Sent or (isSending and taskId == 1)),
    task2Sent' = (task2Sent or (isSending and taskId == 2)),
    task1Confirmed' = (task1Confirmed or (isConfirming and taskId == 1)),
    task2Confirmed' = (task2Confirmed or (isConfirming and taskId == 2)),
    task1Completed' = (task1Completed or (isCompleting and taskId == 1)),
    task2Completed' = (task2Completed or (isCompleting and taskId == 2)),
    expiredPreIssue' = (expiredPreIssue or isExpiring),
    duplicateSend' = (duplicateSend or (isSending and
      (if (taskId == 1) task1Sent else task2Sent))),
    duplicateCompletion' = (duplicateCompletion or (isCompleting and
      (if (taskId == 1) task1Completed else task2Completed))),
    staleWrite' = (staleWrite or actor != epoch),
  }

  action reserve(actor: int, newRequest: int, newTask: int): bool = all {
    phase == 0, newRequest == requestCount + 1,
    newTask > 0, newTask <= 2, newTask == 1 or newTask == 2,
    not(if (newTask == 1) task1Completed else task2Completed),
    stageFor(newTask) == 1, revisionFor(newTask) == newTask,
    change(actor, owner, time, newRequest, newTask, expiredRequestId,
      time + 1, 1, true, false, false, false, false, false),
  }

  action send(actor: int): bool = all {
    phase == 1 or phase == 3, time < expiresAt,
    change(actor, owner, time, requestId, taskId, expiredRequestId,
      expiresAt, 2, false, false, true, false, false, false),
  }

  action timeout(actor: int): bool = all {
    phase == 2,
    change(actor, owner, time, requestId, taskId, expiredRequestId,
      expiresAt, 3, false, false, false, false, false, false),
  }

  action receive(actor: int): bool = all {
    phase == 2 or phase == 3,
    change(actor, owner, time, requestId, taskId, expiredRequestId,
      expiresAt, 4, false, false, false, true, false, false),
  }

  action finish(actor: int): bool = all {
    phase == 4,
    change(actor, owner, time, 0, 0, expiredRequestId,
      0, 0, false, false, false, false, true, false),
  }

  action tick = all {
    epoch' = epoch, owner' = owner, handoffs' = handoffs, time' = time + 1,
    requestId' = requestId, taskId' = taskId, expiredRequestId' = expiredRequestId,
    expiresAt' = expiresAt, phase' = phase, requestCount' = requestCount,
    sentCount' = sentCount, completedCount' = completedCount,
    releasedCount' = releasedCount,
    task1Sent' = task1Sent, task2Sent' = task2Sent,
    task1Confirmed' = task1Confirmed, task2Confirmed' = task2Confirmed,
    task1Completed' = task1Completed, task2Completed' = task2Completed,
    expiredPreIssue' = expiredPreIssue, duplicateSend' = duplicateSend,
    duplicateCompletion' = duplicateCompletion, staleWrite' = staleWrite,
  }

  action expirePreIssue(actor: int): bool = all {
    phase == 1, time >= expiresAt,
    change(actor, owner, time, 0, 0, requestId,
      0, 0, false, true, false, false, false, true),
  }

  action handoff = all {
    handoffs < 2, owner == 1 or owner == 2,
    epoch' = epoch + 1, owner' = if (owner == 1) 2 else 1,
    handoffs' = handoffs + 1, time' = time,
    requestId' = requestId, taskId' = taskId,
    expiredRequestId' = expiredRequestId, expiresAt' = expiresAt,
    phase' = phase, requestCount' = requestCount, sentCount' = sentCount,
    completedCount' = completedCount, releasedCount' = releasedCount,
    task1Sent' = task1Sent, task2Sent' = task2Sent,
    task1Confirmed' = task1Confirmed, task2Confirmed' = task2Confirmed,
    task1Completed' = task1Completed, task2Completed' = task2Completed,
    expiredPreIssue' = expiredPreIssue, duplicateSend' = duplicateSend,
    duplicateCompletion' = duplicateCompletion, staleWrite' = staleWrite,
  }

  action read = all {
    epoch' = epoch, owner' = owner, handoffs' = handoffs, time' = time,
    requestId' = requestId, taskId' = taskId, expiredRequestId' = expiredRequestId,
    expiresAt' = expiresAt, phase' = phase, requestCount' = requestCount,
    sentCount' = sentCount, completedCount' = completedCount,
    releasedCount' = releasedCount,
    task1Sent' = task1Sent, task2Sent' = task2Sent,
    task1Confirmed' = task1Confirmed, task2Confirmed' = task2Confirmed,
    task1Completed' = task1Completed, task2Completed' = task2Completed,
    expiredPreIssue' = expiredPreIssue, duplicateSend' = duplicateSend,
    duplicateCompletion' = duplicateCompletion, staleWrite' = staleWrite,
  }

  action apply(actor: int): bool = any {
    reserve(actor, requestCount + 1, 1), reserve(actor, requestCount + 1, 2),
    send(actor), timeout(actor), receive(actor), finish(actor), expirePreIssue(actor),
  }

  action step = any { apply(epoch), apply(1), handoff, tick, read }

  val requestHistoryRetained = sentCount <= requestCount
    and sentCount <= completedCount + (if (phase >= 2) 1 else 0)
    and (requestId == 0 or requestId == requestCount)

  val expiredReservationReleased = not(expiredPreIssue)
    or requestId != expiredRequestId

  val dispatchSafe = all {
    (phase == 0) == (requestId == 0 and taskId == 0),
    (phase == 1 or phase == 2 or phase == 3 or phase == 4)
      == (requestId > 0 and taskId > 0),
    requestHistoryRetained, releasedCount <= requestCount,
    task1Completed implies task1Confirmed,
    task2Completed implies task2Confirmed,
    not(duplicateSend), not(duplicateCompletion), not(staleWrite),
    expiredReservationReleased,
  }

  run takeoverWitnessTest = init.then(reserve(1, 1, 1))
    .then(handoff).then(tick).then(expirePreIssue(2))
    .expect(phase == 0 and releasedCount == 1
      and expiredPreIssue and requestId == 0)
    .then(reserve(2, 2, 1)).then(send(2)).then(timeout(2))
    .then(handoff).expect(phase == 3 and requestId == 2
      and owner == 1 and epoch == 3 and sentCount == 1)
    .then(receive(3)).then(finish(3))
    .then(reserve(3, 3, 2)).then(send(3)).then(receive(3)).then(finish(3))
    .expect(phase == 0 and task1Completed and task2Completed
      and sentCount == 2 and completedCount == 2 and requestCount == 3)

  run normalTask1Then2WitnessTest = init.then(reserve(1, 1, 1))
    .then(send(1)).then(receive(1)).then(finish(1))
    .then(reserve(1, 2, 2)).then(send(1)).then(receive(1)).then(finish(1))
    .expect(phase == 0 and task1Completed and task2Completed
      and sentCount == 2 and completedCount == 2 and requestCount == 2)

  run normalTask2Then1WitnessTest = init.then(reserve(1, 1, 2))
    .then(send(1)).then(receive(1)).then(finish(1))
    .then(reserve(1, 2, 1)).then(send(1)).then(receive(1)).then(finish(1))
    .expect(phase == 0 and task1Completed and task2Completed
      and sentCount == 2 and completedCount == 2 and requestCount == 2)

  run handoffPreservesPhase2IdentityWitnessTest = init
    .then(reserve(1, 1, 1)).then(send(1)).then(handoff)
    .expect(phase == 2 and owner == 2 and requestId == 1
      and taskId == 1 and requestCount == 1)


  run timeoutReissueMutantTest = init.then(reserve(1, 1, 1))
    .then(send(1)).then(timeout(1)).then(send(1))
    .expect(duplicateSend and phase == 2)
}
