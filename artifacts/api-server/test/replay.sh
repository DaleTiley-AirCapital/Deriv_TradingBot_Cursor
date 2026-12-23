#!/bin/bash
set -euo pipefail
bin=$(dirname "$(find /usr/lib/postgresql -name initdb -type f -print -quit)")
cluster=$(mktemp -d)
chown postgres:postgres "$cluster"
runuser -u postgres -- "$bin/initdb" -U postgres -D "$cluster" -A trust --no-locale >/dev/null
runuser -u postgres -- "$bin/pg_ctl" -D "$cluster" -o "-F -h 127.0.0.1 -p 55439 -k $cluster" -w start
trap 'runuser -u postgres -- "$bin/pg_ctl" -D "$cluster" -m immediate -w stop' EXIT
export DATABASE_URL=postgresql://postgres@127.0.0.1:55439/postgres
pnpm --filter @workspace/api-server exec tsx --test test/ledgerReplay.test.ts

"$bin/createdb" -U postgres -h 127.0.0.1 -p 55439 multiplier_fixture
export DATABASE_URL=postgresql://postgres@127.0.0.1:55439/multiplier_fixture
pnpm --filter @workspace/api-server exec tsx --test test/multiplierLedger.test.ts
