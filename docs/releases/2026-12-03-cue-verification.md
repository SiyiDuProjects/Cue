# Cue performance, code size and regression coverage

Compared with desktop `9fcc550` and cloud `765d6ff`, three of 23 local workloads exceeded 100×. The largest gain was reading an unchanged transcript cursor with 100,000 archived turns. A complete text-only answer on a new timeline improved 1.5×. Live provider latency and production end-to-end response time remain unmeasured.

## Latency

All figures are milliseconds on Apple silicon with Node 24.21.0. Each value is the median of three fresh processes. Each process used a warm-up and seven timed measurements. Run order was old, new, new, old, old, new. The same scripts and synthetic inputs ran on both revisions. The archive sizes for the web, transcript and complete-answer cases count archived turns **and** an equal number of archived answers.

| Local workload | Before | After | Speedup |
| --- | ---: | ---: | ---: |
| Idle desktop poll, 1,000 historical commands | 0.089 | 0.065 | 1.4× |
| Idle desktop poll, 10,000 historical commands | 0.314 | 0.060 | 5.2× |
| Idle desktop poll, 100,000 historical commands | 2.641 | 0.057 | 46.3× |
| Decode a 1 KiB stream event in a 1 KiB chunk | 0.019 | 0.018 | 1.1× |
| Decode a 1 MiB stream event in 256 B chunks | 191.225 | 1.568 | 122.0× |
| Decode a 1 MiB stream event in 16 KiB chunks | 3.775 | 0.592 | 6.4× |
| Unchanged context cursor, 1,000 archived screenshots | 0.052 | 0.025 | 2.1× |
| Unchanged context cursor, 100,000 archived screenshots | 2.724 | 0.025 | 109.0× |
| Save and read a complete 1 MiB screenshot | 39.134 | 14.289 | 2.7× |
| Ask to first delta, zero screenshots | 0.131 | 0.105 | 1.2× |
| Ask to first delta, eight screenshots at 5 ms/object | 51.099 | 6.546 | 7.8× |
| Active web poll, empty archive | 0.180 | 0.142 | 1.3× |
| Unchanged transcript cursor, empty archive | 0.051 | 0.037 | 1.4× |
| Complete text-only answer, empty archive | 0.196 | 0.129 | 1.5× |
| Active web poll, 1,000 archived turns and answers | 0.134 | 0.062 | 2.2× |
| Unchanged transcript cursor, 1,000 archived turns and answers | 0.078 | 0.027 | 2.9× |
| Complete text-only answer, 1,000 archived turns and answers | 0.210 | 0.105 | 2.0× |
| Active web poll, 100,000 archived turns and answers | 4.998 | 0.060 | 83.3× |
| Unchanged transcript cursor, 100,000 archived turns and answers | 3.886 | 0.026 | 149.5× |
| Complete text-only answer, 100,000 archived turns and answers | 8.495 | 0.099 | 85.8× |
| Complete answer with 16 short prior exchanges at 5 ms/object | 101.076 | 25.532 | 4.0× |
| 10 s of dual PCM, 480 samples/packet | 37.772 | 12.638 | 3.0× |
| 10 s of dual PCM, 1,024 samples/packet | 37.320 | 12.016 | 3.1× |

The complete-answer workload runs from the server receiving an ask through final persistence with a synthetic provider. The first-delta workload stops at the first visible text event. The 5 ms object-read delay is injected independently on each read. Elapsed times include local SQLite and handler work. Sub-millisecond results are sensitive to host load.

On the web, initial JavaScript fell from 2,789,578 to 968,699 uncompressed bytes (65.3%). The first fenced code block fetches a further 1,822,923 bytes. A loopback browser verified zero grammar requests for plain text and one request followed by highlighted DOM spans for code. Together the two new scripts are slightly larger than the original script. Windows no longer schedules the 10 ms socket-drain timer while its queue is empty. Under backpressure, one outstanding timer resumes delivery. Synthetic native PCM overflow evicts the oldest frame in amortized constant time.

To reproduce, run `node apps/cloud/scripts/bench-read-paths.mjs`, `node apps/cloud/scripts/bench-timeline.mjs` and `node tests/bench-transcription.mjs`. For the old revisions use copies of these exact scripts in the same relative locations.

