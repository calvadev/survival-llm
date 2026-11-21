---
name: Library pack resume recovery (mobile)
description: The invariant that lets an interrupted mobile library setup resume without corrupting or re-downloading.
---

# Library pack resume recovery (mobile)

A library pack is one zip cut into fixed-size parts, streamed front to back through one fflate `Unzip`. The installer unpacks each part as it downloads, into a staging folder that is renamed into place only once whole.

**Why:** the older shape (download all parts, then unpack) made a failed or cancelled unpack re-download parts it had already consumed, and made the parts folder hold the whole pack at once.

## The durable invariant

A resume restarts the stream at a part boundary and feeds a **fresh** `Unzip`, which scans forward for a local-file-header and resynchronises. Recovery survives an interruption only if all of these hold:

1. **What has been consumed is recorded on disk, not inferred from which files happen to exist.** A download or checksum failure leaves a part missing *before* it was ever unpacked; treating "missing" as "already done" makes the installer skip the rest of the pack forever, and every retry repeats the failure.
2. **No part is dropped while an entry inside it is still being written,** and the recorded resume point sits below the earliest entry still in progress. Freeing on stream position rather than on completed writes lets a resume restart *inside* a half-written entry; fflate then skips its header and the file is left short — and a "the index exists and is nonempty" check happily accepts the damaged library.
3. **A failed write aborts the checkpoint** rather than being swallowed: the resume point must not advance, and no part may be deleted, behind incomplete output.
4. **The checkpoint is replaced atomically** (write a temporary file, then rename). Overwriting it in place means a crash mid-save can destroy the only record of parts already deleted, forcing a full re-download.

Also: a resumed unpacker's offsets are relative to its restart point, so they are lifted to absolute before being compared against part boundaries.

**How to apply:** the covering check (`scripts/check-unpack-resume.mjs`, run via the mobile package's `check:unpack-resume` script) simulates a stop before every part plus a download failure, a checksum rejection, slow writes, a failed write, and an interrupted checkpoint save; it repeats the unpack algorithm rather than importing it, because the real module pulls in expo-file-system. When changing the unpacker, the space estimate is not affected: the pack manifest's `install_bytes` is already the interleaved peak (make_packs.py holds a part until its files are unpacked), so only *additional* free space on a resume needs to be discounted by what is already staged.
