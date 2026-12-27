# docservice-memory-guard

Configurable memory guard and memory statistics for the document service of
ONLYOFFICE Docs Community Edition 10.0 (server component, image `10.0.0.1-rsp2`).

## Modification notice

This repository contains a **modified version** of the ONLYOFFICE Docs server
(<https://github.com/ONLYOFFICE/server>), based on the original ONLYOFFICE
software developed by Ascensio System SIA. It is not the original ONLYOFFICE
software, and it is not approved, endorsed or supported by Ascensio System SIA.

- Based on: tag `v10.0.0.169`, upstream commit
  `f9a8df6e7c9aa388c0d525965923c803f4cbc071`, which is the source of the
  official image `onlyoffice/documentserver:10.0.0.1`.
- Modified by: ReSource Pro, December 2026.
- Every modified source file under `Common/`, `DocService/` and `tests/` keeps
  its original copyright header and carries a
  `Modified by ReSource Pro, 2026-12` notice. Every added source file there
  carries an `Added by ReSource Pro, 2026-12` notice. The files in
  `rsp-image/` were written by ReSource Pro and are covered by the License
  section below.

## Repository history

1. `Import ONLYOFFICE Docs server v10.0.0.169, unmodified`: the tree of this
   commit is identical to the upstream tag.
2. `Make the memory guard configurable and add memory statistics`: all source
   changes. The diff of this commit is byte-identical to
   `rsp-image/rsp2-server.patch`, the patch the image is built from.
3. `Add image build files and project documentation`: this README, the
   `rsp-image/` folder, the upstream README moved to `UPSTREAM-README.md`, and
   the upstream GitHub Actions workflows removed (they belong to the upstream
   CI and are not used here).

## What changed

| File | Change |
|---|---|
| `Common/sources/runtime/memoryGuard.js` | Adds `resolvePolicy` and an optional policy parameter so the guard constants can be overridden. Without a policy the behavior is identical to the original. |
| `DocService/sources/rspExtensions.js` (new) | Reads and validates the `rspExtensions.memoryGuard` block of `runtime.json`, and counts guard rejections. |
| `DocService/sources/DocsCoServer.js` | The community memory guard takes its parameters from `rspExtensions.memoryGuard`, appends the parameters in use to its rejection log, and counts rejections. |
| `DocService/sources/rspMemoryStats.js` (new) | Writes a periodic `rsp memory stats` log line: heap, guard settings and limit, rejections, change store, garbage collection, event loop and conversion figures. |
| `DocService/sources/databaseConnectors/memoryConnector.js` | Adds `getChangeStoreStats`, a read-only statistic over the change store. |
| `Common/sources/taskqueueMemory.js` | Adds passive per-period counters (`getQueueStats`). |
| `DocService/sources/server.js` | Starts the statistics timer once the server is installed. |
| `tests/unit/rspExtensions.tests.js`, `rspMemoryGuardPolicy.tests.js`, `rspMemoryStats.tests.js` (new) | Unit tests for the changes above. |

## Changes made at image build time

`rsp-image/Dockerfile` builds the image from the official image pinned by
digest and, in addition to applying the patch:

- replaces `buildNumber` and `buildVersion` in `Common/sources/commondefines.js`
  and `buildDate` in `Common/sources/license.js` with the values of the
  official build, the same replacements the upstream build scripts make;
- runs the document service from these sources on Node.js 20.20.0 through
  `rsp-docservice-start.sh`, instead of the packaged `docservice` binary;
- upgrades the Ubuntu package `libbrotli1` to a fixed version.

All other parts of ONLYOFFICE Docs (editors, `sdkjs`, `web-apps`, `core`,
converter binaries) come unchanged from the official image.

## Build

```sh
cd rsp-image
docker build -t docservice-memory-guard:10.0.0.1-rsp2 .
```

The build clones the upstream tag, checks that it resolves to the pinned
commit, and applies `rsp2-server.patch`. It fails if the patch does not apply
cleanly. The build context is the `rsp-image` folder only.

Tests:

- Unit tests: install the dependencies as upstream does, then run
  `npm run "unit tests"` from the repository root (tests matching
  `tests/unit/rsp*.tests.js` cover the changes).
- Start script: `bash rsp-image/test/run-start-tests.sh [path-to-node]`.

## Configuration

All settings live in the `rspExtensions` block of `runtime.json` (default path
in the image: `/var/www/onlyoffice/Data/runtime.json`). Every setting is
optional. A missing `memoryGuard` value uses the official constant; a missing
`docserviceHeap.maxOldSpaceSizeMB` keeps the default V8 heap; the other
settings use the defaults listed below. The statistics line is written every
300 seconds even without any configuration; set
`memoryStats.intervalSeconds` to 0 to turn it off.

```json
{
  "rspExtensions": {
    "docserviceHeap": { "maxOldSpaceSizeMB": 8192, "reserveMB": 4096 },
    "memoryGuard": {
      "budgetDivisor": 4,
      "minDocumentBudget": "20MB",
      "baseReserve": "256MB",
      "heapCapacityRatio": 1.0,
      "heapPressureRatio": 0.9
    },
    "memoryStats": { "intervalSeconds": 300, "topDocs": 3 }
  }
}
```

The `memoryGuard` values shown are the official constants.

| Setting | Meaning |
|---|---|
| `docserviceHeap.maxOldSpaceSizeMB` | V8 heap size for the document service, read by the start script when the service starts. Integer, at least 2048. A larger value is clamped to the safe limit: machine memory (the smaller of MemTotal and the cgroup limit) minus `reserveMB` minus a 48 MB margin, rounded down to a multiple of 512. When the value is invalid, the machine memory is unknown or the safe limit is below 2048, the service starts without a heap option. |
| `docserviceHeap.reserveMB` | Memory left for everything else (default 4096). |
| `memoryGuard.budgetDivisor` | Per-document budget = `maxChangesSize` / divisor (at least 1). |
| `memoryGuard.minDocumentBudget` | Lower bound of the per-document budget (number of bytes or a size such as `"10MB"`, 1 MB to 1 GB). |
| `memoryGuard.baseReserve` | Heap kept out of the document capacity (bytes or a size, 0 to 4 GB). |
| `memoryGuard.heapCapacityRatio` | Share of the heap limit used for document capacity (greater than 0, at most 1). |
| `memoryGuard.heapPressureRatio` | A new editable document is refused when used heap plus one budget would exceed this share of the heap limit (greater than 0, at most 1). |
| `memoryStats.intervalSeconds` | Interval of the statistics line (default 300, minimum 10, 0 pauses it). |
| `memoryStats.topDocs` | Number of largest documents listed in the statistics line (default 3, at most 10). |

Invalid `memoryGuard` and `docserviceHeap` values are reported in the log and
replaced by the official value or the default above. Invalid `memoryStats`
values are replaced by the defaults or clamped to the limits above without a
log line.

## License

- This program is licensed under the GNU Affero General Public License v3.0
  (`AGPL-3.0-only`), as supplemented by the Additional Terms in
  [`LICENSE.txt`](LICENSE.txt), which is kept unchanged from upstream.
- The modifications, the added files, the files in `rsp-image/` and this
  README are licensed under the same terms.
- Non-code elements are licensed under CC BY-SA 4.0 as described in
  `LICENSE.txt`.
- Third-party components are listed in `3DPARTY.md` and `3rd-Party.txt`.

This repository is the complete source of the modified document service,
including the scripts used to build, install and run it.

## Trademarks

ONLYOFFICE is a trademark of Ascensio System SIA. This project is not
affiliated with Ascensio System SIA and does not use its trademarks as a name.
The name is used only to identify the origin of the code. The names and logos
in the upstream files (for example under `branding/`) remain the property of
Ascensio System SIA.
