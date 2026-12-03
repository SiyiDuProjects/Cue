# Cue performance and invariant checks

The [final measurements and coverage inventory](2026-12-03-cue-verification.md) compare the same starting revisions with the completed changes. This page records the intermediate results at desktop `b85ab62` and cloud `d4b86be`.

Compared with desktop `9fcc550` and cloud `765d6ff` on Apple silicon using Node 24.21.0. The figures below measure the local implementation with in-memory SQLite, synthetic media and a simulated provider. Network latency to Sites and OpenAI, actual recognition, and model generation time remain unmeasured.

## Latency

Each cell is the median of three fresh processes. Each process warms up, then takes seven measurements. The same benchmark scripts ran on both revisions, in the order old, new, new, old, old, new. The cloud script exercises the request handler for polling, `readContext` for pagination, and `runAnswer` through the first emitted answer delta. All times are milliseconds.

| Workload | Before | After | Speedup |
| --- | ---: | ---: | ---: |
| Decode a 1 KiB SSE payload, 1 KiB chunks | 0.019 | 0.017 | 1.1× |
| Decode a 1 MiB SSE payload, 256 B chunks | 190.989 | 1.620 | 117.9× |
| Decode a 1 MiB SSE payload, 16 KiB chunks | 3.732 | 0.609 | 6.1× |
| Empty remote poll, 1,000 historical commands | 0.089 | 0.070 | 1.3× |
| Empty remote poll, 10,000 historical commands | 0.315 | 0.058 | 5.4× |
| Empty remote poll, 100,000 historical commands | 2.623 | 0.056 | 46.8× |
| Unchanged context cursor, 1,000 archived images | 0.053 | 0.025 | 2.1× |
| Unchanged context cursor, 100,000 archived images | 2.746 | 0.024 | 114.4× |
| Save and read one complete 1 MiB screenshot | 39.660 | 14.693 | 2.7× |
| Server ask to first delta, zero pages | 0.120 | 0.123 | 1.0× |
| Server ask to first delta, eight pages, simulated 5 ms per object read | 51.534 | 6.540 | 7.9× |
| About 10 s of dual PCM, 480 samples per packet | 40.439 | 12.579 | 3.2× |
| About 10 s of dual PCM, 1,024 samples per packet | 38.573 | 12.240 | 3.2× |

The SSE parser now scans each decoded chunk once and enforces the existing decoded-buffer limit (4 × 1024² UTF-16 code units) for every event across chunk boundaries. A previously accepted oversized event that arrived whole now raises the same error as a fragmented one. Two partial indexes restrict database reads to recent visible images and queued commands for the requested desktop. Screenshot reads for an answer overlap and retain the clicked order. PCM stays in typed arrays through resampling. A recording-clock tick updates only the clock component. Completed answer cards reuse their rendered Markdown when the message is unchanged.

Run `node apps/cloud/scripts/bench-read-paths.mjs` and `node tests/bench-transcription.mjs` from the outer repository. To compare an earlier revision, run copies of the same scripts from the corresponding paths in that checkout. The scripts use synthetic input and perform no live operations.

## Reproduced counterexamples

| Input or timing | Old behavior | Observable regression property |
| --- | --- | --- |
| SSE records separated by a bare CR | A complete event disappeared | Every byte split of a multilingual stream gives the same events with LF, CRLF or CR, including multiline data and an incomplete tail. |
| A valid image ID such as `constructor` | The reader skipped an original that had never been delivered | Two readers independently receive the expected original bytes through both historical and incremental pagination. |
| A screenshot arrives between drain completion and clearing the running promise | The new original remained queued with no upload running | Across five microtask offsets, both originals settle in order, including after an explicit retry. |
| A token request receives an already-aborted signal | It contacted the issuer before rejecting | Pre-cancellation makes zero issuer calls. Cancellation in flight cannot produce a usable token. |
| Two uploads with the same ID both reach storage before either commits the image row | The losing identical upload raised a database uniqueness error | All requests with the committed bytes succeed. Different bytes get a conflict. Exactly one image row survives. |

## Historical coverage

The two base revisions cover 77 outer and 49 private cloud commits reachable from their checked-out histories. The GitHub closed-issue lists were empty. Release notes and regression fixtures identify the following families. Commit counts include features, releases and migrations. They do not supply a denominator for every defect ever fixed.

