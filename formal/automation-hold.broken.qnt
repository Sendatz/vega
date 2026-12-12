module AutomationHold {
  pure val incidents = Set(1, 2)
  pure val operators = Set(1, 2)

  var status: int -> str
  var latest: int
  var pending: Set[{ target: int, operator: int }]
  var clearedBy: int -> int
  var audit: int -> int
  var auditWrites: int -> int
  var everResolved: Set[int]

  action init = all {
    status' = incidents.mapBy(_ => "absent"),
    latest' = 0,
    pending' = Set(),
    clearedBy' = incidents.mapBy(_ => 0),
    audit' = incidents.mapBy(_ => 0),
    auditWrites' = incidents.mapBy(_ => 0),
    everResolved' = Set(),
  }

  action record(i: int): bool = all {
    status' = if (status.get(i) == "absent") status.set(i, "held") else status,
    latest' = if (status.get(i) == "absent") i else latest,
    pending' = pending,
    clearedBy' = clearedBy,
    audit' = audit,
    auditWrites' = auditWrites,
    everResolved' = everResolved,
  }

  action requestResolve(i: int, operator: int): bool = all {
    status.get(i) == "held",
    status' = status,
    latest' = latest,
    pending' = pending.union(Set({ target: i, operator: operator })),
    clearedBy' = clearedBy,
    audit' = audit,
    auditWrites' = auditWrites,
    everResolved' = everResolved,
  }

  action applyResolve(i: int, operator: int): bool = all {
    pending.contains({ target: i, operator: operator }),
    pending' = pending.exclude(Set({ target: i, operator: operator })),
    latest' = latest,
    if (status.get(latest) == "held") all {
      status' = status.set(latest, "resolved"),
      clearedBy' = clearedBy.set(latest, i),
      audit' = audit.set(latest, operator),
      auditWrites' = auditWrites.set(latest, auditWrites.get(latest) + 1),
      everResolved' = everResolved.union(Set(latest)),
    } else all {
      status' = status,
      clearedBy' = clearedBy,
      audit' = audit,
      auditWrites' = auditWrites,
      everResolved' = everResolved,
    },
  }

  action step = {
    nondet i = oneOf(incidents)
    nondet operator = oneOf(operators)
    any {
      record(i),
      requestResolve(i, operator),
      applyResolve(i, operator),
    }
  }

  val resolutionClearsOnlyItsTarget = incidents.forall(i =>
    status.get(i) == "resolved" implies clearedBy.get(i) == i)

  val auditWrittenOnceForEachResolved = incidents.forall(i => all {
    auditWrites.get(i) <= 1,
    (status.get(i) == "resolved") iff (audit.get(i) != 0),
  })

  val replayNeverReactivates = everResolved.forall(i => status.get(i) == "resolved")

  val safetyInvariant = all {
    resolutionClearsOnlyItsTarget,
    auditWrittenOnceForEachResolved,
    replayNeverReactivates,
  }
}
