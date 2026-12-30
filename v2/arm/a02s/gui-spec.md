# sevyn flash GUI spec
RN app "Flash" (Store, system category): detects Download Mode device
via sevyn-flash detect, shows model/PIT partitions, stock-restore
verification status, image picker with sha256, partition allowlist
only, two-step confirm (type model), progress bar from flash stdout.
All logic in sevyn-flash binary; GUI never talks USB directly.
sevyn CLI verb: `sevyn flash <detect|pit|verify-stock|flash>` execs
the same binary with identical gates.