| Historical change | Property and evidence |
| --- | --- |
| Primary capture and source selection, `daa5190` | All six permutations of two monitors and a window give the same primary monitor. Explicit capture selection leaves loopback audio on the primary monitor. |
| Native delivery gaps and stale tails, `fe98e66`, `25658a8` | The Swift mailbox agrees with an independent retained-frame suffix and byte-accounting model across 1,024 traces. Native delivery scenarios separately exercise run-loop modes, stop and restart. |
| Client-owned transcription and recovery, `04734b6`, `55457ba`, `0819814` | All 960 two-packet splits of 961 PCM samples preserve upstream bytes and VAD frames. Reordered saves and replays preserve the highest revision and first timestamp. The cross-client suite exercises lost ACKs and database failures. |
| Shared cutoff and cancellation, `6a0b8f9` | All 20 interleavings of two ordered commit/final/save streams, each with six cancellation positions and a success case. A stale ACK cannot release the answer. Both tails retire. |
| Original-image delivery and independent cursors, `4cc75c7`, `be842c7`, `31be9be`, `0947048`, `0f40847` | Vary baseline size, old/new read order, image sizes, padding and escaped transcript text. Check actual original bytes, positions, page counts, wire budget and previously omitted originals. |
| Ordered attachments and the clicked question, `4f66ef9` and cloud `765d6ff` | All six completion orders of three object reads preserve the clicked order. The existing cross-client test also sends the next question while the clicked attachment is uploading. |
| Remote receipts and owner takeover, `146ee44`, `94e6f68`, `0f40847` | Exercise queue state, two generations, heartbeat expiry, exact TTL and FIFO batch boundaries on 736 rows. Existing route tests force takeover between the claim and delivery checks. |
| Final-answer persistence, cloud `765d6ff` | All seven reachable schedules of acknowledged writes, errors before commit and lost replies after commit preserve visible text. Resubmitting the same ID delivers history with exactly one model invocation across both attempts. |
| Encrypted desktop connection migration, `64e54ef` | Zero through three encryption failures followed by one or three reloads yield one successful migration, the original credential and no partial export. |
| Real-device and retired features | Signing and privacy grants, Spotlight/LaunchServices, Windows compositor exclusion and the historical Sites CPU ceiling depend on their environments. Archived notification, App Shot and panel UI fixes have different entry points from the current clients. These remain outside the generated property coverage. |

The property suites run through the normal cloud and desktop test commands. Additional cases live in `apps/macos/Sources/CueChecks`. Existing examples also cover model output replay, capture during upstream rotation, and browser document parsing. An exhaustive account of undocumented fixes or all provider and OS behaviors remains open.

## Formal results

Running `z3 tests/proofs/cue.smt2` with Z3 5.4.1 returned `unsat` for seven counterexample searches. The command-ID model proves at most one claim by induction from absence through enqueue, claim, completion, failure and image save. It assumes atomic database transitions and no command ID reuse after deletion. Delivery to a remote operating system is a separate event.

The cursor model proves that a published position adds only IDs selected for a successfully rendered page and retains previously seen IDs. A transport failure after commit leaves the caller’s prior cursor usable. The revision model proves by induction that the highest revision stays current, an existing revision keeps its payload, and a replaced owner cannot insert. The two arithmetic checks cover PCM byte conservation and exclusion of later ordinals on a matching stream. The latter assumes ordered commit confirmations and a fixed channel cutoff. The generated implementation tests exercise those assumptions over the stated domains. The SMT file models these transitions explicitly and has no runtime dependency in Cue.

## Size and verification

| Tracked production source | Before | After |
| --- | ---: | ---: |
| Shared packages, desktop renderer/host/worklet/HTML, native Cue and CueCore | 7,608 | 7,518 |
| Cloud worker, handwritten web, database schema and SQL migrations | 3,406 | 3,396 |
| Total | 11,014 | 10,914 |

This counts physical lines including comments and blanks. Test programs, build tooling, documentation, generated bundles and migration snapshots are outside this metric. Net production reduction was 100 lines (0.91%). Shared controls replace duplicate rendering and the native app drops an obsolete transcript store that only its old check invoked. The added tests, models and migration metadata increase the total repository size in lines.

Cloud passed 65 tests, desktop capture passed 51 with one Windows-specific skip, and all 11 cross-client scenarios passed. Native debug and release checks exercised the mailbox property and 117 native audio-delivery checks. Electron loaded the built overlay, Mac transcription bridge, remote page and settings page using synthetic inputs. The Worker artifact validated, the Mac package passed signature verification and the Windows x64 installer passed archive inspection. The artifacts were built separately from the installed app. Production deployment, installation and live device acceptance are separate from these results.
