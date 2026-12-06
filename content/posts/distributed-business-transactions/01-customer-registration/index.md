---
title: "Distributed Business Transactions, Part 1: Customer Registration"
subtitle: "From At-Least-Once Delivery to Exactly-Once Effects"
description: >-
  Implementing distributed business transactions using sagas, transactional outboxes,
  change data capture and durable compensation with CockroachDB, Kafka Streams and Spring Boot.
date: 2026-12-06
draft: true
series:
  - "Distributed Business Transactions"
series_order: 1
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
  hiddenInList: true
---

*An implementation using CockroachDB, Kafka Streams and Spring Boot.*

A customer registers with an online betting operator and receives a welcome bonus. The bonus has already
been booked in the wallet when another service decides that the customer is registering from a jurisdiction in which
the operator is not licensed. The registration must be rejected and the welcome bonus reversed. The transaction that
granted the bonus, however, has already committed.

What if the instruction to reverse the welcome bonus arrives at the wallet before the instruction to grant it?

In this series, we will take a closer look at a betting system demo to explore how distributed business transactions
can be implemented using sagas instead of XA/2PC, without depending on a dedicated workflow orchestration engine.

The implementation uses Java, Spring Boot, CockroachDB and Kafka, including Kafka Streams for correlating messages
between services.

