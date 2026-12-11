# Landing queue: one integrator, many mirrors

A repository's `.ctm.json#landing.integrator` names one box id. That box gates every change and
moves the target branch; every other clone is a mirror.

- A clone learns its own id from local git config: `land integrator identify --box-id <id>`.
- A mirror forwards its jobs. It needs local config `landing.transport pool`,
  `landing.integratorMachine <pool member>` and `landing.integratorRepo <path on the integrator>`;
  `landing.integratorRemote <ssh destination>` adds an ssh fallback. A mirror on the SAME host as its
  integrator uses `landing.transport local` + `landing.integratorRepo <absolute path of the integrator checkout>`.
- `land submit` on a mirror forwards the branch; the mirror's job turns `landed` once the integrator lands it.
- `land doctor` does not probe the integrator. On a mirror, `land integrator status` prints the
  `forward:` probe line.
