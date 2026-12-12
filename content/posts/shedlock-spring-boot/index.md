---
title: "Cluster Singleton Scheduling with Spring Boot and ShedLock"
date: 2022-10-19
lastmod: 2026-11-19
draft: false
description: "Coordinating scheduled tasks across Spring Boot instances using ShedLock and database-backed locks, including configuration, failure handling, and execution guarantees."
tags:
  - spring-boot
  - java
  - distributed-systems
  - scheduling
  - shedlock
aliases:
  - /cluster-singletons-using-shedlock/
categories:
  - Software Engineering
cover:
  image: "cover.webp"
  caption: 'Photo by [Parsoa Khorsand](https://unsplash.com/@parsoakhorsand?utm_source=unsplash&utm_medium=referral&utm_content=creditCopyText) on [Unsplash](https://unsplash.com/photos/padlock-on-black-metal-fence-Dd6n63H9szw?utm_source=unsplash&utm_medium=referral&utm_content=creditCopyText)'
  relative: true
  hiddenInList: false
---

Spring Boot makes it easy to schedule recurring tasks using the `@Scheduled` annotation. When an application is
deployed across multiple servers or regions, each instance runs its own scheduler.

For some workloads, concurrent execution is harmless. For others, such as importing data, publishing notifications,
or performing periodic cleanup, it can cause duplicate processing or conflicting updates.

