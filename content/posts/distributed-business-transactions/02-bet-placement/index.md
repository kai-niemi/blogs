---
title: "Distributed Business Transactions, Part 2: Bet Placement"
subtitle: "Beyond Financial Idempotency"
description: Preserving participant decisions across redelivery and enforcing spending constraints across concurrent business transactions.
slug: "distributed-business-transactions-part-2-bet-placement"
date: 2026-12-09
lastmod: 2026-12-12
draft: false
series:
  - "distributed-business-transactions"
series_weight: 2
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
  caption: 'Photo by [Alexander](https://unsplash.com/@blgnpic?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText) on [Unsplash](https://unsplash.com/photos/a-group-of-people-riding-horses-down-a-dirt-track-7D0vm2QXT7A?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText)'
  relative: true
  hiddenInList: false
---

A customer has USD 250 in their wallet and places a wager for the entire amount. The wallet approves its part of the
placement, withdraws USD 250 from the customer's account and publishes its reply.

Suppose the same placement request is delivered again and the wallet checks the available funds before checking whether
the wager has already been booked. The customer's balance is now zero, so the wallet rejects the wager due to
insufficient funds.

There is nothing wrong with the ledger. The wager has been booked once, the transaction is balanced and the customer's
account balance is correct. **The problem is that the wallet has returned two contradictory decisions for the same
business transaction.**

The wagering service relies on the decisions made by its participants to determine whether to approve or roll back the
placement. Redelivery of a placement request must not cause a participant to reconsider its original decision simply
because the customer's balance has changed in the meantime.

We could fix this particular case by checking whether the wager has already been booked before checking the available
funds. But what if the original wager was rejected and the customer has since deposited more money into their account?
There is no financial transaction to recognize as a duplicate.

![Reconstructing participant decisions from the ledger](participant-decision.svg)

In Part 1, we looked at customer registration and how to coordinate independently committed transactions, including the
rather inconvenient case where a compensation arrives before the operation it is intended to reverse. Bet placement
introduces another problem. **Several wagers can be placed concurrently against the same wallet balance and spending
budget without any of them being duplicates.**

