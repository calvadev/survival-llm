---
name: Mobile download peak space
description: Why the phone needs more free space than the download size for setup, and where that is enforced.
---

The Android app's setup must check free space against the *peak* usage, not the download size:
library parts + model + unpacked library. The phone streams the pack parts and keeps every one on
disk until the unpack finishes, so the parts (1.28 GB for Essentials) and the unpacked library
(`install_bytes`, 4.5 GB) exist at the same time, plus the model file is written in full before it
is moved into place. The desktop installer frees each part as it unpacks (`free_before`), so its
peak is only `install_bytes` — do not copy that figure into the phone check.

**Why:** a download that runs out of space fails after a long transfer, so setup compares the peak
figure (plus a headroom margin) against the device's free space up front and refuses to start.

**How to apply:** if the library unpack is ever changed to free parts incrementally, the peak drops
back to the desktop figure and the space check should follow. A user-supplied GGUF has no known
size, so it is deliberately excluded from the estimate.
