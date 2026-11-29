#!/bin/sh
set -eu
SSAI_PROJECT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
cd "$SSAI_PROJECT_DIR"
if [ ! -x "$SSAI_PROJECT_DIR/node_modules/node/bin/node" ]; then
  printf '请先在项目目录执行 npm ci，再重新打开本文件。\n' >&2
  exit 1
fi
exec "$SSAI_PROJECT_DIR/node_modules/node/bin/node" --disable-warning=ExperimentalWarning scripts/connect-model.ts
