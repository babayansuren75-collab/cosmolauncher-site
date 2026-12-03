#!/bin/bash
# Раз в 5 минут: если в GitHub что-то поменялось — обновляем сайт и скин-сервер.
set -euo pipefail
DIR=/opt/cosmolauncher
OLD=$(git -C "$DIR" rev-parse HEAD)
git -C "$DIR" fetch -q --depth 1 origin main
NEW=$(git -C "$DIR" rev-parse origin/main)
[ "$OLD" = "$NEW" ] && exit 0
bash "$DIR/deploy/setup.sh" >> /var/log/cosmolauncher-update.log 2>&1
