---
title: "Distributed Business Transactions, Part 1: Customer Registration"
subtitle: "From At-Least-Once Delivery to Exactly-Once Effects"
description: Coordinating independently committed transactions using sagas, transactional outboxes, CDC and durable compensation.
slug: "distributed-business-transactions-part-1-customer-registration"
date: 2026-12-08
lastmod: 2026-12-12
draft: false
series:
  - "distributed-business-transactions"
series_weight: 1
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
cover:
  image: "cover.webp"
  caption: 'Photo by [YiChuan Li](https://unsplash.com/@liyichuan?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText) on [Unsplash](https://unsplash.com/photos/three-horses-running-on-a-snowy-road-hXMYJf-ekVQ?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText)'
  relative: true
  hiddenInList: false
---

A customer registers with an online betting operator and receives a welcome bonus. The bonus has already been booked in
the wallet when another service determines that the customer is not eligible to register. The registration must be
rejected and the welcome bonus reversed. The transaction that granted the bonus, however, has already committed.

Now consider a different execution order. What if the instruction to reverse the welcome bonus arrives at the wallet
before the instruction to grant it?

In this series, I'll use a betting system demo to explore how distributed business transactions can be implemented using
sagas instead of XA/2PC, without a dedicated workflow orchestration engine. The implementation uses Java, Spring Boot,
CockroachDB and Kafka, including Kafka Streams for correlating messages.

I'm interested in understanding which parts of the complexity are inherent in distributed business transactions and
which parts are a consequence of how we choose to coordinate them. In some cases, we may be able to avoid much of that
complexity by reconsidering the business process itself.