The source code is available on [GitHub](https://github.com/kai-niemi/betting-system).

The betting domain is deliberately simplified to focus on three customer journeys:

- **Customer Registration:** A player registers with a betting operator.
- **Bet Placement:** A player places a wager on a specific horse in a race.
- **Bet Settlement:** Open bets are settled with a win or loss outcome.

Each of these journeys represents a distributed business transaction implemented as a saga. If you are unfamiliar
with the Saga pattern, see [this article](https://microservices.io/patterns/data/saga.html) for an introduction.

I'll cover customer registration in this article and use it to introduce the architecture and some of the mechanisms shared
by all three journeys.

## The betting system

The system consists of three microservices:

| Service  | Responsibility                                        |
|----------|-------------------------------------------------------|
| Customer | Customer registrations and spending budgets           |
| Wallet   | Customer and operator accounts, financial transactions |
| Wagering | Races, bets and bet settlement                        |

![Architecture](architecture.svg)

Each service maintains its own state in an isolated database. The databases can share a CockroachDB cluster,
but a service does not access another service's database or participate in its database transactions.

The services expose REST APIs using the HAL-FORMS hypermedia type. There is also a separate Spring Shell client
for interacting with the system, so you don't have to construct HTTP requests manually to try out the different
journeys.

The client initiates the journeys and allows you to inspect their progress. It does not coordinate them.

The service that owns a particular journey is also responsible for coordinating it. The customer service coordinates
registration, whereas the wagering service coordinates bet placement and settlement.

Thus, there is orchestration in the system, just no separate orchestration engine.

## Registering a customer

A registration starts in the customer service, which creates a customer with a `PENDING` status and a spending
budget of USD 100.00 per minute.

Two other services participate in the journey:

- The wallet creates a customer account, creates an operator account if needed, and grants the customer a
  welcome bonus.
- The wagering service checks whether the customer's jurisdiction is a market in which the operator is allowed
  to operate.

These two operations are performed independently and can execute in parallel. The customer service receives the
outcome from both services and decides whether to approve or roll back the registration.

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

The shaded regions represent local database transactions. The CDC arrows represent publication of committed
database changes, not Kafka producer calls made by the applications.

The customer service does not make synchronous calls to the wallet or wagering service as part of the registration
transaction. All communication between the participating services takes place through Kafka.

A successful registration involves several independently committed database transactions. There is no single
transaction that can be rolled back to undo all of them.

With a saga, other transactions can observe intermediate states. The saga as a whole does not provide the
isolation of a single ACID transaction. If the registration fails after the wallet has granted the welcome
bonus, the bonus must be reversed through a compensating transaction.

The accounts created during registration are retained, as is the financial transaction that originally granted
the bonus.

## The first transaction

The registration is initiated by an HTTP POST request to the customer service. The request must include an
`Idempotency-Key` header, which allows the client to safely repeat the request if, for example, it doesn't receive
a response.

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

The `executeTransactionally()` method is annotated with `@TransactionBoundary`. This is where the database
transaction is established.

The registration service itself requires an existing transaction:

```java
@TransactionMandatory
@OutboxOperation(aggregateType = "registration")
public RegistrationJourney registerCustomer(
        UUID customerId,
        RegistrationRequest registrationRequest) {
    // ...
}
```

The customer ID is also the saga ID for this particular journey.

In addition to creating the customer, the service creates a record in its `saga` table:

```java
Instant now = clock.instant();
sagaRepository.start(customerId, SAGA_TYPE,
        AWAITING_REPLIES, now.plus(deadline), now);
```

The deadline is configurable and defaults to seven minutes.

There are now four things that need to happen:

1. The HTTP idempotency record must be persisted.
2. The customer must be persisted.
3. The saga must be persisted.
4. The other services must be notified that there is a registration to process.

The fourth operation is a little problematic if it involves publishing a message to Kafka.

Publishing before the database transaction commits can result in a message being consumed for a customer that was
never created. Publishing after the commit introduces another failure scenario: the application can crash after
creating the customer but before publishing the message.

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

The event ID and aggregate ID are computed columns derived from the JSON payload.

These two identifiers have different purposes. The aggregate ID identifies the entity (and in this case the saga),
whereas the event ID identifies a particular message associated with that entity.

For the initial registration event, both identifiers are assigned the customer ID. We'll see later why the
distinction matters.

The `@OutboxOperation` annotation is part of the shared infrastructure in `betting-core`. An aspect intercepts
the method invocation and writes the returned journey to the outbox within the existing database transaction.

The outbox repository requires an existing transaction when writing an event.

Consequently, the HTTP idempotency record, the customer, the saga and the outbox event are all persisted in the
same local ACID transaction.

If the transaction commits but the HTTP response never reaches the client, the client can repeat the request with
the same idempotency key and obtain the previously created customer's resource. It does not initiate another
registration.

This can be demonstrated using the shell client:

```shell
register
register --resend
```

The second request returns the same customer resource with `replayed: true`. Only one welcome bonus is booked.

The application doesn't actually publish anything to Kafka when it writes the outbox event.

CockroachDB has built-in change data capture (CDC), which can be used to publish changes in database tables to Kafka.
It also supports CDC queries, allowing the changefeed to filter and project the changes before publishing them.

PostgreSQL would work too. It supports logical decoding but does not provide a built-in Kafka sink.
You would need additional infrastructure, such as Debezium and Kafka Connect.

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

The Flyway placeholders resolve to the Kafka sink URL and an optional topic prefix.
The wallet and wagering services subscribe to the `registration` topic.

The changefeed only publishes committed changes. If the registration transaction fails, there is no registration
event to publish. There is also no application thread responsible for publishing the event after the commit.

The changefeed runs independently of the Spring Boot application and maintains its own progress through the
database changes.

Outbox rows are also configured to expire after an hour:

```sql
alter table outbox set (ttl_expire_after = '1 hour');
```

The CDC query filters out delete operations, so deleting expired outbox rows does not generate another registration
message. The outbox is not intended to be a permanent event store.

A changefeed can resume from its checkpoint following a failure, provided the required MVCC history is still
available. Protected timestamps can prevent the history required by the changefeed from being garbage collected.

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

The wallet creates a customer account associated with an operator account. If there is no suitable operator account
for the customer's jurisdiction, it creates one.

The welcome bonus is a financial transaction consisting of two legs:

| Account          | Amount      |
|------------------|------------:|
| Customer account | +250.00 USD |
| Operator account | -250.00 USD |
| Sum              |    0.00 USD |

The operator account allows a negative balance and the customer account does not.

The financial transaction ID is the saga ID, which for registration is the customer ID. Using a deterministic
transaction ID is important because the wallet can receive the same registration request more than once. The ID
is not generated anew every time the message is consumed.

The wallet records the financial transaction and its constituent transaction items, updates the account balances,
records the participant outcome and writes its registration reply to the outbox in the same local transaction.

The reply contains an `APPROVED` status and the ID of the operator account associated with the customer.

A separate changefeed publishes the reply to the `wallet-registration` topic.

At roughly the same time (there is no requirement that these operations execute in any particular order), the
wagering service evaluates the jurisdiction and publishes its reply to the `wagering-registration` topic.

The configuration property `app.registration.blocked-jurisdictions` determines which jurisdictions are rejected.
The default configuration blocks none, whereas the Docker profile blocks Malta (`MT`) to demonstrate an
unsuccessful registration.

## Correlating replies using Kafka Streams

The customer service now needs to correlate the two participant replies.

One option would be to consume both topics and maintain a table of outstanding replies in the customer database.
Another is to use a stream-stream join in Kafka Streams.

For the join to work, both participant replies need to have the same Kafka record key, and the input streams need
to be co-partitioned.

When the customer service creates the registration event, it sets the event ID to the customer ID:

```java
registrationJourney.setEventId(entity.getId());
```

CockroachDB uses the outbox primary key as the basis for the Kafka record key. In this case, the primary key is
the computed `id` column derived from the event ID.

Both participants modify the received `RegistrationJourney` rather than constructing a new event with a new
identity.

The wallet returns the modified journey from `RegistrationProcessor.createAccounts()`, which is written to the
outbox by the `@OutboxOperation` aspect.

The wagering service writes its reply explicitly:

```java
outboxRepository.writeEvent(registration, "registration");
```

Neither participant changes the event ID.

Although the replies are published by different changefeeds from different databases to different Kafka topics,
they retain a common record identity.

|           | Registration request | Wallet reply          | Wagering reply          |
|-----------|----------------------|-----------------------|-------------------------|
| Entity ID | Customer ID          | Preserved             | Preserved               |
| Event ID  | Customer ID          | Preserved             | Preserved               |
| Topic     | `registration`       | `wallet-registration` | `wagering-registration` |

For example, the following participant replies share the same record key (UUID abbreviated):

| Topic                   | Record key          |
|-------------------------|---------------------|
| `wallet-registration`   | `["33d0768a-.."]`     |
| `wagering-registration` | `["33d0768a-.."]`     |

Note that the record key is represented as a JSON array containing the primary key value, rather than a bare UUID.

The Kafka Streams topology joins the two reply streams by record key, with a time window defined as:

```java
JoinWindows.ofTimeDifferenceAndGrace(
        Duration.ofMinutes(4),
        Duration.ofMinutes(2))
```

The join matches replies whose record timestamps differ by no more than four minutes. The additional two minutes
specify the grace period for late-arriving records, relative to stream time.
This is not a six-minute timeout for a registration.

The output of the join is written to another Kafka topic, `registration-replies`, containing the paired wallet
and wagering replies.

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

There is no customer database transaction inside the join function. A separate Kafka listener consumes the joined
replies and invokes the registration coordinator.

I prefer keeping these two responsibilities separate. The stream processing topology correlates messages, whereas
the coordinator makes and persists business decisions.

A stream join can produce multiple matching pairs if either input contains duplicate replies. That is not a
problem the join itself needs to solve. The customer service must be able to receive the same pair multiple times
without deciding the registration multiple times.

## Who decides the outcome?

The decision logic for registration is fairly simple:

| Wallet   | Wagering | Registration outcome |
|----------|----------|----------------------|
| APPROVED | APPROVED | APPROVED             |
| APPROVED | REJECTED | ROLLBACK             |
| REJECTED | APPROVED | ROLLBACK             |
| REJECTED | REJECTED | REJECTED             |

In the current domain model, wagering is the participant that can reject a normal registration. The coordinator
nevertheless implements the other combinations.

The decision is made in `RegistrationService.confirmRegistration()`. Before updating the customer, the coordinator
attempts to transition the saga from `AWAITING_REPLIES` to the decided outcome.

The repository implements the transition as a conditional SQL update, effectively a compare-and-set on the
saga state:

```sql
UPDATE saga
SET state = :to,
    updated_at = :now
WHERE id = :id
  AND type = :type
  AND state IN (:from)
```

If the update changes no rows, the saga has already been decided or does not exist. There is no need to process
the replies again.

If the transition succeeds, the coordinator updates the customer and writes the decision to its outbox, all
within the same transaction.

The decision is published to the original `registration` topic, but with a different event ID.

The request uses the customer ID as its event ID. The decision uses a deterministic ID derived from the saga ID:

```java
journey.setEventId(SagaIds.decisionIdOf(customer.getId()));
```

For the same registration, the request and decision have the following identities (UUIDs abbreviated):

| Property     | Registration request | Coordinator decision |
|--------------|----------------------|----------------------|
| Topic        | `registration`       | `registration`       |
| Aggregate ID | `33d0768a-..`         | `33d0768a-..`         |
| Event ID     | `33d0768a-..`         | `1d3495f4-..`         |
| Record key   | `["33d0768a-.."]`     | `["1d3495f4-.."]`     |

This distinction matters because the outbox is keyed by event ID. The decision must not overwrite the original
request's outbox row.

It also has implications for message ordering. The request and the decision are published to the same Kafka topic,
but with different record keys. They can therefore end up in different partitions, between which Kafka provides
no ordering guarantee.

When the coordinator makes a decision based on participant replies, the wallet has already processed the
registration request. There is a causal dependency between the request and the decision.

This dependency does not exist when the coordinator rolls back a registration due to a timeout. The wallet
may receive the rollback before it has processed the registration request.

## What if a participant never replies?

Suppose the wallet is available and grants the welcome bonus, but the wagering service is unavailable for several
minutes.

The wallet's transaction has committed and the customer is still pending. There may never be a pair of replies
for the stream join to produce. In particular, the join's time window cannot tell the customer service whether
the wallet has actually granted the bonus.

This is why the customer service maintains the separate `saga` table.

A scheduled component called `SagaReaper` looks for registrations that are still awaiting replies and whose
deadline has passed. The default interval is 30 seconds, and it processes batches of up to 100 due sagas.

For each expired registration it invokes:

```java
registrationService.rollbackExpired(saga.id());
```

The method attempts the same conditional state transition as the normal reply-processing path, but this time
to `ROLLBACK`.

There is a potential race condition here. The reaper may find an expired saga just as the joined participant replies arrive.
Both paths attempt to transition the same saga out of `AWAITING_REPLIES`, and only one can succeed.

The saga transition, customer update and rollback event are committed together. A late pair of replies cannot
subsequently change a registration that has already been rolled back.

Note that the seven-minute deadline does not itself execute a rollback. It makes the saga eligible for processing
by the reaper. The reply-processing path can still win the state transition before the reaper does.

The integration tests `duplicateRegistrationRepliesAreDecidedOnce()` and
`reaperRollsBackARegistrationWithoutReplies()` in `CustomerSagaTest` cover duplicate and missing replies.

The changefeed recovers event delivery from its checkpoint. The saga reaper deals with a different problem:
a business transaction for which the expected replies have not arrived. It does not attempt to recover the
missing messages but decides that the registration must be rolled back.

The wallet might have granted the welcome bonus, or it might not even have received the registration request yet.
The coordinator doesn't need to know which.

## Compensating a registration

The wallet receives the rollback event and reverses the welcome bonus, if it has booked one.

This is another financial transaction:

| Account          | Amount      |
|------------------|------------:|
| Customer account | -250.00 USD |
| Operator account | +250.00 USD |
| Sum              |    0.00 USD |

The original financial transaction is not deleted or modified.

The reversal has its own deterministic transaction ID, derived from the original transaction ID:

```java
TransferIds.reversalOf(idempotencyKey)
```

Both transactions remain in the ledger.

The wallet also retains any accounts created during registration. A rolled-back registration therefore does not
restore the entire system to its original state in the same way that rolling back a database transaction would.

In one registration with a blocked jurisdiction, the reversal was recorded 119 ms after the welcome bonus:

| Time (UTC)      | Operation     | Customer account |
|-----------------|---------------|-----------------:|
| `06:36:00.941Z` | Welcome bonus |      +250.00 USD |
| `06:36:01.060Z` | Reversal      |      -250.00 USD |
|                 | Net effect    |         0.00 USD |

During that interval, the customer had a welcome bonus despite the registration ultimately being rolled back.
The original booking and its reversal were separate committed transactions.

The relevant business invariant is narrower than restoring the original database state: a rolled-back registration
must not leave the customer with a welcome bonus once compensation has completed.

## Compensation before execution

Consider an implementation of registration compensation that returns immediately if the corresponding financial
transaction has not been booked:

```java
if (!transferService.isBooked(sagaId)) {
    return;
}
```

If the wallet has not granted the welcome bonus, there is nothing to reverse.

This seems reasonable until the registration request itself arrives after the rollback.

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

The customer service has already decided to roll back the registration and will ignore any subsequent approval.
The wallet has granted a bonus that should not exist.

There is no duplicate financial transaction here. The wallet is booking the welcome bonus for the first time,
so the deterministic transaction ID doesn't help.

The problem is that the absence of a transaction can mean two different things:

- The registration has not yet been processed.
- The registration has been cancelled and must never be processed.

The ledger alone cannot distinguish between them.

The wallet maintains a separate `saga_step` table. Its relevant columns are:

```sql
saga_id    uuid        not null,
step       varchar(32) not null,
state      varchar(16) not null,
outcome    varchar(16) null,
updated_at timestamptz not null default now(),

primary key (saga_id, step)
```

The participant state is either `DONE` or `COMPENSATED`, with an outcome of `APPROVED` or `REJECTED` for a decided
forward operation.

For registration, the step identifies the wallet's account creation and welcome bonus operation.

The compensation records the step as `COMPENSATED`, even if the corresponding financial transaction does not exist.

The forward operation claims the same step before doing anything else:

```java
if (!sagaStepRepository.claim(sagaId, ACCOUNTS_STEP)) {
    SagaStep step = sagaStepRepository
            .findForUpdate(sagaId, ACCOUNTS_STEP)
            .orElseThrow(() -> new IllegalStateException(
                    "saga_step vanished: " + sagaId));

    return replay(registrationJourney, step);
}
```

The claim uses `INSERT ... ON CONFLICT DO NOTHING`.

If a compensation has already been recorded, the wallet returns a `REJECTED` reply without creating accounts or
granting the bonus.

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

If the forward operation wins the race, it grants the bonus and records its outcome. The compensation subsequently
reverses the booked transaction.

Both operations synchronize through the same participant key, and the participant state is updated in the same
local transaction as the corresponding financial effect.

Before considering participant record expiration, the possible transitions are:

| Existing participant state | Forward request                 | Compensation                              |
|----------------------------|---------------------------------|-------------------------------------------|
| No record                  | Execute and record outcome      | Record COMPENSATED                        |
| DONE / APPROVED            | Replay approval                 | Reverse booked effect, record COMPENSATED |
| DONE / REJECTED            | Replay rejection                | Record COMPENSATED                        |
| COMPENSATED                | Return REJECTED without booking | No additional effect                      |

The integration test `registrationArrivingAfterItsRollbackIsIgnored()` in `WalletSagaStepTest` delivers the
rollback before the registration request and verifies that the delayed request does not produce a welcome bonus.

A compensation is not merely an instruction to undo something. It can be an instruction to prevent something
from happening in the first place.

## At-least-once delivery

The implementation assumes at-least-once message delivery. Kafka provides exactly-once processing semantics
within its own transactional boundary, but these guarantees do not extend to independently committed database
transactions.

Across independent transactional boundaries, at-least-once delivery is the strongest guarantee we can rely on.
A message may be delivered more than once, and the receiving service must account for that.

The same registration request can be delivered multiple times. The wallet can publish multiple replies. The stream join
can produce multiple pairs of replies, and the customer service can receive the same pair more than once.

What matters is not how many times a message is delivered or processed, but how many times its intended business effect
takes place.

There are different identities involved in suppressing the effects of these duplicates:

| Identity                     | Used for                                  |
|------------------------------|-------------------------------------------|
| HTTP idempotency key         | Repeated initiation of a registration     |
| Saga ID                      | Identifying the business transaction      |
| Saga ID and participant step | Recording the participant's decision      |
| Financial transaction ID     | Preventing duplicate financial effects    |
| Event ID                     | Identifying a message in the outbox       |

The coordinator additionally uses the persisted saga state to prevent repeated or contradictory decisions.

These identities are related, but they are not interchangeable.

For instance, the HTTP idempotency record has a configurable retention period of 24 hours by default. After that
period, the idempotency key is no longer guaranteed to suppress another registration attempt.

Saga-level duplicate suppression, on the other hand, has no equivalent time horizon in the current implementation.

The wallet retains rejected and compensated participant records indefinitely. Approved participant records can
expire because the corresponding financial transaction remains in the ledger and can be used to reconstruct
the approval.

The `WalletSagaStepTest` class covers both cases:

- `registrationRedeliveredReplaysItsApprovalWithTheOperator()`
- `registrationRedeliveredAfterItsApprovedRowExpiredRepliesApprovedFromTheLedger()`

I'll cover this retention mechanism in more detail in the next article, where it becomes particularly relevant
to wager processing.

### Retrying database transactions

The services run their local transactions at `SERIALIZABLE`, CockroachDB's default isolation level.

Transaction conflicts that surface as SQLSTATE `40001` are handled by the shared `@TransactionBoundary` mechanism,
which performs up to five retries with an initial delay of 50 ms and jitter.

An ambiguous commit outcome (`40003`) is handled differently. The transaction boundary does not retry it as though
the transaction were known to have failed.

If the Kafka listener re-executes the operation and the original transaction actually committed, the participant
record and financial transaction are already there. If the transaction did not commit, neither is there, and
the operation can execute again.

The listener retries a failed record twice before sending it to a dead-letter topic. An undecided registration
remains eligible for timeout compensation.

The local transaction is doing quite a lot of work here. The participant decision, the business effect and the
outbox reply must either all commit or all fail.

## Trying it out

The repository includes a Docker Compose setup for CockroachDB and Kafka. The Spring Boot applications run separately.

The versions used in this implementation are:

| Component                      | Version                 |
|--------------------------------|-------------------------|
| Java                           | 21 (compilation target) |
| Spring Boot                    | 4.2.0                   |
| CockroachDB                    | 26.4.0                  |
| Kafka broker                   | 4.1.0                   |
| Kafka clients and Kafka Streams | 4.4.0                  |
| Maven wrapper                  | 3.9.5                   |

The full integration build has also been tested with Java 25.0.1. See the project README for the complete
prerequisites and installation instructions.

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

The command uses a registration form obtained from the customer service, with a generated name and email address.
The default jurisdiction is Sweden (`SE`).

Inspect the registration using:

```text
list registrations
```

The customer initially has a `PENDING` status and subsequently becomes `APPROVED` once the two participants have
approved the registration.

After approval, the corresponding database state should look like this:

| Property                      | Value |
|-------------------------------|----------------|
| Customer status               | APPROVED       |
| Wallet participant state      | DONE           |
| Wallet participant outcome    | APPROVED       |
| Customer account balance      | 250.00 USD     |
| Welcome bonus transactions    | 1              |
| Welcome bonus transaction ID  | Customer ID    |

### A rolled-back registration

Register another customer, this time specifying Malta as the jurisdiction:

```text
register --jurisdiction MT
```

With the Docker profile, the wagering service rejects the registration because Malta is included in
`app.registration.blocked-jurisdictions`.

Inspect the registrations again:

```text
list registrations
```

The customer ends up with a `ROLLBACK` status. If the wallet has already granted the welcome bonus, both the
original booking and its reversal remain in the ledger, with a net effect of USD 0.00.

### Inspecting the Kafka records

You can inspect the messages exchanged between the services using:

```bash
scripts/tail-kafka.sh registration
```

The participant replies can be inspected separately:

```bash
scripts/tail-kafka.sh wallet-registration
```

```bash
scripts/tail-kafka.sh wagering-registration
```

The output of the Kafka Streams join is available in:

```bash
scripts/tail-kafka.sh registration-replies
```

The script includes the record key, timestamp, partition and offset in its output.

Compare the record keys in the two participant reply topics. Then compare the record keys of the initial request
and the subsequent decision in the `registration` topic.

The repository also contains [DEMO.md](https://github.com/kai-niemi/betting-system/blob/main/DEMO.md), which
demonstrates the same journeys using cURL and jq if you prefer interacting directly with the REST APIs.

### Running the tests

The automated smoke test exercises both successful and unsuccessful registration, as well as bet placement
and settlement:

```bash
scripts/smoke-test.sh
```

It also checks the business invariants in SQL.

The integration suite can be executed using:

```bash
./mvnw clean -Pit verify
```

As of 2026-12-06, all 248 unit tests and 108 integration tests pass, as does the smoke test.

## Exactly-once effects

For registration, exactly-once effects do not mean that the wallet receives or processes the registration request
exactly once. The welcome bonus is booked at most once per registration, and a rolled-back registration leaves
no residual bonus once compensation has completed.

This assumes that the participating services and message delivery eventually recover sufficiently for the required
operations to execute.

Bet placement introduces another problem. A wallet can correctly deduplicate a financial transaction, maintain
a balanced ledger and still return a contradictory decision when the same wager is delivered again.

There is also a spending budget maintained by another service, against which several bets can be placed concurrently.

That's the subject of Part 2.