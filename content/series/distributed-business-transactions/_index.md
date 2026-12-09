---
title: "Distributed Business Transactions"
description: "Articles about implementing distributed business transactions, with a focus on durable coordination, compensation, idempotency and exactly-once business effects."
---

*From At-Least-Once Delivery to Exactly-Once Effects*

There are several ways to implement distributed business transactions across services that maintain their own state and
commit their transactions independently.

A workflow engine such as Temporal provides much of the infrastructure required for durable coordination, including
execution state, retry policies, timers and recovery.

But what does it take to implement these transactions without a dedicated workflow engine, using the database and
messaging infrastructure that the services already depend on?

In this series, I explore that question using a betting system implemented with Java, Spring Boot, CockroachDB and
Kafka, including Kafka Streams.

The intention is not to demonstrate that a workflow engine is unnecessary or that implementing the coordination yourself
is preferable. I'm interested in understanding which parts of the complexity are inherent in distributed business
transactions and which parts are a consequence of how we choose to coordinate them.

The series assumes familiarity with database transactions, asynchronous messaging and the saga pattern. The focus is
on maintaining correctness across independently committed transactions in the presence of message reordering,
redelivery, concurrent execution and partial failures.

The implementation covers three customer journeys:

- **Customer Registration:** Coordinating independently committed transactions and handling compensation that arrives
  before the operation it is intended to reverse.
- **Bet Placement:** Preserving participant decisions across redelivery and enforcing financial and spending constraints
  across concurrent business transactions.
- **Bet Settlement:** Coordinating settlement with ongoing bet placement and recovering from missing payout
  confirmations without booking a payout twice.

The same implementation is used throughout the series, with source code, integration tests and runtime demonstrations
available on [GitHub](https://github.com/kai-niemi/betting-system/tree/main).