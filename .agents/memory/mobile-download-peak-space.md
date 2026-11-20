---
name: Mobile download peak space
description: Why the phone needs more free space than the download size for setup, and where that is enforced.
---

The Android app's setup must check free space against the *peak* usage, not the download size. That peak
is the unpacked library (`install_bytes`, 4.5 GB for Essentials) plus the model, because the pack's parts
are deleted as the unpacker reads past them — the same discipline the desktop installer applies with
`free_before` (app/server.py). The pack parts (1.28 GB for Essentials) therefore never sit beside the
whole unpacked library; the parts download is only a floor during the transfer.

**Why:** a download that runs out of space fails after a long transfer, so setup compares the peak
figure (plus a headroom margin) against the device's free space up front and refuses to start. Before the
incremental free, the phone kept every part until the unpack finished, so its peak was parts + unpacked +
model (about 8 GB) — a much higher bar than the desktop's install_bytes.

**How to apply:** `install_bytes` from `packaging/make_packs.py` already assumes parts are freed as they
unpack (`peak_while_installing`), so it is the correct library figure on both platforms. If the unpack
ever stops freeing parts, the phone's peak goes back up and `setupSpaceNeeded` must add the parts total
back. A user-supplied GGUF has no known size, so it is deliberately excluded from the estimate.
