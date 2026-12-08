Deriv Bot remote Stop fix

This patch changes only worker/server.ts. It fixes command de-duplication:
updated_at is also changed by normal snapshot/log persistence, so using it as
part of the command key can replay stopRuntime while it is already waiting for
an open Deriv contract to settle. The worker should process only a change in
desired_running (false -> true -> false).

Apply from the project root:
  git apply patches/worker-server-stop-fix.patch

Then run:
  npm test
  npm run build

Deploy/restart the remote worker as well as the web app. Keep DERIV_ALLOW_REAL=false.
A stop request immediately prevents new entries; an already-purchased contract
is allowed to settle before the worker disconnects. The UI may therefore show
an active/open trade briefly after pressing Stop.
