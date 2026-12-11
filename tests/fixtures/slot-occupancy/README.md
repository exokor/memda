# slot-occupancy fixture (synthetic)

Every file here is **synthetic test data**, written by hand for `tests/slot-occupancy.test.js`.
No row is copied from a host, a session or a real broker directory: tenant ids are
`t-alpha` / `t-beta` / `t-ver`, the timestamps are in the year 2099, and the widths are
round numbers. It is a made-up ledger whose only purpose is to have a shape a reader can
hand-compute against.

`grant-log/2099-01-01.jsonl` is one broker grant/release ledger in the format
`tools/test-slot-broker/init/02.js#_logSlotEvent` writes:

```json
{ "at": "<ISO instant>", "event": "grant" | "release", "role": "verifier" | ..., "tenantId": "<id>", "cpuSlots": <n>, "leaseId": "<id>" }
```

A row with no `role` is a session row. The scripted timeline is:

| at (s) | event   | role     | tenant  | cpuSlots | lease |
|--------|---------|----------|---------|----------|-------|
| 0      | grant   | verifier | t-ver   | 4        | v1    |
| 0      | grant   | (none)   | t-alpha | 2        | a1    |
| 10     | grant   | (none)   | t-beta  | 3        | b1    |
| 20     | release | (none)   | t-alpha | 2        | a1    |
| 30     | release | verifier | t-ver   | 4        | v1    |
| 40     | release | (none)   | t-beta  | 3        | b1    |

The hand-computed numbers this shape yields are written out in the test file beside each assertion.
