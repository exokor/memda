# Reviewer calibration

Synthetic fixture (no real run is described). Two reviewer runs over the same 10 blinded patch
packets (5 failing "defect" patches, 5 passing "control" patches), each reviewed by four models:
`tools-none` (no test tool) and `tools-probe` (test/probe tool on). Item ids are opaque labels.

The verdicts, per-finding grades (null = not graded) and per-review USD are invented values chosen
to exercise the routing-rule computation, not measurements of any run. The USD figures are round
invented numbers.

This is the golden input for the reviewer-calibration worked example.
Model ids appear here only as data; shipped code must not name them.
