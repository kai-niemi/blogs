---
title: "Best-Effort One-Phase Commit and the Dual-Write Problem"
description: "Understanding best-effort one-phase commit, dual-write failures, transaction ordering, and idempotency when coordinating databases, message brokers, and remote APIs."
slug: "best-effort-one-phase-commit-and-the-dual-write-problem"
date: 2024-05-15
lastmod: 2026-12-10
draft: false
tags:
  - distributed-systems
  - transactions
  - spring-boot
  - java
  - messaging
  - idempotency
categories:
  - Distributed Systems
cover:
  image: "cover.webp"
  caption: 'Photo by [Omar:. Lopez-Rincon](https://unsplash.com/@procopiopi?utm_source=unsplash&utm_medium=referral&utm_content=creditCopyText) on [Unsplash](https://unsplash.com/photos/molecular-structures-are-seen-against-an-orange-backdrop-XkPNEqAhlaI?utm_source=unsplash&utm_medium=referral&utm_content=creditCopyText)'
  relative: true
  hiddenInList: false
---

A service consumes a message, updates a database, and commits the transaction. Before it can acknowledge the message,
the application crashes. The database changes are committed, but the broker may deliver the same message again.

Reversing the order creates a different problem. If the application acknowledges the message before committing the
database transaction, a subsequent database failure may leave the message consumed without its intended effects being
persisted.

Distributed applications frequently need to coordinate operations across multiple transactional resources. A service
might update a database and acknowledge a message, or persist a record and invoke a remote API.

One commonly adopted strategy for managing these failures is **best-effort one-phase commit (1PC)**. Rather than
introducing a distributed transaction coordinator, it relies on transaction ordering and idempotent processing to
favor failure outcomes that the application can recover from.

This approach is simpler than XA/two-phase commit (2PC), but it comes with an important trade-off: **there is no
atomicity across the participating resources**.

