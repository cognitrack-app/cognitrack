# Phase 5C.3 — Android producer and acknowledgement

Reviewed on 2 January 2027. The producer and adapter can be tested locally. Live synchronized Android intervals remain unavailable.

## Ownership and durability

- The measurement producer attaches to an existing account capture grant with an independent lease and enrollment generation. Detach preserves the queue. Explicit retirement deletes the bound queue and key. Neither operation grants capture permission or stops scalar capture.
- The production store uses Android Keystore AES-GCM and AtomicFile in the no-backup directory. The queue becomes readable only after persistence. Failed reads, corrupt state and enrollment mismatch block use and preserve evidence for explicit recovery.
- Only the oldest pending sequence can be acknowledged. Stale, duplicate and future acknowledgements cannot clear another batch. A lost response can be confirmed against the matching enrollment checkpoint. The producer limits each batch to 512 observations and the queue to 200 batches.
- The runtime forwards the sequence and optional correction boundary to persistence. A single committed snapshot is required before acknowledgement. Crash redelivery still requires a production store that recognizes repeated commits across restarts.

## Evidence restrictions

The merged foreground service has a gated preview poll. Its opt-in producer hook accepts independently bracketed activity or inactivity only. Usage history is wall-clock evidence. An interactive screen alone cannot prove user activity. History replacements without a trustworthy monotonic correction boundary are excluded. The current Android source cannot supply the evidence required for live overlap. The app keeps interval availability false and automatic activation disabled.

## Local verification

| Check | Outcome |
| --- | --- |
| `bash test/native/run_android_capture.sh --source` and the default runner against compiled Live debug classes | Passed both ways, including failed saves, reopen, ordered receipts, owner and enrollment isolation, corrupted state, overflow and corrections |
| Kotlin compilation against Android SDK 36 with JDK 21 | All 18 main Kotlin files compiled |
| Kotlin producer fixture and Flutter method-channel test | Reopened the JVM queue, checked its wire map against `producer-batch-v1.json`, then injected that same fixture through Flutter. A failed commit produced no acknowledgement. A successful retry preserved the correction and acknowledged sequence 1. |
| Gradle Live and Demo debug APKs | Both built. APK signatures verified and both packages target SDK 36. |
| Swift Screen Time authorization probe | Type-checked with iOS SDK and Flutter framework, warnings treated as errors |

The debug builds used the CI synthetic Google Services configuration and a temporary local SQLite binary cache in an isolated build copy. No Firebase credentials, APK, configuration or package overrides are committed. These checks cover packaging and JVM behavior. The JVM test store and mocked Flutter channel cannot verify Android Keystore, real OS callbacks, service survival, device power management or actual cross-device measurement. A release build and physical device validation are still required.