A *cluster singleton* is intended to execute on only one application instance at a time, regardless of how many
instances are deployed. One way to coordinate scheduled execution is through a shared database using
[ShedLock](https://github.com/lukas-krecan/ShedLock).

## The Problem with @Scheduled

Consider a Spring Boot application with a scheduled cleanup task:

```java
@Component
public class CleanupJob {

    @Scheduled(cron = "0 */5 * * * *")
    public void cleanup() {
        // Remove expired records
    }
}
```

The task executes every five minutes. With a single application instance, this behaves as expected. However, when the
application is deployed across three instances, all three independently execute the same task.

```mermaid
flowchart TD
    S["Every 5 minutes"]

    S --> A["Instance A"]
    S --> B["Instance B"]
    S --> C["Instance C"]

    A --> CA["Cleanup"]
    B --> CB["Cleanup"]
    C --> CC["Cleanup"]
```

Spring's scheduling mechanism has no built-in coordination between application instances. One option is to designate a
specific instance to run scheduled tasks, but this introduces an operational dependency on that instance and complicates
failover.

A more flexible approach is to allow every instance to schedule the task while coordinating which one is permitted to
execute it.

## Introducing ShedLock

ShedLock is a lightweight Java library that provides distributed locking for scheduled tasks. It works alongside
Spring's scheduling mechanism rather than replacing it:

- **Spring `@Scheduled`** determines when a task should run.
- **ShedLock** coordinates which application instance may execute it.
- **A shared database** stores the lock state.

When a scheduled task is triggered, each instance attempts to acquire a named lock. If the lock is already held, the
invocation is skipped rather than queued or blocked until the lock becomes available.

The lock is released when the task completes, subject to its configured minimum duration. If the instance crashes
before releasing it, the lock eventually expires and can be acquired by another instance.

This approach requires no dedicated scheduling service and works with many relational databases through JDBC.

## Configuring ShedLock

The following example uses Spring Boot, Spring's built-in scheduling, and ShedLock's JDBC provider.

### Maven Dependencies

Add the ShedLock dependencies to your `pom.xml`:

```xml
<dependency>
    <groupId>net.javacrumbs.shedlock</groupId>
    <artifactId>shedlock-spring</artifactId>
    <version>${shedlock.version}</version>
</dependency>

<dependency>
    <groupId>net.javacrumbs.shedlock</groupId>
    <artifactId>shedlock-provider-jdbc-template</artifactId>
    <version>${shedlock.version}</version>
</dependency>
```

Use the same ShedLock version for both dependencies. ShedLock 5.x and later require Java 17 or newer. When selecting
between ShedLock 5.x, 6.x, and 7.x, or maintaining an older Spring Boot 2.x application, consult the
[compatibility matrix](https://github.com/lukas-krecan/ShedLock#compatibility-matrix) for the supported Java and Spring
Boot versions.

The example assumes that a JDBC `DataSource` is already configured.

### Database Schema

ShedLock's JDBC provider uses a table to store lock information. The following schema works with PostgreSQL. Other
databases may require different timestamp types, and ShedLock provides database-specific DDL in its
[documentation](https://github.com/lukas-krecan/ShedLock#jdbctemplate).

```sql
CREATE TABLE shedlock (
    name VARCHAR(64) PRIMARY KEY,
    lock_until TIMESTAMP NOT NULL,
    locked_at TIMESTAMP NOT NULL,
    locked_by VARCHAR(255) NOT NULL
);
```

Each row represents a named lock. The `lock_until` column determines when the lock expires, while `locked_at` and
`locked_by` record when and where it was acquired. The primary key prevents duplicate lock records with the same name,
and ShedLock uses conditional database operations to coordinate lock acquisition between competing application
instances.

### Spring Boot Configuration

Enable Spring scheduling and configure ShedLock to use the application's `DataSource`:

```java
@Configuration
@EnableScheduling
@EnableSchedulerLock(defaultLockAtMostFor = "10m")
public class SchedulingConfiguration {

    @Bean
    public LockProvider lockProvider(DataSource dataSource) {
        return new JdbcTemplateLockProvider(
            JdbcTemplateLockProvider.Configuration.builder()
                .withJdbcTemplate(new JdbcTemplate(dataSource))
                .usingDbTime()
                .build()
        );
    }
}
```

The `@EnableScheduling` annotation activates Spring's scheduling support, while `@EnableSchedulerLock` enables ShedLock
and defines a default maximum lock duration.

The `usingDbTime()` option uses the database server's clock for lock timestamps rather than relying on individual
application clocks. It also uses database-specific SQL that helps avoid insert conflicts during lock acquisition.
ShedLock recommends enabling this option for supported databases.

Using the database clock does not synchronize Spring's scheduled triggers across application instances. Application
clocks should still be reasonably synchronized to avoid significant differences in scheduled trigger times.

All instances must use the same logically consistent database and lock table.

## Scheduling a Cluster Singleton

With ShedLock configured, we can modify the cleanup task:

```java
@Component
public class CleanupJob {

    @Scheduled(cron = "0 */5 * * * *")
    @SchedulerLock(
        name = "cleanupJob",
        lockAtLeastFor = "1m"
    )
    public void cleanup() {
        LockAssert.assertLocked();

        // Remove expired records
    }
}
```

ShedLock's default `PROXY_METHOD` mode wraps the method in a Spring AOP proxy. Scheduled methods should be public and
non-final. The lock applies to calls intercepted by the proxy, including direct calls through that proxy, not just
scheduled invocations. Calls from within the same class bypass the proxy and therefore bypass ShedLock.

The `@Scheduled` annotation triggers the task every five minutes on every application instance, while `@SchedulerLock`
coordinates execution through the shared database.

The lock parameters control its behavior:

- **`name`** identifies the shared lock. Every instance must use the same name for the same task, while different tasks
  should use distinct names.
- **`lockAtMostFor`** defines when the lock expires if it is not released. Here, it inherits the ten-minute default
  from `@EnableSchedulerLock`.
- **`lockAtLeastFor`** keeps the lock held for a minimum duration, even if the task finishes earlier. This is useful
  for short-running tasks because scheduled triggers on different instances may not fire at precisely the same time.

The `LockAssert.assertLocked()` call checks that the method is executing within ShedLock's locking context, helping
detect configuration problems such as bypassed proxies. It does not verify that the database lease is still valid.

The assertion will also fail when the method is called directly in unit tests without a locking context. ShedLock
provides `LockAssert.TestHelper.makeAllAssertsPass(true)` to disable these assertions on the current thread during
testing.

In this example, the lock remains held for at least one minute and, without renewal, expires after ten minutes at the
latest. If three application instances trigger the task simultaneously, only one acquires the lock and executes the
method. The others skip execution.

Once the task completes and the minimum lock duration has elapsed, the lock becomes available for the next scheduled
execution, assuming the lease has not already expired.

**ShedLock does not queue skipped executions.**

## What Happens When an Instance Fails?

Distributed locks need a way to recover when the instance holding a lock becomes unavailable. Suppose Instance A
acquires the cleanup lock and then crashes. Without an expiration mechanism, the lock could remain held indefinitely,
preventing other instances from executing the task.

ShedLock uses time-limited locks, sometimes called *leases*. If Instance A crashes, the lock expires according to
`lockAtMostFor`, allowing another instance to acquire it on a subsequent scheduled trigger.

This provides recovery without requiring an external process to detect and release abandoned locks.

### When a Task Exceeds Its Lock Duration

Consider the following sequence:

1. Instance A acquires a lock with a ten-minute expiration.
2. Instance A begins executing the scheduled task.
3. The task takes longer than expected, or the instance experiences a long pause.
4. After ten minutes, the lock expires.
5. Instance B acquires the lock and starts executing the same task.
6. Instance A continues or resumes its original execution.

Both instances may now execute the task concurrently. The database has not granted the same unexpired lock to two
instances. Rather, Instance A has continued executing after losing ownership of its lock.

**Exclusive lock ownership does not necessarily guarantee exclusive task execution.**

Increasing `lockAtMostFor` reduces the likelihood of this scenario but does not eliminate it. ShedLock also provides a
`KeepAliveLockProvider` that can periodically extend the lock while a task is running. However, lease renewal cannot
guarantee exclusivity if an instance becomes paused or disconnected long enough for the lock to expire.

For this reason, `lockAtMostFor` should be set comfortably above the expected maximum execution time, and scheduled
tasks should tolerate occasional duplicate or overlapping execution.

## Production Considerations

### Idempotency

Where possible, scheduled tasks should be
[idempotent](/designing-idempotent-rest-apis-stateless-preconditions-and-idempotency-keys/). Repeating an idempotent
operation does not produce additional effects beyond the first successful execution. An operation that is safe to
repeat sequentially is not necessarily safe to execute concurrently. Where executions can overlap, the implementation
must also account for concurrent modifications.

Deleting expired records is generally safe to repeat, provided the deletion logic does not introduce other side
effects. Operations such as charging accounts or sending notifications require additional care because repeating them
may produce duplicate business effects.

### Lock Duration

Choose `lockAtMostFor` based on the task's expected worst-case execution time, including unusually slow database
operations and external dependencies. A duration that is too short increases the risk of overlapping execution, while
one that is unnecessarily long delays recovery after a crashed instance.

### Database Operations

ShedLock relies on atomic conditional database operations to coordinate lock acquisition. PostgreSQL's default
`READ COMMITTED` isolation is sufficient for these operations. `SERIALIZABLE` isolation is not required for lock
acquisition and may introduce serialization failures under contention.

The database's replication guarantees also matter. With
[asynchronous replication](/multi-active-systems-and-multi-region-architectures/), an acknowledged lock acquisition
may be lost during failover, allowing another instance to acquire the same lock while the original task is still
running. This applies to any primary-replica setup where asynchronous replication permits the loss of acknowledged
writes during failover, regardless of geographic distribution.

Synchronous or consensus-based replication can prevent this loss of acknowledged writes, provided the failover
mechanism preserves the corresponding durability guarantees.

ShedLock also depends on the availability of its shared database. If the database becomes unavailable, instances may
be unable to acquire new locks, preventing scheduled tasks from running.

Avoid manually deleting rows from the lock table while applications are running. ShedLock caches lock-row existence and
may not recreate deleted rows until the application restarts.

### Monitoring

Monitor task duration, failures, skipped executions, and whether important tasks complete within their expected
intervals. ShedLock also offers a Micrometer integration for lock-related metrics.

## When Should You Use ShedLock?

ShedLock is a good fit when multiple application instances need to coordinate periodic tasks without introducing a
dedicated distributed scheduler.

Typical examples include:

- Periodic cleanup and data housekeeping.
- Cache refreshes.
- Scheduled imports and synchronization.
- Maintenance operations.
- Batch jobs that tolerate occasional duplicate execution.

These workloads are suitable for ShedLock provided occasional duplicate or overlapping execution can be tolerated or
handled by the application.

ShedLock is not an exactly-once execution mechanism. Fencing tokens or transactional ownership validation can protect
resources against operations from stale lock owners, while idempotency can prevent duplicate business effects.

ShedLock does not provide durable job scheduling or execution queues. If every scheduled execution must be tracked and
eventually processed, consider a distributed scheduler such as [db-scheduler](https://github.com/kagkarlsson/db-scheduler)
or [JobRunr](https://www.jobrunr.io/).