The approach is also discussed in David Syer's
article [Distributed Transactions in Spring, with and without XA](https://www.infoworld.com/article/2077963/distributed-transactions-in-spring--with-and-without-xa.html).

## The Dual-Write Problem

A dual write occurs when an application performs two operations that must logically succeed together but cannot be
committed atomically.

Consider a service that processes an incoming message and updates a database:

```mermaid
sequenceDiagram
    participant B as Message Broker
    participant A as Application
    participant D as Database

    B->>A: Deliver message
    A->>D: Begin transaction
    A->>D: Update records
    A->>D: Commit transaction
    D-->>A: Commit successful
    A->>B: Acknowledge message
```

The database commit and message acknowledgment are separate operations. Even if both are individually transactional,
there is no shared transaction covering them.

Committing the database first favors redelivery over message loss. The application must then be able to process the
same message again without repeating its business effects.

## Best-Effort One-Phase Commit

Best-effort 1PC avoids coordinating multiple resources through a global transaction manager. Each resource commits
independently, with operations ordered to favor recoverable failure outcomes. There is no guarantee that all
participating resources reach the same outcome.

For a message-driven application that updates a database, the general strategy is to:

1. Perform business validation before committing.
2. Complete database operations before acknowledging or committing the incoming message.
3. Make processing idempotent so that retries do not repeat business effects.

The intention is to expose predictable failures, such as invalid input and business rule violations, before
acknowledging successful processing.

Infrastructure failures can still occur between commits. Redelivery and idempotent processing provide a way to
recover from these failures without atomic coordination.

Best-effort 1PC provides a practical compromise between implementation complexity and consistency guarantees.

## Database and Message Broker

Consider a Spring Boot service that consumes registration events from a JMS broker and persists them in a relational
database.

A simplified consumer might look like this:

```java
@Component
public class RegistrationConsumer {
    private final RegistrationRepository repository;

    public RegistrationConsumer(RegistrationRepository repository) {
        this.repository = repository;
    }

    @JmsListener(destination = "registrations")
    @Transactional
    public void receiveMessage(RegistrationEvent event) {
        repository.save(toEntity(event));
    }
}
```

The intended processing sequence is:

1. The broker delivers a message.
2. The application begins a database transaction.
3. The application validates and processes the message.
4. The database transaction commits.
5. The broker acknowledges the message.

The example assumes that `@Transactional` manages the database transaction and that the JMS listener container uses
a separate, locally transacted JMS session, committing message consumption only after successful listener execution.
The database transaction commits before the JMS session commits.

The exact behavior depends on the listener container, transaction manager, and acknowledgment configuration.
The `@Transactional` annotation alone does not establish a distributed transaction between JMS and the database.

### Why Commit Ordering Matters

Suppose the database transaction fails because of a constraint violation. If the message has not yet been acknowledged,
the broker can redeliver it according to its retry and error-handling configuration. The database changes are rolled
back, and the message remains available for further processing.

Now consider a different failure:

```text
1. Receive message
2. Update database
3. Commit database       SUCCESS
4. Acknowledge message   FAILURE
5. Broker redelivers message
```

The application may process the same message again even though the database update was committed successfully.
This is why **idempotency is essential for reliable at-least-once message processing**.

For example, a registration event could contain a stable event identifier:

```java
public record RegistrationEvent(
    UUID eventId,
    UUID customerId,
    String email
) {}
```

The consumer can use that identifier to detect previously processed events. A common approach is to maintain a table
of processed message identifiers and update it in the same database transaction as the business operation:

```sql
CREATE TABLE processed_messages (
    event_id UUID PRIMARY KEY,
    processed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

When processing a message, the application attempts to insert its identifier. If the identifier belongs to a
previously committed transaction, the message has already been processed and its business effects should not be
repeated. Concurrent attempts must be resolved through the database's uniqueness and transaction semantics.

The deduplication record and business update must be committed atomically in the same database transaction. Otherwise,
the application introduces another consistency gap.

### Database Flush and Commit

When using JPA, database operations may be deferred until the persistence context is flushed. Calling
`repository.save()` does not necessarily mean that the corresponding SQL statements have been executed. The JPA
provider may defer inserts, updates, and deletes until flush or transaction commit, at which point database
constraints may also be evaluated.

Explicitly flushing the persistence context can expose some failures earlier, but it does not guarantee that the
transaction will commit successfully. Deadlocks and serialization failures may still occur, and connection loss
can leave the transaction outcome ambiguous.

The important requirement is that the database transaction commits successfully before the broker acknowledges the
message.

### What About Kafka?

The same general problem applies to Kafka consumers, although the mechanics differ.

Unlike traditional message queues, Kafka does not remove records when consumers acknowledge processing. Instead,
consumers track their progress through offsets, while records are retained according to the topic's configured
retention and cleanup policies.

A consumer that updates a database and commits its offset performs two independent operations. If the database
commit succeeds but the offset commit fails, the record may be processed again after a restart or rebalance.

Kafka provides additional guarantees through **idempotent producers** and **transactions**.

Idempotent producers prevent duplicate records caused by retries of the same produce operation, using producer
identities and sequence numbers maintained by Kafka.

Kafka transactions extend these guarantees by allowing produced records and consumed offsets to be committed
atomically within Kafka, supporting exactly-once processing for Kafka-to-Kafka workflows when consumers are
configured appropriately.

However, neither mechanism automatically extends atomicity to an external relational database. A database commit and
a Kafka offset commit remain independent operations.

Idempotent database processing therefore remains important when consuming Kafka records and updating external
transactional resources.

## Database and Remote API

Suppose a service needs to initiate a payment through an external provider and record the result locally.

A tempting implementation is:

```java
@Transactional
public void createTransfer(TransferRequest request) {
    paymentClient.createTransfer(request);
    transferRepository.save(toEntity(request));
}
```

This performs a remote call while holding a database transaction open. Network calls can be slow or fail
unpredictably, increasing transaction duration and potentially holding database locks or connections longer than
necessary.

Executing a remote API call within the scope of a transactional method does not make the remote operation a
participant in the database transaction. An exception from the API call may cause the database transaction to roll
back, but rolling back the database transaction does not undo a successful remote operation.

Exception propagation is not transaction coordination.

If the API succeeds but the database transaction rolls back, the external payment may still have been created.

### Reordering Does Not Eliminate the Problem

One improvement is to invoke the remote API outside the database transaction:

```text
1. Call remote API
2. Begin database transaction
3. Persist result
4. Commit database transaction
```

This avoids holding a database transaction open during the network call, but the two operations remain independent.

Consider:

```text
1. POST /transfers        SUCCESS
2. Database transaction   FAILURE
3. Application retries
4. POST /transfers        SUCCESS
```

Without additional safeguards, the retry may create a second transfer.

Reversing the order does not solve the problem either:

```text
1. Persist transfer       SUCCESS
2. Commit database        SUCCESS
3. POST /transfers        FAILURE
```

Now the database contains a transfer record, but the application cannot assume that the transfer has been created
remotely.

The correct ordering depends on the business operation and its recovery requirements. Neither ordering provides
atomicity.

### Idempotency Keys

For APIs that support idempotency, the application can associate a stable identifier with the logical operation.

For example:

```http
POST /transfers HTTP/1.1
Content-Type: application/json
Idempotency-Key: 7d9e2b8a-6f41-4e73-9a2c-814cbdf37e61

{
  "sourceAccount": "A123",
  "destinationAccount": "B456",
  "amount": 100.00,
  "currency": "EUR"
}
```

If the request is retried using the same idempotency key, the receiving service can recognize that the operation has
already been processed and avoid creating another transfer.

This also addresses an important ambiguity in distributed systems: a request may succeed even when the client never
receives its response.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Remote API

    C->>A: POST /transfers
    activate A
    Note right of A: Process transfer
    Note right of A: Commit result
    A--xC: Response lost (connection failure)
    deactivate A

    C->>A: Retry with same idempotency key
    activate A
    Note right of A: Recognize duplicate
    A-->>C: Return original result
    deactivate A
```

The client cannot determine whether the original request succeeded merely from a timeout. A stable idempotency key
allows the remote service to associate retries with the same logical operation.

The receiving service must enforce this guarantee. Simply sending an idempotency key does not make an endpoint
idempotent.

Idempotency keys must remain stable across retries of the same logical operation, including retries following an
application restart. Generating a new key for each retry defeats the purpose. This means the key must either be 
recoverable from a durable business identifier or be persisted before the first remote invocation. Otherwise, a 
crash after the remote operation succeeds may leave the application unable to reconstruct the original key.

For a deeper discussion, see [Designing Idempotent REST APIs](/designing-idempotent-rest-apis/).

## Related Coordination Patterns

Best-effort 1PC is one approach to coordinating operations across transactional boundaries. Other patterns address
different aspects of the dual-write problem and are often used in combination.

### Transactional Outbox

The transactional outbox pattern addresses the problem of updating a database and publishing an event.

Instead of writing directly to the database and message broker, the application stores both the business update and an
outgoing event in the same database transaction.

```mermaid
flowchart TD
    A["Application"] --> T

    subgraph T["Database Transaction"]
        direction LR
        B["Business Data"]
        O["Outbox Event"]
    end

    T --> C["COMMIT"]
    C --> P["Outbox Publisher"]
    P -->|At-least-once delivery| M["Message Broker"]
```

A separate process publishes committed outbox events to the broker, commonly through polling or change data capture
(CDC). The business update and the intent to publish an event are committed atomically. Publishing the event remains
a separate operation and may happen more than once, so consumers must tolerate duplicate events.

### Idempotent Consumer and Inbox

The inbox pattern complements the outbox by recording incoming messages or their identifiers in the receiving
database. The processed message table introduced earlier is an example of an inbox used for deduplication.

The consumer can atomically record that a message has been processed alongside the corresponding business update.
If the broker redelivers the same message, the consumer recognizes the duplicate and avoids repeating its effects.

```mermaid
sequenceDiagram
    participant B as Message Broker
    participant C as Consumer
    participant D as Database

    B->>C: Deliver message (eventId)
    C->>D: Begin transaction
    C->>D: Insert eventId into inbox

    alt New message
        D-->>C: Insert successful
        C->>D: Apply business updates
        C->>D: Commit transaction
        D-->>C: Commit successful
    else Already processed
        D-->>C: Duplicate eventId
        C->>D: Rollback transaction
    end

    C->>B: Acknowledge message
```

A duplicate identifier should only be treated as successfully processed once the original transaction has committed.
Concurrent attempts must be resolved through the database's uniqueness and transaction semantics.

This provides a practical way to achieve effectively-once database processing on top of at-least-once message
delivery, provided the deduplication and business updates share the same transaction.

### Saga

A saga coordinates a business process across multiple independently committed local transactions. Each participating
service maintains its own state and uses local ACID transactions, while the overall workflow progresses through a
sequence of state transitions.

Sagas are commonly used in microservice architectures where business transactions span multiple service boundaries.
Coordination can be orchestrated through a central coordinator or choreographed through asynchronous events.

For example, an order workflow might:

1. Reserve inventory.
2. Authorize payment.
3. Confirm the order.

If payment authorization fails, the system can release the inventory reservation through a compensating action.

Unlike XA/2PC, sagas do not provide atomicity across participating services. Intermediate states may be visible, and
compensation is not equivalent to an atomic rollback. Some operations cannot be fully reversed.

The benefit is greater service autonomy and reduced coupling between transactional resources. The trade-off is
additional complexity in managing distributed state transitions, retries, compensation, and failure recovery.
Asynchronous workflows can also be harder to trace and reason about than a single database transaction.

Sagas are often combined with transactional outbox and idempotent consumer patterns to make message-driven
coordination more reliable.

The [Distributed Business Transactions](/series/distributed-business-transactions/) series examines these patterns
through three business transactions with different recovery requirements.

### XA and Two-Phase Commit

Two-phase commit (2PC) resembles a wedding ceremony, with the transaction coordinator acting as the priest.

In the prepare phase, each participant promises to commit if instructed, much like exchanging vows. Once everyone
agrees, the coordinator records the decision and instructs them to commit. If anyone refuses, the transaction is
rolled back.

But what if the priest disappears before announcing the decision? Participants that have already prepared may be left
waiting, unable to determine whether to commit or roll back. This illustrates the blocking problem of 2PC.

XA defines a standardized interface through which a transaction manager coordinates compatible transactional resources,
typically using 2PC to provide atomic commit guarantees.

Not every database, broker, or external service supports XA. In particular, ordinary HTTP API calls cannot generally
participate in such a transaction.

## When Is Best-Effort 1PC Appropriate?

Best-effort 1PC is useful when operations span independent resources, the remaining failure windows are acceptable,
and recovery through retries is practical.

It is particularly suitable for message-driven processing where the broker supports redelivery and the database
operation can be made idempotent.

However, idempotency is not a substitute for every consistency guarantee. It prevents repeated execution from creating
duplicate effects, but it does not ensure that an operation which has never completed will eventually succeed.

The choice of coordination patterns depends on the required guarantees rather than implementation convenience alone.

For critical workflows, the design must also account for retry exhaustion, permanently failing operations, ambiguous
outcomes, and reconciliation between systems.