## Source size

| Handwritten production source | Initial | Final |
| --- | ---: | ---: |
| Outer app and shared packages | 7,608 | 7,539 |
| Private cloud app, schema and SQL migrations | 3,406 | 3,452 |
| Combined | 11,014 | 10,991 |

This uses the same physical-line count as the [initial audit](2026-12-03-performance-and-invariants.md). It includes comments and blank lines. The combined change removes 23 lines (0.21%). The shared composer, desktop conversation, capture bridge and snapshot sender replaced duplicated code. Correct handling of concurrent writes, delayed capture events and bounded history replay added production code. Tests, solver inputs, build scripts, generated bundles and migration snapshots are outside the denominator. The repositories gained regression and verification code.

## Regression coverage

The two repositories had 78 outer and 50 cloud commits reachable from local refs immediately before the final changes. Each repository's GitHub issue list returned zero records. The 44 outer commits from `c520a4b` through `b85ab62` and 37 private commits from the matching redesign through `d4b86be` describe the current architecture. The other 34 outer and 13 private commits predate it. A release, design change or merge can span several fixes or contain none. The available records do not establish a count of every historical defect.

| Outer history grouped by main change | Revisions through b85ab62 | Evidence and limits |
| --- | --- | --- |
| Capture source, media lifetime, tail, uploads and answer cutoff | 4f66ef9, 6a0b8f9, 0819814, 55457ba, 0947048, 25658a8, fe98e66, 04734b6, daa5190, aaa4579, b70262e | Source-order and dual-channel interleavings, retry and cancellation cases, 2,048 native mailbox traces, Windows host lifecycle model and native delivery harness. Real OS permission and audio routing depend on the device. |
| Context, receipts, single timeline, panels and answers | 0f40847, e47f243, 31be9be, be842c7, 4cc75c7, 94e6f68, 8f6676a, d018d08, 6dbec20, b513b1f, 5ad6710, 146ee44, 31d35bc, 53d1d2f | Original bytes, cursor identity and size, owner takeover, replay and request idempotence. The discovery test exercises 27 header, metadata and method combinations. The built browser and overlay tests exercise the current interfaces. |
| Host identity, permissions, appearance, archived App Shot | 64e54ef, 76ffe34, 8908bb9, 9d283ae, acc6237, f6d6fc0, aaf95ff, f90378c, 1f0b03a | Credential migration with injected encryption failures, built renderers, light/dark layouts and local signing. Login items, compositor behavior, LaunchServices and TCC depend on the OS. App Shot has no current entry point. |
| Documentation, release and operating instructions | 9fcc550, fb42f26, 9884607, 721f164, 04f1a1e, d8bcfdd, 491acf2, e93f836 | Release notes preserve device acceptance evidence at the revision tested. |
| Redesign and first optimization | c520a4b, b85ab62 | The initial audit lists reproduced failures and generated domains for direct transcription, command claims, snapshots, cursors, streaming and screenshot saves. |

The private checkout records its commit-level mapping in `apps/cloud/tests/history-coverage.md`. The earlier histories include server-owned audio, notifications, retired panel interfaces, deployment scripts and older app hosts. Tests exercise the surviving storage and identity paths. The historical interfaces and undocumented fixes have no complete present-day regression inventory.

### Additional counterexamples and implementation checks

