# OpenCI runs

A public, self-contained GitHub Actions workflow that runs the tests of one public repository
commit inside a network-isolated sandbox and reports the result as a single log line.

Nothing here needs a secret. The workflow has `permissions: contents: read`, never references the
Actions token, and does not check out any repository.

## Contract

Trigger: `workflow_dispatch` only, with four required and two optional string inputs.

| Input | Format |
| --- | --- |
| `repo` | `owner/name` of a **public** GitHub repository |
| `sha` | full 40-character lowercase hex commit id |
| `run_id` | UUID |
| `timeout_sec` | integer `1..3600` |
| `command_b64` | optional: base64 of a shell command (at most 4096 bytes, at most 8192 base64 characters) |
| `proxy_token` | optional: opaque token, `[A-Za-z0-9._-]`, at most 256 characters |

The run is named `OpenCI <run_id> <repo>@<sha>`; the single job is named `OpenCI` and runs on
`[self-hosted, fishbowl]` with a 61-minute workflow limit.

The result is exactly one log line:

```
OPENCI_REPORT:<base64 of UTF-8 JSON {"status":"passed|failed|error","log":"..."}>
```

The whole line is at most 8000 bytes; a longer log keeps its beginning and, preferably, its end.
`passed` means the tests passed. `failed` means tests, the build, the timeout or a resource limit
failed. `error` means infrastructure or input problems (invalid input, source rejected, no
sandbox available). The workflow succeeds only for `passed`; the other two statuses fail it.

## What runs

1. `Fetch pinned scripts` downloads the files in [`openci/`](openci) from
   `raw.githubusercontent.com` at the workflow's own `github.sha`, so the scripts are exactly the
   committed ones. No token is used.
2. `run.sh` validates every input against a fixed pattern, provisions pinned toolchains (each
   archive is checked against a SHA-256/SHA-512 pinned in `provision.sh`), picks a sandbox, and runs
   `batch.js` with an empty environment.
3. `batch.js` is the OpenCI runner's `batch.ts` bundled for Bun. It downloads the commit archive
   unauthenticated from `codeload.github.com` (no redirects, size and entry limits, no links or
   path escapes), applies a static policy scan, and runs the selected command in the sandbox. Without
   a caller or `.openci.yml` command it first tries the pinned Go, Node and Python templates and,
   when those do not match, derives a script from the repository workflow or wider detection (both
   run in command mode, described below).

| Detected | Command inside the sandbox |
| --- | --- |
| `go.mod` | `go test -count=1 ./...` (Go 1.27) |
| `package.json` and `test/*.js` or `*.test.js` | `node --test --test-reporter=tap` (Node 24, built-in `node:test`) |
| `test*.py` under `src/` or `tests/` | `python3 -I` with `unittest` discovery (Python 3.13) |

Node and Python need at least one passing test. Go follows `go test`.

### Command mode

A command replaces the detection above. The `command_b64` input wins; otherwise `.openci.yml` at the
repository root is used:

```yaml
command: make test   # string, at most 4096 bytes
image: debian        # optional; the only value
```

Any other key is an `error`. The command runs as `/bin/bash -lc <command>` in the same bubblewrap
(or Docker) sandbox, but on a full Debian bookworm-slim root filesystem that is a fresh writable
copy per job, so `apt-get`, `pip` or `cargo` can install into it. The pinned Go, Node, Python and
Bun runtimes are mounted read-only at `/opt/*` and put on `PATH`; the source is writable at `/work`.
Exit code 0 is `passed`, anything else is `failed`; no passing-test count is checked. The job is
uid 0 of its own single-id user namespace, with no capabilities and nothing mapped to host root.

The network namespace stays empty. The only way out is a unix socket to a relay on the runner that
opens TLS to the OpenCI proxy (`OPENCI1 <token>` preamble, then an ordinary HTTP forward proxy), which
only reaches allowlisted package registries. A forwarder inside the sandbox exposes it at
`127.0.0.1:3128` (`http_proxy`, `https_proxy`, apt and cargo are configured). The token never enters
the sandbox. Without `proxy_token` the command runs offline.

When there is no command, the pinned Go, Node and Python templates run first if they recognise the
layout. Otherwise the runner derives a script from the repository's GitHub Actions workflow
(`.github/workflows/*.yml` triggered by `push` or `pull_request`: one linux job, its `run` steps in
order, known `setup-*` actions mapped to the mounted runtimes or rustup/uv, everything that needs
secrets skipped), then falls back to wider detection (a `package.json` test script, pytest, Cargo,
Gradle/Maven, a Makefile `test` target, Deno). Both run like a command, so they need the proxy to
install anything. When none of this applies the result is `error` with a note that starts with
`no-tests:`.

## Isolation

Tested code only ever runs inside one of these, and both have no network of their own (command mode
reaches only the proxy relay described above), no credentials and a fixed environment. The pinned
templates mount the source read-only; command mode (commands and workflow-derived or widened-
detection scripts) uses a per-job writable copy:

1. **bubblewrap** when the host can create user, IPC, PID, network, UTS and cgroup namespaces.
2. **Docker with `--network none`** otherwise, through `docker-shim.sh`: in the pinned templates a
   read-only root and source mount, `/tmp` as a size-limited tmpfs, all capabilities dropped,
   `no-new-privileges`,
   Docker's default seccomp profile, memory (no swap), CPUs and processes limited from the runner's
   resources. The image is an empty local image created with `docker import`; nothing is pulled. In
   command mode the Debian root is imported the same way and the container user stays the runner's
   user (root only on rootless Docker), so `apt-get` works only there.


Before the tests start, `sandbox.sh` runs a probe through the chosen backend that checks the
sandbox sees only a loopback interface, cannot connect out and cannot write to the source mount.
If neither backend works, the run ends with `error` and the tests are **not** executed.
There is no unprotected fallback.

The runner host needs `curl`, `tar`, `coreutils`, `util-linux` (`prlimit`), `ldd`, and either `bwrap`
or a Docker daemon the runner user can use (unix socket). Linux x86-64 only.

## Time budget

The workflow is limited to 61 minutes (`timeout-minutes: 61`), and `run.sh` has a 3570-second
budget measured from its own start after the Fetch step. After provisioning and the source
download, the test timeout is `min(timeout_sec, remaining budget)`, so a result is always reported
before the job is cut off. A `timeout_sec` of 3600 gives up to about 3555 seconds of test time.

## Build (maintainers)

`batch.js` is generated from the runner source with `bun dispatch/build.ts` in the OpenCI repository
and is committed here unchanged. That build script is not part of this repository.

## License

No license is granted. The code is published as-is, unlicensed. The pinned toolchains it downloads
keep their own licenses.
