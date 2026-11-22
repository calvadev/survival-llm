---
name: Mobile setup progress bar scale
description: One forward-only scale for the mobile library job bar; stage fields for the line under it.
---

The mobile library (pack) job's `completed`/`total` are a whole-job scale, and must never decrease between emits: each part's bytes are counted as they arrive (transfer), as they are read back (checksum check) and as they are written out (unpack). The in-app bar and the Android download notification both render that percentage.

A stage's own numbers (bytes and percent shown in the text line under the bar, e.g. how much of this download has arrived, or how far the unpack has got against `install_bytes`) come from the job's `stageCompleted`/`stageTotal`, not from `completed`/`total`. `install_bytes` in the pack manifest is a peak-disk figure (unpacked + parts not yet freed), not the unpacked size, so it is only a denominator, not a byte count to show.

**Why:** the unpack used to be emitted with the downloaded bytes as `completed` and a growing `total`, so the bar started near 100% and ran backwards for minutes; the checksum check also restarted the bar at each part boundary. A backwards bar reads as a broken app.

**How to apply:** when adding or changing a stage or an emit in `downloadPack` (`lib/install.ts`), keep `completed` non-decreasing and end at 100%, set `stageCompleted`/`stageTotal` for anything the text line shows in stage terms, and keep the notification on the whole-job percentage.
