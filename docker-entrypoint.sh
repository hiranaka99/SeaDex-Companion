#!/bin/sh
set -eu

DATA_DIR="${DATA_DIR:-/app/data}"

if [ "$(id -u)" = '0' ]; then
  mkdir -p "$DATA_DIR"
  # Some storage refuses this, such as an NFS share or a FAT drive, though the app may well read and write there.
  chown -R node:node "$DATA_DIR" ||
    echo "Could not make $DATA_DIR belong to user 1000. Starting anyway: that user must be able to read and write it." >&2
  exec su-exec node "$@"
fi

exec "$@"