> The source code used in this series is available on [GitHub](https://github.com/kai-niemi/betting-system/tree/main).

The betting domain is deliberately simplified to focus on three customer journeys:

- **Customer Registration:** A player registers with a betting operator.
- **Bet Placement:** A player places a wager on a specific horse in a race.
- **Bet Settlement:** Open bets are settled with a win or loss outcome.

Each of these journeys represents a distributed business transaction implemented as a saga. If you are unfamiliar with
the Saga pattern, see [this article](https://microservices.io/patterns/data/saga.html) for an introduction.

I'll use customer registration to introduce the mechanisms shared by all three journeys.

{{< series-nav >}}

## The betting system

The system consists of three microservices:

| Service | Responsibility |
|---|---|
| Customer | Customer registrations and spending budgets |
| Wallet | Customer and operator accounts, financial transactions |
| Wagering | Races, bets and bet settlement |

![Architecture](architecture.svg)

Each service maintains its own state in an isolated database. The databases can share a CockroachDB cluster, but a
service does not access another service's database or participate in its database transactions. The services expose REST
APIs using HAL-FORMS. A separate Spring Shell client initiates the journeys and lets you inspect their progress.

Coordination belongs to the service that owns the journey: customer for registration, wagering for placement and
settlement. There is orchestration, just no separate orchestration engine.

## Registering a customer

A registration starts in the customer service, which creates a customer with a `PENDING` status and a spending budget of
USD 100.00 per minute.

Two other services participate in the journey:

- The wallet creates a customer account, creates an operator account if needed, and grants the customer a welcome bonus.
- The wagering service checks whether the customer's jurisdiction is a market in which the operator is allowed to
  operate.

These two operations are performed independently and can execute in parallel. The customer service receives the outcome
from both services and decides whether to approve or roll back the registration.

Here, the jurisdiction check is essentially a configuration lookup. In practice, establishing eligibility may involve
identity verification, regulatory checks and external services, which can take longer than provisioning accounts. There
may be a business incentive to provision the customer while those checks are in progress.

The customer service does not approve bets for customers whose registration is pending, although the wallet can
temporarily withdraw a stake before the rejection is processed.

Checking eligibility first would avoid reversing the bonus when eligibility is denied. Parallel execution allows account
provisioning to proceed independently, but the wallet may commit an operation that needs to be compensated.

```mermaid
sequenceDiagram
    participant H as HTTP Client
    participant C as Customer
    participant K as Kafka
    participant W as Wallet
    participant B as Wagering
    participant S as Kafka Streams (Customer)

    H->>C: POST registration + Idempotency-Key

    rect rgb(235, 242, 250)
        Note over C: Local ACID transaction
        C->>C: Record HTTP idempotency
        C->>C: Create PENDING customer
        C->>C: Start saga
        C->>C: Write outbox event
    end

    par HTTP response
        C-->>H: HTTP 201 Created
    and Changefeed publication
        C-->>K: CDC: registration / PENDING
    end

    par Wallet participant
        K->>W: Registration request
        rect rgb(235, 242, 250)
            Note over W: Local ACID transaction
            W->>W: Claim participant step
            W->>W: Create accounts
            W->>W: Book USD 250 bonus
            W->>W: Record outcome and outbox reply
        end
        W-->>K: CDC: wallet-registration / APPROVED
    and Wagering participant
        K->>B: Registration request
        rect rgb(235, 242, 250)
            Note over B: Local ACID transaction
            B->>B: Check jurisdiction
            B->>B: Write outbox reply
        end
        B-->>K: CDC: wagering-registration / APPROVED
    end

    K->>S: Wallet reply
    K->>S: Wagering reply
    S->>S: Join by record key
    S->>K: registration-replies
    K->>C: Joined replies

    rect rgb(235, 242, 250)
        Note over C: Local ACID transaction
        C->>C: Compare-and-set saga state
        C->>C: Approve customer
        C->>C: Write decision to outbox
    end

    C-->>K: CDC: registration / APPROVED
```

The shaded regions represent local database transactions. The CDC arrows represent publication of committed database
changes, not Kafka producer calls made by the applications.

The services communicate through Kafka rather than synchronous calls within the registration transaction. Other
transactions can observe intermediate states: a saga does not provide the isolation of a single ACID transaction. If
registration fails after the bonus has been granted, it must be reversed through a compensating transaction.

## The first transaction

The registration is initiated by an HTTP POST request to the customer service. The request must include an
`Idempotency-Key` header, which allows the client to safely repeat the request within the key's retention period
if, for example, it doesn't receive a response.

The registration controller delegates the operation to `IdempotencyService`:

```java
IdempotencyResult<CustomerModel> result =
        idempotencyService.executeTransactionally(
            new IdempotencyRequest(scope, key,
                    httpRequest.getMethod(),
                    httpRequest.getRequestURI(),
                    registrationRequest),
            UUID.randomUUID(),
            customerId -> registrationService.registerCustomer(
                    customerId, registrationRequest),
            this::findCustomerModel
        );
```

The `executeTransactionally()` method is annotated with `@TransactionBoundary`. This is where the database transaction
is established. The registration service itself requires an existing transaction:

```java
@TransactionMandatory
@OutboxOperation(aggregateType = "registration")
public RegistrationJourney registerCustomer(
        UUID customerId,
        RegistrationRequest registrationRequest) {
    // ...
}
```

The customer ID is also the saga ID for this particular journey. In addition to creating the customer, the service
creates a record in its `saga` table:

```java
Instant now = clock.instant();
sagaRepository.start(customerId, SAGA_TYPE,
        AWAITING_REPLIES, now.plus(deadline), now);
```

The deadline is configurable and defaults to seven minutes.

The HTTP idempotency record, customer and saga can all be persisted in the same database transaction. Notifying the
other services through Kafka is a little more problematic.

Publishing before the database transaction commits can result in a message being consumed for a customer that was never
created. Publishing after the commit introduces another failure scenario: the application can crash after creating the
customer but before publishing the message.

Wrapping the Kafka publish in a Spring database transaction does not make the two operations atomic.

The implementation instead uses a transactional outbox.

## Publishing database state transitions

Each service has an `outbox` table with the following structure:

```sql
create table if not exists outbox
(
    id             uuid as ((payload ->> 'eventId')::UUID) stored,
    aggregate_id   uuid as ((payload ->> 'entityId')::UUID) stored,
    aggregate_type varchar(32) not null,
    payload        jsonb       not null,

    primary key (id)
);
```

The computed aggregate ID identifies the entity (and in this case the saga), whereas the event ID identifies an
event within a service's outbox. Both are derived from the JSON payload and initially assigned the customer ID.

The `@OutboxOperation` aspect in `betting-core` writes the returned journey through the outbox repository, which
requires an existing transaction. The HTTP idempotency record, customer, saga and outbox event therefore commit in the
same local ACID transaction.

If the HTTP response is lost after commit, the client can retrieve the same customer resource by repeating the request
with the same idempotency key. Using the shell client:

```shell
register
register --resend
```

The second request returns the same customer resource with `replayed: true`. Only one welcome bonus is booked.

CockroachDB's built-in change data capture (CDC) publishes database changes to Kafka. CDC queries can filter and project
those changes. PostgreSQL supports logical decoding but has no built-in Kafka sink; you would need additional
infrastructure such as Debezium and Kafka Connect.

The changefeed for registration events is created as part of the customer service's Flyway migration:

```sql
create changefeed into '${cdc-sink-url}?topic_name=${cdc-topic-prefix}registration'
with diff
         as select id           as event_id,
                   aggregate_id as aggregate_id,
                   event_op()   as event_type,
                   payload
            from outbox
            where event_op() != 'delete'
              and aggregate_type = 'registration';
```

The Flyway placeholders resolve to the Kafka sink URL and an optional topic prefix. The wallet and wagering services
subscribe to the `registration` topic.

The changefeed publishes only committed changes and maintains its own progress independently of the Spring Boot
application. No application thread needs to publish the event after commit.

Outbox rows are also configured to expire after an hour:

```sql
alter table outbox set (ttl_expire_after = '1 hour');
```

The CDC query filters out delete operations, so deleting expired outbox rows does not generate another registration
message. The outbox is not intended to be a permanent event store.

A changefeed can resume from its checkpoint following a failure, provided the required MVCC history is still available.
Protected timestamps can prevent the history required by the changefeed from being garbage collected.

If a failed changefeed has to be recreated after both the history and the corresponding outbox rows have disappeared,
those events cannot necessarily be recovered.

## Granting the welcome bonus

The wallet receives the pending registration and invokes `RegistrationProcessor.createAccounts()`.

```java
@TransactionBoundary
@OutboxOperation(aggregateType = "registration")
public RegistrationJourney createAccounts(
        RegistrationJourney registrationJourney) {
    // ...
}
```

The wallet creates a customer account associated with an operator account. If there is no suitable operator account for
the customer's jurisdiction, it creates one.

The welcome bonus is a financial transaction consisting of two legs:

| Account | Amount |
|---|---:|
| Customer account | +250.00 USD |
| Operator account | -250.00 USD |
| Sum | 0.00 USD |

The operator account allows a negative balance and the customer account does not. The financial transaction ID is the
saga ID (the customer ID), allowing the wallet to identify an existing transaction on redelivery rather than booking
another.

The wallet records the financial transaction and its constituent transaction items, updates the account balances,
records the participant outcome and writes its registration reply to the outbox in the same local transaction. The reply
contains an `APPROVED` status and the ID of the operator account associated with the customer.

A separate changefeed publishes the reply to the `wallet-registration` topic. The wagering service evaluates the
jurisdiction and publishes its reply to the `wagering-registration` topic.

The configuration property `app.registration.blocked-jurisdictions` determines which jurisdictions are rejected. The
default configuration blocks none, whereas the Docker profile blocks Malta (`MT`) to demonstrate an unsuccessful
registration.

## Correlating replies using Kafka Streams

The customer service now needs to correlate the two participant replies. One option would be to consume both topics and
maintain a table of outstanding replies in the customer database. Another is to use a stream-stream join in Kafka
Streams.

For the join to work, both participant replies need to have the same Kafka record key, and the input streams need to be
co-partitioned.

CockroachDB derives the Kafka record key from the outbox primary key, which is computed from the event ID. Both
participants modify the received `RegistrationJourney` without changing that ID. The wallet writes its reply via
`@OutboxOperation`, whereas wagering writes it explicitly through
`outboxRepository.writeEvent(registration, "registration")`.

|           | Registration request | Wallet reply          | Wagering reply          |
|-----------|----------------------|-----------------------|-------------------------|
| Entity ID | Customer ID          | Preserved             | Preserved               |
| Event ID  | Customer ID          | Preserved             | Preserved               |
| Topic     | `registration`       | `wallet-registration` | `wagering-registration` |

For example, the following participant replies share the same record key (UUID abbreviated):

| Topic | Record key |
|---|---|
| `wallet-registration` | `["33d0768a-.."]` |
| `wagering-registration` | `["33d0768a-.."]` |

Note that the record key is represented as a JSON array containing the primary key value, rather than a bare UUID.

The Kafka Streams topology joins the two reply streams by record key, with a time window defined as:

```java
JoinWindows.ofTimeDifferenceAndGrace(
        Duration.ofMinutes(4),
        Duration.ofMinutes(2))
```

The join matches replies whose record timestamps differ by no more than four minutes. The additional two minutes specify
the grace period for late-arriving records, relative to stream time.

This is not a six-minute timeout for a registration.

The output of the join is written to another Kafka topic, `registration-replies`, containing the paired wallet and
wagering replies.

```mermaid
flowchart LR
    W["wallet-registration"]
    B["wagering-registration"]
    J["Stream-stream join"]
    R["registration-replies"]

    W --> J
    B --> J
    J --> R
```

I prefer keeping message correlation separate from business decisions. The join does not access the customer database; a
separate Kafka listener invokes the coordinator. Duplicate input replies can produce multiple matching pairs, so the
coordinator must tolerate repeated delivery of the joined replies.

## Who decides the outcome?

| Wallet | Wagering | Registration outcome |
|---|---|---|
| APPROVED | APPROVED | APPROVED |
| APPROVED | REJECTED | ROLLBACK |
| REJECTED | APPROVED | ROLLBACK |
| REJECTED | REJECTED | REJECTED |

In the current domain model, wagering is the participant that can reject a normal registration. The coordinator
nevertheless implements the other combinations.

The decision is made in `RegistrationService.confirmRegistration()`. Before updating the customer, the coordinator
attempts to transition the saga from `AWAITING_REPLIES` to the decided outcome. The repository implements the transition
as a conditional SQL update, effectively a compare-and-set on the saga state:

```sql
UPDATE saga
SET state = :to,
    updated_at = :now
WHERE id = :id
  AND type = :type
  AND state IN (:from)
```

If the update changes no rows, the saga is no longer eligible for the requested transition or does not exist. There
is no need to process the replies again. If the transition succeeds, the coordinator updates the customer and writes
the decision to its outbox, all within the same transaction.

The decision is published to the original `registration` topic, but with a different event ID. The request uses the
customer ID as its event ID. The decision uses a deterministic ID derived from the saga ID:

```java
journey.setEventId(SagaIds.decisionIdOf(customer.getId()));
```

For the same registration, the request and decision have the following identities (UUIDs abbreviated):

| Property | Registration request | Coordinator decision |
|---|---|---|
| Topic | `registration` | `registration` |
| Aggregate ID | `33d0768a-..` | `33d0768a-..` |
| Event ID | `33d0768a-..` | `1d3495f4-..` |
| Record key | `["33d0768a-.."]` | `["1d3495f4-.."]` |

This distinction matters because the outbox is keyed by event ID. The decision must not overwrite the original request's
outbox row.

It also has implications for message ordering. The request and the decision are published to the same Kafka topic, but
with different record keys. They can therefore end up in different partitions, between which Kafka provides no ordering
guarantee.

When the coordinator makes a decision based on participant replies, the wallet has already processed the registration
request. There is a causal dependency between the request and the decision.

This dependency does not exist when the coordinator rolls back a registration due to a timeout. The wallet may receive
the rollback before it has processed the registration request.

## What if a participant never replies?

Suppose the wallet grants the bonus while wagering is unavailable. The customer remains pending and the stream join may
never produce a pair of replies. Its time window cannot tell the coordinator whether the wallet has granted the bonus.
This is why the customer service maintains the separate `saga` table.

A scheduled component called `SagaReaper` looks for registrations that are still awaiting replies and whose deadline has
passed. The default interval is 30 seconds, and it processes batches of up to 100 due sagas. For each expired
registration it invokes:

```java
registrationService.rollbackExpired(saga.id());
```

The reaper attempts the same conditional transition as reply processing, but to `ROLLBACK`. If the joined replies arrive
concurrently, only one path can transition the saga out of `AWAITING_REPLIES`. The saga transition, customer update and
rollback event commit together.

The seven-minute deadline only makes the saga eligible for the reaper. Replies can still win the transition after the
deadline but before the reaper does.

The integration tests `duplicateRegistrationRepliesAreDecidedOnce()` and `reaperRollsBackARegistrationWithoutReplies()`
in `CustomerSagaTest` cover duplicate and missing replies.

Unlike changefeed recovery, the reaper does not recover missing messages. It decides to roll back the registration
without knowing whether the wallet has processed the request.

A saga in the `ROLLBACK` state does not mean that compensation has completed. It means that the coordinator has decided
to roll back the registration and persisted the corresponding instruction.

The coordinator does not track acknowledgments of compensation in this implementation. If the wallet fails to process
the rollback and the message ends up in a dead-letter topic, the registration remains rolled back even though the
welcome bonus may not have been reversed.

A compensation can also fail because of another business transaction. If the wallet has booked a wager against the
welcome bonus while registration is pending, the available balance may be insufficient to reverse the bonus. Although
the placement cannot be approved, the two compensations are independent.

If the bonus reversal fails due to insufficient funds, restoring those funds through wager compensation does not
automatically retry the registration compensation. If the listener has exhausted its retries, the rollback instruction
must be explicitly redelivered. Until compensation succeeds, the registration is rolled back but the welcome bonus
remains in the wallet.

## Compensating a registration

When the wallet receives the rollback event, it attempts to reverse the welcome bonus if it has booked one. Unlike
granting the bonus, reversing it requires sufficient funds in the customer's account.

This is another financial transaction:

| Account | Amount |
|---|---:|
| Customer account | -250.00 USD |
| Operator account | +250.00 USD |
| Sum | 0.00 USD |

The reversal has its own deterministic transaction ID, derived from the original transaction ID:

```java
TransferIds.reversalOf(idempotencyKey)
```

Both transactions remain in the ledger, and the wallet retains the accounts created during registration. Unlike rolling
back a database transaction, compensation does not restore the entire system to its original state.

In one demonstration, the reversal was recorded 119 ms after the welcome bonus.

| Time (UTC) | Operation | Customer account |
|---|---|---:|
| `06:36:00.941Z` | Welcome bonus | +250.00 USD |
| `06:36:01.060Z` | Reversal | -250.00 USD |
| | Net effect | 0.00 USD |

During that interval, the customer had a welcome bonus despite the registration ultimately being rolled back. The
original booking and its reversal were separate committed transactions.

The relevant business invariant is narrower than restoring the original database state: a rolled-back registration must
not leave the customer with a welcome bonus once compensation has completed.

## Compensation before execution

Consider an implementation of registration compensation that returns immediately if the corresponding financial
transaction has not been booked:

```java
if (!transferService.isBooked(sagaId)) {
    return;
}
```

There is nothing to reverse, but what if the registration request arrives after the rollback?

```mermaid
sequenceDiagram
    participant C as Coordinator
    participant K as Kafka
    participant W as Wallet

    Note over C,W: Without durable compensation state

    C-->>K: CDC: PENDING request
    Note over K: Request delivery delayed
    C->>C: Registration times out
    C-->>K: CDC: ROLLBACK decision
    K->>W: ROLLBACK
    W->>W: No booked transaction
    W->>W: Return without recording compensation
    K->>W: Delayed PENDING request
    W->>W: Book welcome bonus
    Note over W: Residual bonus: USD 250
```

The customer service has already decided to roll back the registration and will ignore any subsequent approval. The
wallet has granted a bonus that should not exist.

There is no duplicate financial transaction here. The wallet is booking the welcome bonus for the first time, so the
deterministic transaction ID doesn't help.

The problem is that the absence of a transaction can mean two different things:

- The registration has not yet been processed.
- The registration has been canceled and must never be processed.

The ledger alone cannot distinguish between them.

The wallet maintains a separate `saga_step` table:

```sql
create table if not exists saga_step
(
    saga_id    uuid        not null,
    step       varchar(32) not null,
    state      varchar(16) not null,
    outcome    varchar(16) null,      -- APPROVED | REJECTED from the forward step; null if compensated first
    updated_at timestamptz not null default now(),

    primary key (saga_id, step),
    constraint check_saga_step_state check (state in ('DONE', 'COMPENSATED')),
    constraint check_saga_step_outcome check (outcome is null or outcome in ('APPROVED', 'REJECTED'))
);
```

The participant state is either `DONE` or `COMPENSATED`, with an outcome of `APPROVED` or `REJECTED` for a decided
forward operation. For registration, the step identifies the wallet's account creation and welcome bonus operation.

The compensation records the step as `COMPENSATED`, even if the corresponding financial transaction does not exist. The
forward operation claims the same step before doing anything else:

```java
if (!sagaStepRepository.claim(sagaId, ACCOUNTS_STEP)) {
    SagaStep step = sagaStepRepository
            .findForUpdate(sagaId, ACCOUNTS_STEP)
            .orElseThrow(() -> new IllegalStateException(
                    "saga_step vanished: " + sagaId));

    return replay(registrationJourney, step);
}
```

The claim uses `INSERT ... ON CONFLICT DO NOTHING`. If a compensation has already been recorded, the wallet returns a
`REJECTED` reply without creating accounts or granting the bonus.

```mermaid
sequenceDiagram
    participant C as Coordinator
    participant K as Kafka
    participant W as Wallet

    Note over C,W: With durable compensation state

    C-->>K: CDC: PENDING request
    Note over K: Request delivery delayed
    C->>C: Registration times out
    C-->>K: CDC: ROLLBACK decision
    K->>W: ROLLBACK

    rect rgb(235, 242, 250)
        Note over W: Local ACID transaction
        W->>W: Record COMPENSATED
        W->>W: No booked transaction
    end

    K->>W: Delayed PENDING request

    rect rgb(235, 242, 250)
        Note over W: Local ACID transaction
        W->>W: Read participant state
        W->>W: Suppress financial effect
        W->>W: Write REJECTED reply to outbox
    end

    W-->>K: CDC: wallet-registration / REJECTED
    Note over W: Residual bonus: USD 0
```

If the forward operation wins the race, it grants the bonus and records its outcome. The compensation must then reverse
the bonus, with the reversal and the transition to `COMPENSATED` committing in the same local transaction. Both
operations synchronize through the same participant key.

Before considering participant record expiration, the possible transitions are:

| Existing participant state | Forward request | Compensation |
|---|---|---|
| No record | Execute and record outcome | Record COMPENSATED |
| DONE / APPROVED | Replay approval | Reverse booked effect, record COMPENSATED |
| DONE / REJECTED | Replay rejection | Record COMPENSATED |
| COMPENSATED | Return REJECTED without booking | No additional effect |

These transitions assume that the corresponding local transaction commits successfully. If the financial reversal fails,
the participant state remains unchanged.

The integration test `registrationArrivingAfterItsRollbackIsIgnored()` in `WalletSagaStepTest` delivers the rollback
before the registration request and verifies that the delayed request does not produce a welcome bonus.

The integration tests in `ForwardCompensationRaceTest` also exercise the two execution orders with the forward operation
and compensation executing concurrently. In these tests, if the forward operation wins, the bonus is booked and
subsequently reversed. If the compensation wins, the bonus is never booked. Repeating either operation produces no
additional financial effect.

A compensation is not merely an instruction to undo something. It can be an instruction to prevent something from
happening in the first place.

## At-least-once delivery

The implementation assumes at-least-once message delivery. Kafka's
[exactly-once processing semantics](https://kafka.apache.org/documentation/#semantics) do not extend to
independently committed database transactions. Requests, participant replies and joined replies may all be
delivered more than once. What matters is how many times the intended business effect takes place.

There are different identities involved in suppressing the effects of these duplicates:

| Identity | Used for |
|---|---|
| HTTP idempotency key | Repeated initiation of a registration |
| Saga ID | Identifying the business transaction |
| Saga ID and participant step | Recording the participant's decision |
| Financial transaction ID | Preventing duplicate financial effects |
| Event ID | Identifying a message in the outbox |

This assumes that repeated deliveries carrying the same identity represent the same business instruction. The financial
transaction ID is used to suppress duplicate bookings, not to verify that the contents of repeated instructions are
identical.

The coordinator uses persisted saga state to prevent repeated or contradictory decisions. These identities are not
interchangeable: HTTP idempotency records expire after 24 hours by default, whereas saga-level duplicate suppression has
no equivalent time horizon in the current implementation.

For registration and placement, the wallet retains rejected and compensated participant records indefinitely.
Approved participant records can expire because the corresponding financial transaction remains in the ledger
and can be used to reconstruct the approval.

Retaining rejected and compensated participant records indefinitely also means that the table can grow without bound.
Removing those records safely would require establishing a point beyond which the corresponding instructions can no
longer be delivered.

The `WalletSagaStepTest` class covers both cases:

- `registrationRedeliveredReplaysItsApprovalWithTheOperator()`
- `registrationRedeliveredAfterItsApprovedRowExpiredRepliesApprovedFromTheLedger()`

### Retrying database transactions

The services run their local transactions at `SERIALIZABLE`, CockroachDB's default isolation level.
Serialization failures reported as SQLSTATE `40001` are handled by the shared `@TransactionBoundary`
mechanism, which performs up to five retries with an initial delay of 50 ms and jitter.

An ambiguous commit outcome (`40003`) is handled differently. The transaction boundary does not retry it as though the
transaction were known to have failed.

If the Kafka listener re-executes the operation and the original transaction actually committed, the participant record
and financial transaction are already there. If the transaction did not commit, neither is there, and the operation can
execute again.

The integration tests exercise transaction rollback and the redelivery of previously committed operations separately.
They do not reproduce an ambiguous commit outcome against a running CockroachDB cluster.

The registration test in `FinancialOutboxAtomicityTest` deliberately fails the outbox write after the wallet has
performed the account creation and welcome bonus operations. The test verifies that neither the accounts, the financial
transaction nor the participant record survives the failed transaction. Redelivering the registration request
subsequently grants the welcome bonus once.

The listener retries a failed record twice before sending it to a dead-letter topic. An undecided registration remains
eligible for timeout compensation.

## Trying it out

The repository includes Docker Compose for CockroachDB and Kafka; the Spring Boot applications run separately.

| Component | Version |
|---|---|
| Java | 21 (compilation target) |
| Spring Boot | 4.2.0 |
| CockroachDB | 26.4.0 |
| Kafka broker | 4.1.0 |
| Kafka clients and Kafka Streams | 4.4.0 |
| Maven wrapper | 3.9.5 |

The full integration build has also been tested with Java 25.0.1. See the project README for the complete prerequisites
and installation instructions.

Clone and build the project:

```bash
git clone https://github.com/kai-niemi/betting-system.git
cd betting-system

./mvnw clean install
```

Start the infrastructure and the three services:

```bash
scripts/docker-up.sh
scripts/run-all.sh
```

From another terminal, start the shell client:

```bash
scripts/run-client.sh
```

### A successful registration

Register a customer:

```text
register
```

The shell uses a registration form with a generated name and email address, defaulting to Sweden (`SE`). Inspect the
registration:

```text
list registrations
```

The customer initially has a `PENDING` status and subsequently becomes `APPROVED` once the two participants have
approved the registration. After approval, the corresponding database state should look like this:

| Property                     | Value       |
|------------------------------|-------------|
| Customer status              | APPROVED    |
| Wallet participant state     | DONE        |
| Wallet participant outcome   | APPROVED    |
| Customer account balance     | 250.00 USD  |
| Welcome bonus transactions   | 1           |
| Welcome bonus transaction ID | Customer ID |

### A rolled-back registration

Register another customer, this time specifying Malta as the jurisdiction:

```text
register --jurisdiction MT
```

Inspect the registration:

```text
list registrations
```

The customer ends up with a `ROLLBACK` status. If the wallet has already granted the welcome bonus, both the original
booking and its reversal remain in the ledger once compensation has completed, with a net effect of USD 0.00.

### Inspecting the Kafka records

You can inspect the messages exchanged between the services using:

```bash
scripts/tail-kafka.sh registration
```

Inspect the participant replies and join output:

```bash
scripts/tail-kafka.sh wallet-registration
scripts/tail-kafka.sh wagering-registration
scripts/tail-kafka.sh registration-replies
```

The script includes the record key, timestamp, partition and offset in its output. Compare the record keys in the two
participant reply topics. Then compare the record keys of the initial request and the subsequent decision in the
`registration` topic.

[DEMO.md](https://github.com/kai-niemi/betting-system/blob/main/DEMO.md) covers the same journeys using cURL and jq.

### Running the tests

The smoke test exercises registration (successful and unsuccessful), placement and settlement, checking invariants in
SQL:

```bash
scripts/smoke-test.sh
```

> Stop the running Spring Boot applications before executing a clean build.

The integration suite can be executed using:

```bash
./mvnw clean -Pit verify
```

## Exactly-once effects

For an approved registration, there must be exactly one welcome bonus in the customer's wallet. For a rolled-back
registration, there must be no residual bonus once compensation has completed.

Neither invariant requires the wallet to receive or process the registration request exactly once.

There is a distinction between preventing duplicate financial effects and ensuring that all required financial effects
eventually take place. The former is enforced through transaction identities and durable participant state. The latter
depends on the recovery of the participating services and message delivery, including the successful execution of
compensation.

Checking eligibility first would have avoided compensation when eligibility is denied, but not the need to handle
duplicate deliveries or recover from operations whose outcome is unknown.

The welcome bonus is a relatively simple financial operation in that it does not depend on the customer's available
funds.

A wager does. The customer's balance may have changed considerably between the first and second delivery of the same
placement request. There is also a spending budget maintained by another service, against which several bets can be
placed concurrently.

That's the subject of Part 2.