> The source code used in this series is available on [GitHub](https://github.com/kai-niemi/betting-system/tree/main).

{{< series-nav >}}

## Placing a bet

The wagering service coordinates bet placement. It creates a bet with a placement status of `PENDING`, starts a
saga and writes the placement request to its outbox in the same database transaction.

As with registration, two services participate in the journey:

- The wallet withdraws the stake from the customer's account.
- The customer service checks the customer's status and acquires spending credits within the customer's spending
  budget.

The two operations execute independently. Neither participant waits for the other's decision, and neither decides
whether the bet is approved. The replies are correlated using Kafka Streams and consumed by the wagering service, which
decides the outcome:

| Wallet   | Customer | Placement |
|----------|----------|-----------|
| APPROVED | APPROVED | APPROVED  |
| APPROVED | REJECTED | ROLLBACK  |
| REJECTED | APPROVED | ROLLBACK  |
| REJECTED | REJECTED | REJECTED  |

A rollback instructs the participants to compensate whatever effects they have committed. If the wallet has
withdrawn the stake, it must return it. If the customer service has acquired spending credits, it must release them.

As we saw in Part 1, the wallet can withdraw a stake from a pending customer's welcome bonus before the
customer service rejects the placement. The registration and placement compensations are independent.

## Financial idempotency

The wallet represents a wager as a financial transaction with two legs. The stake is withdrawn from the customer's
account and credited to the operator's account. The transaction ID is derived from the identity of the business
transaction. In this case, the bet ID is also the financial transaction ID.

```java
TransferRequest transferRequest = TransferRequest.builder()
        .withId(placement.getEntityId())
        .withJurisdiction(customerAccount.getJurisdiction())
        .withTransactionType("bet-wager")
        // ...
        .build();
```

Submitting the same financial transaction again does not result in another withdrawal. However, consider where the check
for available funds takes place:

```java
if (customerAccount.getBalance().minus(placement.getStake()).isNegative()) {
    placement.setJurisdiction(customerAccount.getJurisdiction());
    placement.setStatus(Status.REJECTED);
    placement.setStatusDetail("Insufficient funds: " + customerAccount.getBalance());
    // ...
}
```

If we execute this check before establishing whether the wager has already been booked, the outcome depends on the
account balance at the time the request is delivered. In the opening example, the wallet would reject the second
delivery without even attempting to submit the financial transaction. The deduplication mechanism in the transfer
service would never be invoked.

```mermaid
sequenceDiagram
    participant K as Kafka
    participant W as Wallet
    participant D as Wallet DB

    Note over W,D: Hypothetical implementation

    K->>W: Placement request
    W->>D: Check balance: USD 250
    W->>D: Book wager: USD 250
    W->>D: Write APPROVED reply to outbox
    W->>D: COMMIT
    D-->>K: CDC: APPROVED

    Note over W,D: Balance is now USD 0

    K->>W: Redeliver placement request
    W->>D: Check balance: USD 0
    W->>D: Write REJECTED reply to outbox
    W->>D: COMMIT
    D-->>K: CDC: REJECTED

    Note over W,D: One financial transaction,<br/>two contradictory decisions
```

We could address this particular problem by checking whether the financial transaction already exists before
checking the available funds.

But what about a wager that was rejected?

## Deciding once

Consider the following two cases from `WalletSagaStepTest`:

| Operation                         | First delivery | Redelivery |
|-----------------------------------|----------------|------------|
| USD 250 wager, USD 250 balance    | APPROVED       | APPROVED   |
| USD 280 wager, USD 250 balance    | REJECTED       | REJECTED   |

In the first case, the balance is zero when the request is delivered again. In the second case, another USD 100 is
deposited into the customer's account between the two deliveries. There are now sufficient funds to book the wager, but
the wallet has already rejected it.

There is no financial transaction in the ledger from which we can reconstruct that rejection.

The wallet therefore records the outcome of the placement step independently of the financial transaction, using the
same `saga_step` table introduced in Part 1. The first thing `BettingProcessor.placeWager()` does is claim the step:

```java
UUID sagaId = placement.getEntityId();

if (!sagaStepRepository.claim(sagaId, WAGER_STEP)) {
    SagaStep step = sagaStepRepository.findForUpdate(sagaId, WAGER_STEP)
        .orElseThrow(() -> new IllegalStateException("saga_step vanished: " + sagaId));
    return replay(placement, step);
}
```

Only after acquiring the claim does the wallet evaluate the request against the current account state. The financial
transaction (if approved), the participant outcome and the outbox reply are written in the same database transaction.

A subsequent delivery uses the recorded participant state rather than evaluating the request against the current
account balance. This does not mean that a customer cannot place another wager after depositing funds. That would
be a new business transaction with a different bet ID. The distinction is between repeating a request and making
a new request.

## What can we afford to forget?

In Part 1, I mentioned that not all participant records need to be retained indefinitely. The wallet has two durable
records of an approved wager:

- The participant outcome in `saga_step`.
- The financial transaction in the ledger.

The latter is sufficient to reconstruct the approval, provided any subsequent compensation remains recorded in
the participant state.

CockroachDB supports row-level TTL based on an expiration expression. In PostgreSQL, the same retention policy could
be implemented using a scheduled cleanup job. The wallet uses the following expression for its participant records:

```sql
ALTER TABLE saga_step SET (
    ttl_expiration_expression =
        'CASE WHEN state = ''DONE'' AND outcome = ''APPROVED''
         THEN updated_at + INTERVAL ''8 days''
         ELSE NULL END'
);
```

Only approved steps that have not been compensated are eligible for expiration after eight days. If the wallet receives
a placement request after its participant record has expired, it acquires a new claim and checks the ledger:

```java
if (transferService.isBooked(sagaId)) {
    placement.setStatus(Status.APPROVED);
    placement.setStatusDetail("Bet wager already booked");
    // ...
    return complete(placement);
}
```

This happens before checking the available funds.

Rejected steps cannot be treated the same way. The absence of a financial transaction does not distinguish a previously
rejected wager from one that has never been processed. Compensated steps are also retained, including those for which no
financial transaction was ever booked.

The eight-day TTL is therefore not a limit on how long the wallet can recognize a duplicate placement request.
It determines how long we retain a record whose outcome can be reconstructed from other durable business data.

The customer service does not have the same luxury.

## Spending budgets

A customer's account balance determines whether they can afford a wager. The spending budget imposes a separate
constraint on how much the customer can wager within a given period.

Period-based limits are common in the iGaming industry, where responsible gambling regulations often require operators
to enforce limits on deposits, losses or other gambling activity. In this implementation, the limit applies to the
amount wagered.

The default spending budget is USD 100 per minute, independently of the customer's wallet balance. The one-minute
period is deliberately short for demonstration purposes. The implementation divides time into aligned periods
using the service clock:

```java
OffsetDateTime periodStartOf(Instant instant) {
    long length = period.toMillis();
    long start = Math.floorDiv(instant.toEpochMilli(), length) * length;
    return Instant.ofEpochMilli(start).atOffset(ZoneOffset.UTC);
}
```

This is a fixed-window budget, not a rolling one-minute window. For each customer and spending period, the database
maintains the amount spent and the budget applicable to that period.

```sql
create table if not exists spending_period
(
    customer_id  uuid           not null,
    period_start timestamptz    not null,
    spent        decimal(19, 2) not null,
    budget       decimal(19, 2) not null,
    currency     varchar(3)     not null,

    primary key (customer_id, period_start),
    constraint check_spending_period_spent check (spent >= 0 and spent <= budget)
);
```

The row is created when the first placement acquires spending credits in that period. There is no counter in the
application that needs to be reset at the end of each period, nor is there any instance-local spending state to
reconstruct when the service restarts.

## Concurrent placements

Checking whether a stake fits within the spending budget and subsequently incrementing the amount spent are
not independent operations.

![Concurrent spending budget acquisition](concurrent-budget-acquisition.svg)

`SpendingPeriodRepository.acquire()` implements both using a conditional upsert:

```sql
INSERT INTO spending_period (customer_id, period_start, spent, budget, currency)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT (customer_id, period_start) DO UPDATE
    SET spent = spending_period.spent + excluded.spent
WHERE spending_period.spent + excluded.spent <= spending_period.budget
RETURNING period_start
```

The first placement creates the row. Subsequent placements increment the amount spent, provided that the resulting
amount does not exceed the budget. The caller validates that the stake is positive, uses the correct currency and does
not exceed the budget before executing the statement. If the statement returns a row, the customer service has acquired
the spending credits, subject to the transaction committing. Otherwise, the remaining budget is insufficient for the
requested stake.

The integration test `SpendingBudgetTest.twoInstancesOnOneDatabaseNeverExceedTheBudget()` uses a customer with
a USD 1,000 spending budget and submits 20 concurrent requests for USD 100 each, distributed across two service
instances sharing the same database.

The test asserts that:

- The total amount spent does not exceed USD 1,000.
- The amount spent corresponds exactly to the number of approved requests.
- If no request exhausts its transaction retries, exactly ten requests are approved.

The last condition is worth pointing out. Preventing the budget from being exceeded does not guarantee that all
concurrent requests complete successfully. A transaction can exhaust its retries under contention.

The participant claim, acquisition of spending credits, participant outcome and outbox reply are committed in the same
transaction. An unsuccessful transaction therefore does not leave spending credits allocated to a placement for which no
participant outcome was recorded.

## Compensating in another spending period

The wallet can identify the original financial transaction by its ID and book a corresponding reversal. Releasing
spending credits requires a different approach. The placement may have acquired credits in a period that is no longer
current when the rollback arrives.

The customer service records both the amount acquired and the start of the spending period in its `saga_step`
record.

![Compensation across spending periods](spending-period-compensation.svg)

When compensating the placement, it uses those values rather than computing a new period from the current time:

```java
if (spendingPeriodRepository.release(
        placement.getCustomerId(), step.periodStart(), step.amount())) {
    // ...
}
```

The corresponding SQL statement is:

```sql
UPDATE spending_period
SET spent = spent - ?
WHERE customer_id = ?
  AND period_start = ?
```

The integration test `releaseIntoAnOldPeriodLeavesTheCurrentOneAlone()` acquires USD 100 in one period, advances the
clock to the next period and acquires another USD 300. Compensating the first placement must leave the following state:

| Spending period | Before compensation | After compensation |
|-----------------|--------------------:|-------------------:|
| Original        |              100.00 |               0.00 |
| Current         |              300.00 |             300.00 |

The participant record is marked as `COMPENSATED` in the same transaction as the release, preventing another
delivery of the rollback from releasing the same credits again.

Spending period rows become eligible for deletion one day after their last change:

```sql
alter table spending_period set (ttl_expire_after = '1 day');
```

The configured spending period is consequently limited to a maximum of one day. Otherwise, a row could expire while its
spending period was still current, effectively giving the customer a fresh budget. Unlike the wallet's ledger, the
aggregate amount spent does not tell us which individual placements contributed to that amount.

The participant record is nevertheless retained. Unlike the wallet's ledger, the aggregate amount spent does not tell us
which individual placements contributed to that amount. We cannot reconstruct an approved participant outcome from the
spending period row. The customer service therefore retains its participant records even after the corresponding
spending periods have expired.

## Retrying a transaction

What happens if the customer service successfully increments the amount spent but the transaction fails when writing the
outbox reply? The integration test `SpendingBudgetTest.retriedAttemptAfterA40001TakesCreditsOnce()` injects a
serialization failure at the outbox write, after the credits have been acquired.

```java
throw new TransientDataAccessResourceException("forced",
           new SQLException("restart transaction (forced by test)", "40001"));
```

The transaction is retried by `@TransactionBoundary`. The test uses a customer with a USD 1,000 spending
budget and submits a placement for USD 600. It asserts that the outbox operation is attempted twice,
but the amount spent is USD 600 rather than USD 1,200. The first attempt's participant claim and spending
credit acquisition are rolled back together.

This is considerably easier to reason about than updating an in-memory spending counter and trying to restore it
through transaction synchronization callbacks whenever the database transaction fails.

## Recovering without compensation

There is also a limit to what the coordinator knows about a placement that has timed out. A participant may have
committed its operation without the coordinator receiving the corresponding reply. For bet placement, we can instruct
the participants to compensate their operations.

For a winning bet whose payout has already been credited to the customer's account, reversing the transaction is not
the recovery strategy we want.

That's the subject of Part 3.