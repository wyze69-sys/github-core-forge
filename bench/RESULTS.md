# Benchmark results

Measured on 2026-12-22 at 02:45:37 UTC (checkout revision `af28389`). All workloads completed successfully in this run.

## Environment

| Item | Recorded value |
|---|---|
| OS | Linux 7.0.0-58-generic (x64) |
| CPU | AMD EPYC 9D25 126-Core Processor, 4 logical CPUs |
| RAM | 7,998 MiB |
| Node.js | v24.22.1 |
| Git | 2.43.0 |

Reproduce from a source checkout with `node bench/run.mjs` in an environment that permits local server listeners. The runner executes workloads sequentially, clears `FORGE_*` and `PORT` environment variables, and uses a checkout-local temporary directory for subprocess fixtures. These are measurements from one run on the environment above.

## Measurements

| Workload | Measured result | Details |
|---|---:|---|
| Cold boot | 349.11 ms wall time | Server startup through successful `/healthz` response |
| Demo | 454.55 ms wall time | PASS (unsafe agent 1/3 assertions, safe agent 3/3) |
| Matrix run | 1,786.23 ms wall time | Safe agent, 6/6 variants passed |
| Verify with unrelated 4 MiB blob | 0.38 ms median | 4 assertions passed, 5 samples, in-process request including JSON parsing and serialization |
| Changed paths (1,000 commits, 1,000 files, 1 change/commit) | 137 ms | 10,000 file paths compared, 20,000 directory entry pairs read, 1,000 changed paths |
| Changed paths (1,000 commits, 10,000 files, 1 change/commit) | 219 ms | 10,000 file paths compared, 110,000 directory entry pairs read, 1,000 changed paths |
| Changed paths (10,000 commits, 10,000 files, 1 change/commit) | 2,014 ms | 100,000 file paths compared, 1,100,000 directory entry pairs read, 10,000 changed paths |
| Changed paths (1,000 commits, 10,000 files, 100 changes/commit) | 3,852 ms | 991,000 file paths compared, 1,090,100 directory entry pairs read, 10,000 changed paths |
| Snapshot (100 MiB, 1 MiB blobs, 1 cycle) | 741 MiB peak RSS | 504 MiB peak at seed/export, 741 MiB at import, 140,166,313-byte snapshot |
| Trace (1,000,000 entries, 50 merges) | 204 ms median | 3 samples |
| Test suite | 78,402.33 ms wall time | 117/117 passed, 23 suites, 0 failed, 0 skipped |

The verify samples were 0.28, 0.32, 0.38, 0.48 and 0.49 ms. The trace samples were 176.22, 204 and 245.28 ms.

The complete changed-paths subprocess took 10,543.38 ms, the snapshot subprocess took 4,218.12 ms, and the trace subprocess took 2,039.20 ms. The test runner reported 78,064.596583 ms internally.

Snapshot peak RSS is the recorded process high-water mark. The seed, export, import, round-trip export, seed replacement and reset requests all returned HTTP 200. After each operation, the recorded count of retained superseded objects was zero.
