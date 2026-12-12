---
title: "Distributed Business Transactions, Part 3: Bet Settlement"
subtitle: "Forward Recovery and Financial Idempotency"
description: Coordinating concurrent placement and settlement, recovering unconfirmed payouts and preventing duplicate financial transactions.
slug: "distributed-business-transactions-part-3-bet-settlement"
series_weight: 3
date: 2026-12-10
lastmod: 2026-12-12
draft: false
series:
  - "distributed-business-transactions"
categories:
  - Architecture
  - Distributed Systems
tags:
  - CockroachDB
  - Kafka
  - Kafka Streams
  - Spring Boot
  - Java
  - Saga
  - Transactional Outbox
  - Idempotency
  - Change Data Capture
  - Concurrency
cover:
  image: "cover.webp"
  caption: 'Photo by [Furkan Elveren](https://unsplash.com/@furkanelveren?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText) on [Unsplash](https://unsplash.com/photos/a-group-of-horses-walking-down-a-dirt-road--10S7ywOw-w?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText)'
  relative: true
  hiddenInList: false
---

The wallet has credited a customer's account with the payout from a winning bet. The financial transaction has
committed, but the wagering service has not received the confirmation. From the wagering service's perspective,
the payout is still pending. It cannot distinguish between a wallet that has not yet processed the request and
one that has already credited the customer's account.

For customer registration and bet placement, we dealt with this uncertainty by requesting compensation. That is not
what we want to do with a winning bet. The customer is entitled to the payout irrespective of whether the
wagering service has received the confirmation.

**We need to complete the business transaction rather than compensate it.** Retrying the payout request must not
result in another payment to the customer.

There is another problem to address before we can even request the payout. What happens if a customer is still
placing a bet on the race we are about to settle?

