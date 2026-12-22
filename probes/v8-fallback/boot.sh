#!/bin/sh
# One-shot recorder installation in a separate, networkless container.
# This helper is not the server's entrypoint and receives no fixture keys.
set -eu
d=/paperclip/v8-control
install -d -o 1000 -g 1000 -m 700 "$d" "$d/bin"
install -o 1000 -g 1000 -m 700 /v8-probe/bin/git "$d/bin/git"
