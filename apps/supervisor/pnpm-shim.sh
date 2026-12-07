#!/bin/sh
# Installed as `pnpm` in the supervisor image, which has no package manager.
#
# Earlier images started the supervisor with `pnpm run --filter supervisor start`, and compose
# files and manifests written for them still do. This accepts exactly that command and starts the
# supervisor the way the image's CMD does. Anything else is refused.
if [ "$*" = "run --filter supervisor start" ]; then
  exec node /app/apps/supervisor/dist/index.js
fi

echo "pnpm is not included in this image. Start the supervisor with: node /app/apps/supervisor/dist/index.js" >&2
exit 1