> The source code used in this series is available on [GitHub](https://github.com/kai-niemi/betting-system/tree/main).

{{< series-nav >}}

## Settling a race

The wagering service owns both the placement and settlement journeys. When settling a race, it records the outcome
and calculates the payout for each approved bet. The payout for a winning bet includes the original stake:

```java
bet.setPayout(bet.getStake().multiply(race.getOdds()).plus(bet.getStake()));
```

A losing bet requires no further financial transaction. The wallet withdrew the stake when the bet was placed,
so the wagering service can mark the bet as settled in its own database transaction. A winning bet requires
another independently committed transaction in the wallet.

Unlike registration and placement, settlement has only one participant. There is no need to correlate replies using
Kafka Streams.

## Placements in flight

The wagering service settles bets that have been approved but not yet settled:

```java
@Query(value = "select b from Bet b "
               + "join b.race r "
               + "where b.settled = false and b.placementStatus = 'APPROVED' "
               + "and r.id = ?1")
List<Bet> findUnsettledBetsWithRaceId(UUID raceId);
```

What happens to a bet whose placement status is still `PENDING`?

The wallet may have withdrawn the stake and the customer service may have acquired the spending credits.
The wagering service has simply not received or processed the participant replies yet. If we settle the race now,
the pending bet will not be included. It may subsequently become approved, but the race has already been settled.

**Preventing new placements on a settled race does not address placements that have already started.**

Before selecting the bets to settle, the wagering service checks whether there are any outstanding placement
sagas for the race:

```sql
select exists (
    select 1
    from bet b
    join saga s on s.id = b.id and s.type = 'placement'
    where b.race_id = ?1
      and s.state = 'AWAITING_REPLIES'
)
```

We are concerned with placements whose outcome has not yet been decided, rather than placements whose
compensations have not yet completed. A placement that has been rejected cannot subsequently become approved.

If any placements remain undecided, settlement is refused:

```java
if (betRepository.existsPlacementInFlight(raceId)) {
    throw new PlacementsInFlightException("Race has placements in flight, "
                            + "settle it once they are decided: " + raceId);
}
```

The race remains open for betting. Settlement can be attempted again once the outstanding placements have
been decided.

This deals with placements that have already committed their initial database transaction. We also need to
consider a placement whose initial transaction is executing concurrently with settlement.

## Locking the race

Both placement and settlement check the state of the race. Serializable isolation ensures that the outcome
of concurrent transactions is equivalent to some serial execution of those transactions. We can also use
explicit locking to influence how these transactions interact.

The wagering service uses two different locking modes when accessing the race:

```java
@Lock(LockModeType.PESSIMISTIC_READ)
@Query(value = "select r from Race r where r.id = ?1")
Optional<Race> findRaceForShare(UUID id);

@Lock(LockModeType.PESSIMISTIC_WRITE)
@Query(value = "select r from Race r where r.id = ?1")
Optional<Race> findRaceForUpdate(UUID id);
```

Placement obtains a shared lock on the race. Settlement obtains an exclusive lock. For CockroachDB to acquire
shared locks under serializable isolation, the wagering service configures the following session variable when
establishing database connections:

```yaml
connection-init-sql: SET enable_shared_locking_for_serializable = on
```

Several placements can hold a shared lock on the same race concurrently. There is no reason to serialize the
placement of every bet on a race. Settlement, however, cannot acquire its exclusive lock while those shared locks
are held.

The following sequence illustrates the execution exercised by the integration test described below.

```mermaid
sequenceDiagram
    participant P as Placement
    participant DB as Wagering DB
    participant S as Settlement

    P->>DB: BEGIN
    P->>DB: SELECT race FOR SHARE
    DB-->>P: Race open

    S->>DB: BEGIN
    S->>DB: SELECT race FOR UPDATE

    Note over DB,S: Waiting for shared lock

    P->>DB: Write bet, saga and outbox request
    P->>DB: COMMIT

    Note over P,DB: Shared lock released

    DB-->>S: Exclusive lock acquired
    S->>DB: Check placements in flight
    DB-->>S: Placement awaiting replies
    S->>DB: ROLLBACK

    Note over S: PlacementsInFlightException
```

The shared lock is not held while the wallet and customer service process the placement. It is released
when the initial database transaction commits.

The locks and the saga state address different problems. The locks coordinate concurrent database transactions.
The persisted saga state tells the settlement transaction whether a distributed business transaction remains
in progress after its initial database transaction has committed.

The integration test `RaceLockTest.settlementWaitsForAPlacementInProgressAndSeesItInFlight()` pauses a
placement after it has obtained the shared lock, then attempts to settle the race from another thread.
The test asserts that settlement remains blocked while the placement holds the lock. Once the placement
commits, settlement proceeds but fails with `PlacementsInFlightException`. The race outcome and the placement
status both remain `PENDING`.

A second test, `placementsOnOneRaceDontWaitForEachOther()`, verifies that another placement on the same race
can complete its initial transaction while the first placement still holds its shared lock.

Explicit locking influences how placement and settlement transactions interact but does not eliminate
serialization conflicts. The settlement transaction may still need to be retried.

## Requesting a payout

Once the wagering service has established that the race can be settled, it calculates the payouts and starts
a settlement saga for each winning bet:

```java
case WIN -> {
    bet.setPayout(bet.getStake().multiply(race.getOdds()).plus(bet.getStake()));
    bet.setSettlementStatus(Status.PENDING);
    bet.setSettlementStatusDetail("Payout requested");
    sagaRepository.start(bet.getId(), SAGA_TYPE, AWAITING_PAYOUT, now.plus(deadline), now);
    outboxRepository.writeEvent(toBetSettlement(bet), "settlement");
}
```

For losing bets, there is no settlement saga or outgoing event. The payout field records the lost stake as a
negative amount (the term *payout* is a slight misnomer here, and a separate field for the net financial
outcome would be more appropriate):

```java
case LOSE -> {
    bet.setPayout(bet.getStake().negate());
    bet.setSettled(true);
    bet.setSettlementStatus(Status.APPROVED);
    bet.setSettlementStatusDetail("Lost, nothing to pay");
}
```

The race outcome, bet updates, settlement saga records and payout requests are committed in one database
transaction. The race is now closed for betting, even though the payouts have not necessarily been processed.

**There is a distinction between the race having been settled and all the winning bets having been paid.**

## Identifying the payout

In Part 2, the wallet used the bet ID as the financial transaction ID when withdrawing the stake. We cannot use
that same ID for the payout. The withdrawal and payout are two separate financial transactions.

The settlement ID is derived from the bet ID:

```java
public static UUID settlementIdOf(UUID betId) {
    return derive(betId, ":settlement");
}

private static UUID derive(UUID id, String suffix) {
    return UUID.nameUUIDFromBytes((id + suffix).getBytes(StandardCharsets.UTF_8));
}
```

The settlement request carries the bet ID as its entity ID and the derived settlement ID as its event ID:

```java
betSettlement.setEventId(SagaIds.settlementIdOf(bet.getId()));
betSettlement.setEntityId(bet.getId());
```

The wallet uses the settlement event ID as the financial transaction ID:

```java
TransferRequest transferRequest = TransferRequest.builder()
        .withId(settlement.getEventId())
        .withJurisdiction(customerAccount.getJurisdiction())
        .withTransactionType(PAYOUT_TRANSACTION_TYPE)
        // ...
        .build();
```

The resulting identities serve different purposes:

| Identity | Purpose |
|----------|---------|
| Bet ID | Identifies the bet and the original stake withdrawal |
| Bet ID and saga type | Identifies the placement or settlement saga |
| Derived settlement ID | Identifies the payout request and financial transaction |

Every attempt to pay the same winning bet uses the same settlement ID.

For a positive payout, the wallet's payout processor first looks for a financial transaction with that ID.
If it finds an existing transaction of type `bet-wager-payout`, it returns an approval without consulting
the customer or operator accounts. The ledger provides the evidence that the payout has already been booked.
This relies on every request with the same settlement ID representing the same payout.

If no transaction exists, the wallet validates the accounts and submits the transfer request. The transfer
service performs its own lookup and uses a conditional insert to deal with concurrent attempts to book the
same transaction. This is the same financial deduplication mechanism used for the welcome bonus and stake
withdrawal in the previous articles.

## Paying once and confirming twice

The wallet's payout processor executes within a database transaction and writes its reply to the outbox:

```java
@TransactionBoundary
@OutboxOperation(aggregateType = "settlement")
public BetSettlementJourney transferPayout(BetSettlementJourney settlement) {
    // ...
}
```

For a positive payout, the wallet credits the customer's account and debits the corresponding operator
account. The financial transaction and the outgoing reply commit together.

If the wagering service has not received the confirmation, it can send the payout request again using
the same settlement ID. It is not sufficient for the wallet to recognize the duplicate and do nothing.
The reason the request was sent again may be precisely that the wagering service did not receive the previous reply.

**The wallet must produce another confirmation without booking another financial transaction.**

The integration test `WalletListenerIdempotencyTest.payoutDeliveredTwiceIsConfirmedTwice()` sends two
USD 30 payout requests with the same settlement ID. The customer starts with the USD 250 welcome bonus.
The test asserts the following:

| Property | Expected result |
|----------|-----------------|
| Payout requests | 2 |
| Approval replies | 2 |
| Payout transactions | 1 |
| Final customer balance | USD 280.00 |

The second reply rewrites the same outbox row with the same payload. The test also asserts that the CockroachDB
changefeed emits the second reply as an update. If the outbox row has expired in the meantime, the write instead
results in an insert. The wagering service handles both. Deduplicating the financial transaction must not also
suppress the outgoing confirmation.

The initial ledger lookup does not prevent two concurrent deliveries from both concluding that the payout
has not yet been booked. The integration test
`PayoutReplayTest.deliveriesThatBothPassTheLedgerCheckBookOneTransaction()` uses a barrier to ensure that
both deliveries have established that no financial transaction exists before either proceeds with the payout.

In the test execution, one transaction commits and the other encounters a serialization failure
(SQLSTATE `40001`). The shared `@TransactionBoundary` mechanism retries the failed transaction, which now
finds the existing payout in the ledger. Both deliveries return an approval, but only one financial
transaction has been booked.

## Recovering an unconfirmed payout

The settlement saga starts in the `AWAITING_PAYOUT` state with a deadline of two minutes by default.
As with registration and placement, the saga reaper periodically looks for sagas whose deadlines have passed.

For settlement, however, exceeding the deadline does not trigger compensation.

The reaper invokes `BetSettlementService.retryPayout()`:

```java
@TransactionBoundary
public void retryPayout(UUID betId, int attempts) {
    Instant now = clock.instant();
    if (!sagaRepository.retry(betId, SAGA_TYPE, AWAITING_PAYOUT, attempts, now.plus(deadline), now)) {
        return;
    }
    Bet bet = betRepository.findById(betId)
            .orElseThrow(() -> new IllegalStateException("Saga without bet: " + betId));
    BetSettlementJourney settlement = toBetSettlement(bet);
    // Rewrite the outbox row to trigger another changefeed event (an unchanged rewrite is emitted
    // too; the attempt number is for observability)
    settlement.setStatusDetail("Payout re-sent, attempt " + (attempts + 2));
    bet.setSettlementStatusDetail(settlement.getStatusDetail());
    outboxRepository.writeEvent(settlement, "settlement");
    logger.info("Settlement payout re-sent (attempt {}): {}", attempts + 2, betId);
}
```

The retry operation is another conditional update of the saga record:

```sql
UPDATE saga
SET attempts = attempts + 1,
    deadline = :deadline,
    updated_at = :now
WHERE id = :id
  AND type = :type
  AND state = :state
  AND attempts = :attempts
```

The condition on the attempt counter prevents two reaper instances that have selected the same saga from
both scheduling the same retry. The condition on the state prevents the reaper from scheduling another
attempt if the payout has already been confirmed or abandoned.

Updating the retry counter, extending the deadline and writing the payout request to the outbox happen
in the same database transaction. The settlement ID and the payout amount remain unchanged.

```mermaid
sequenceDiagram
    participant S as Wagering
    participant SD as Wagering DB
    participant K as Kafka
    participant WD as Wallet DB
    participant W as Wallet

    S->>SD: Commit settlement saga and outbox
    SD-->>K: CDC: payout request
    K->>W: Payout request

    W->>WD: Commit payout and outbox reply
    WD-->>K: CDC: APPROVED

    Note over S,K: Confirmation not processed

    Note over S: Deadline exceeded

    S->>SD: Commit retry and rewrite outbox
    SD-->>K: CDC: same settlement ID
    K->>W: Repeated payout request

    W->>WD: Find existing payout
    WD-->>W: Transaction already booked
    W->>WD: Commit rewritten outbox reply

    Note over WD,W: No additional financial transaction

    WD-->>K: CDC: APPROVED
    K->>S: APPROVED
    S->>SD: Commit PAID and settled bet
```

The coordinator does not need to establish whether the original payout request reached the wallet before
sending another one.

There is no configured maximum number of payout attempts.

The integration test `SettlementSagaTest.reaperResendsAnUnconfirmedPayoutUntilConfirmed()` verifies that the
reaper writes another request with the same identity when the deadline has passed. The test also sets the attempt
counter to 20 and expires the deadline again. The next reaper invocation increments the counter to 21, leaves the
saga in `AWAITING_PAYOUT` and writes the following status detail:

```text
Payout re-sent, attempt 22
```

The attempt counter counts re-sends rather than the initial request. The two-minute deadline determines when an
unconfirmed payout becomes eligible for another attempt, not how long the business transaction is allowed to remain
incomplete.

### Recovering a payout in a running system

The repository includes a demonstration that deliberately skips a payout confirmation by resetting the
consumer offset. The wallet has already booked the payout, but the wagering service remains unaware of it.

With the infrastructure and services running, execute:

```shell
scripts/demo-lost-confirmation.sh
```

The demonstration takes approximately three minutes, including waiting for the settlement deadline to expire.
The reaper resends the payout request, the wallet confirms the existing financial transaction and the
wagering service marks the bet as settled without another payout being booked.

## Confirming the payout

The wagering service consumes the wallet's reply directly from the `wallet-settlement` topic. An approval moves
the saga to `PAID` using the same compare-and-set mechanism used to decide registration and placement:

```java
if (!sagaRepository.transition(betId, SAGA_TYPE, List.of(AWAITING_PAYOUT, ABANDONED), PAID, clock.instant())) {
    logger.info("Payout reply ignored, bet already settled or unknown: {}", betId);
    return false;
}
```

The bet is then marked as settled:

```java
bet.setSettled(true);
bet.setSettlementStatus(Status.APPROVED);
bet.setSettlementStatusDetail(reply.getStatusDetail());
```

Both updates commit in the same transaction.

A duplicate approval has no further effect. If a retry was committed just before the approval arrived,
another payout request may already be on its way to the wallet. That does not invalidate the coordinator's
decision. The wallet will recognize the financial transaction and confirm it again.

## What if the wallet cannot pay?

A missing confirmation and an explicit rejection are treated differently.

The wallet rejects a positive payout that it has not already booked if it cannot find the customer's
account or the associated operator account. The coordinator moves the saga from `AWAITING_PAYOUT` to
`ABANDONED` and records the reason on the bet. The bet remains unsettled.

```mermaid
stateDiagram-v2
    direction LR

    state "AWAITING_PAYOUT" as Awaiting
    state "ABANDONED" as Abandoned
    state "PAID" as Paid

    [*] --> Awaiting

    Awaiting --> Awaiting: Retry
    Awaiting --> Abandoned: REJECTED
    Awaiting --> Paid: APPROVED
    Abandoned --> Paid: APPROVED

    Paid --> [*]
```

The reaper does not select abandoned payouts. Notice that the coordinator still accepts an approval for an
abandoned payout. An approval arriving after a rejection is evidence that the payout has been processed and
the bet can be marked as settled.

In Part 2, we retained rejected placement decisions to prevent a subsequent delivery from changing the outcome
of the placement. We do not retain rejected payout decisions in the same way. A payout request that was rejected
because an account was missing may subsequently succeed if that account becomes available and another delivery
reaches the wallet. This is exercised by the integration test
`PayoutReplayTest.rejectedPayoutIsPaidOnceTheMissingAccountExists()`.

Rejecting a placement and failing to complete a payout have different business consequences. **In the latter case,
the financial obligation remains.**

There is no mechanism in this implementation for an operator to resume an abandoned payout explicitly.
The absence of a retry limit should therefore not be confused with a guarantee that every winning bet will
eventually be paid.

## The cost of coordination

Across the three journeys, we have implemented durable execution state, correlation of participant replies,
timeout handling, retries and recovery using the database and messaging infrastructure. These are responsibilities
that a workflow engine such as [Temporal](https://temporal.io/) could assume.

For registration and placement, the Kafka Streams join could be replaced by parallel activities whose
results are collected by the workflow. The saga table and reaper could be replaced by durable workflow
execution state, timers and activity retry policies. With the payout executed as a workflow activity,
settlement would not require an application-specific reaper to resend an unconfirmed payout.

The wallet would still need to distinguish a repeated activity execution from a new financial transaction.
An activity can commit a payout to the database and fail before reporting its successful completion to
the workflow engine.

The customer service would still need to enforce spending budgets across concurrent workflow executions.
The wagering service would still need to coordinate settlement with outstanding placements.

The workflow engine changes how we coordinate these operations. It does not participate in the database
transactions that implement them.

Using a workflow engine could also change the communication model. If the workflow invokes participants
through activities rather than Kafka events, much of the outbox and changefeed infrastructure used
specifically for coordination could be removed.

I'd like to implement the same three customer journeys using Temporal, retaining the business rules and
correctness requirements while replacing the coordination mechanism. This would allow us to compare the
two implementations and examine how much of the complexity is inherent in the business transactions and
how much is a consequence of the coordination mechanism.

The implementation presented in these three articles instead uses committed database state transitions to
communicate between services. It does not require a separate workflow execution platform. The cost is that
we own the coordination logic, its persistence model, recovery policies and operational tooling.

There are also limitations in the current implementation that changing the coordination mechanism alone
would not resolve. A race cannot be settled while a placement remains undecided, and it remains open for
new placements while we wait. There is no intermediate state in which betting is closed but settlement is deferred.

For an abandoned payout, the race is already closed and the customer is still entitled to the money.
The financial obligation remains, but there is no longer an active saga retrying the payout.