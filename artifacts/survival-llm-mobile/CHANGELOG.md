# Changelog

## 0.1.6

Setup is more reliable on phones with limited storage. Before starting a large
download, the app checks that there is enough free space. Library parts are
unpacked as they finish downloading and removed as they are no longer needed,
so setup needs less temporary storage. Progress now stays forward-moving and
shows the unpack stage directly, and cancelling setup cleans up its temporary
files. Downloads also continue when the app is in the background or the screen
is locked, with a progress notification.

## 0.1.5

Setup downloads keep going when the app is not on screen. While a model or
library is downloading, the app now runs an Android foreground service, so
Android no longer stops the transfer when you switch apps, lock the screen or
answer a call; it carries on in the background until it is done. A progress
notification shows what is happening, and setup no longer tells you to keep
the app open.

## 0.1.4

Much faster, more reliable setup downloads, with progress that explains
itself. Large files now download over several parallel connections instead of
one, and an interrupted transfer resumes from the parts already on disk rather
than starting over. A connection that goes silent is detected and retried
instead of leaving the bar frozen forever, and the screen now shows the
speed, how much is left and roughly how long it will take, plus a plain
notice when the connection stalls or a retry is under way. The checksum check
after a download reports its own progress too, instead of sitting at 100%
in silence.

## 0.1.3

Fix the AI dumping raw tool-call text ({"name": "read_article", ...}) as its
answer instead of looking articles up: text-written calls are now recovered
and run, markup never reaches the screen, and an answer that is only markup
falls back to answering with library excerpts. Also caps on-screen article
opens at one per answer — asking a question no longer hijacks the screen for
every article the AI reads.

## 0.1.2

Fix a crash when the AI answers with library sources: after it used its search
and read tools, the follow-up request could fail with "Failed to parse
messages: ... type must be string, but is null". Tool calls are now rebuilt
with string-only fields before going back to the model, and the no-tools
fallback retries from a clean transcript instead of the failed messages.

## 0.1.1

Fix download progress during setup: the library and AI-model bars no longer
swap places on every update, and multi-part library downloads show one bar
labelled with the current part instead of stacking up identical bars.

## 0.1.0

First Android release. On-device AI chat (llama.cpp) with the offline survival
library: full-text search, source citations with a tap-to-read article reader,
and resumable, checksum-verified downloads of the AI model and the Essentials
library pack.