| Behavior | Cases exercised at the implementation boundary |
| --- | --- |
| A late capture event belongs to its original recording | Delay either permission request, upstream start, an old track's end or shutdown while starting another recording. The new recording survives, old resources close and later commands still drain. |
| Reads and replay follow the actual order of answers | Freeze the clock across three asks with IDs out of lexical order. Incremental polling sees every final state, reconnect history and model input retain order, and the web renders the latest click even with numeric and object-property-like IDs. |
| A remote command has one payload and one receipt | Duplicate a command with different text, effort, generation or image. Check ordered bulk reads with missing and duplicate IDs, both exact expiry boundaries and a screenshot acknowledgment naming a different original. Both desktop clients retain an unconfirmed original. |
| Later clicks progress independently | Fail one enqueue, queue ten more and verify that every pending receipt gets polled. Remove a screenshot before its late receipt and check it stays removed. Advance the web timeline an hour with no further answer writes and check the expired card disappears. |
| Simultaneous writes preserve stored facts | Race first-time timeline creation, near-limit material inserts and revision-checked deletes. Check that the returned timeline exists exactly once, quotas hold at commit and a conflicting delete preserves the replacement. |
| Materials round-trip through the public reads | Check 49 combinations of Unicode, embedded NUL, literal escapes, quotes and line breaks against a code-point reference count. Page around four surrogate-pair boundary positions. Read the original file, settings text and MCP pages. |
| Only selected historical objects and revisions contribute | Compare bounded SQL with an independent per-ID oracle over revision and watermark patterns. Permute object completion, vary the one-hour and 16-turn limits, inject read failures and exercise the budgeted parallel and legacy serial paths. |
| Partial and completed output obey the same size limits | Partition provider events or deliver only a completion. Answer text is bounded at 200,000 UTF-16 units and overlength answers fail with bounded visible text. Reasoning display is capped at 50,000 units. Successful completion still archives the full provider output. |
| Publishing one transcript update has bounded work | Keep up to 64 unacknowledged turns and check a publish visits only its own snapshot. The retry timer still sends due snapshots and exact revision acknowledgments clear them. |

## Formal verification

Z3 5.4.1 returned `unsat` on all 16 counterexample queries in `tests/proofs/cue.smt2`. The original seven check command claim uniqueness, immutable cursor publication, snapshot ownership and revision selection, PCM byte accounting and answer cutoffs. The other nine check quota initialization and preservation, visibility after a watermark, padded base64 size, polling coverage for a stable pending set, a stale recording generation, FIFO transfer order, amortized queue cost and the history replay budget.

The models assume atomic SQLite transitions, ordered commit confirmations, accurate bounds on stored history and the stated timer and generation transitions. Implementation properties exercise these assumptions with actual SQLite, the production state machines, and built browser assets. Provider internals, operating-system scheduling, arbitrary input programs and unenumerated invariants remain outside the proofs. Run `z3 tests/proofs/cue.smt2` to repeat the checks.

## Acceptance

Cloud tests passed 80/80. Desktop capture passed 55, with one Windows compositor-specific test skipped on macOS. All 11 cross-client scenarios passed. The native offline program passed 19 checks including the generated mailbox traces. The native audio-delivery harness passed 121 checks. Electron exercised capture continuity, the Windows overlay, the Mac content bridge, the hosted remote page and real PDF/DOCX extraction with the network blocked outside loopback. The Worker artifact and schema migrations validated. The signed Mac build passed strict signature verification. The Windows x64 installer was built and its contents inspected.

These results cover the checked-out source and local build artifacts. Production deployment, installation, physical Mac/Windows audio capture and a paid provider round trip were outside this run. The project's existing decision to skip another hour-long live test still applies.

## Production deployment

On 2026-12-03 at 10:18:43 UTC, Sites confirmed deployment `appgdep_6b1141f726e48191a02f9b4f425d07e8` succeeded for **version 44** at [cue.siyidu.com](https://cue.siyidu.com). The saved version points to private cloud commit `3e56a196d1a7a3c79a027ab9ab464c789681e1c2`, pinned by outer commit `45e715c`. The existing owner-only policy and environment revision 3 were in use. All 80 cloud tests and Worker artifact validation passed during release packaging.

Authenticated GETs to the production domain returned the interview and settings pages. Both contained the built HTML plus a hosting insertion and referenced the expected assets. The entry script (968,699 bytes), deferred highlighter (1,822,923 bytes), stylesheet (800,156 bytes) and theme script all matched local bytes. The connected Cue MCP successfully read the material catalog.

The archive included additive index migrations `0010_read_indexes` and `0011_message_reads`. Sites applies hosted migrations during deployment. The live D1 overview returned the existing `DB` binding and 21 user tables. It exposes neither index definitions nor a migration ledger for direct inspection. This publication updated the cloud service and hosted web client. The previously installed desktop binaries keep their existing versions.
