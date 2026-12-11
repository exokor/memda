# Local proxy patch artifacts (open-source export)

These two local patch artifacts are experimental and are not upstream releases.

- get-uri 8.0.1, local patch 8.0.1-memda.1:
  built from https://registry.npmjs.org/get-uri/-/get-uri-8.0.1.tgz
- pac-proxy-agent 9.1.0, local patch 9.1.0-memda.1:
  built from https://registry.npmjs.org/pac-proxy-agent/-/pac-proxy-agent-9.1.0.tgz

Each artifact is a local repack of its upstream archive with the local patch
applied: a version-suffixed, `private: true` package.json plus the patched
`dist` files listed above. Complete upstream MIT LICENSE, copyright and
permission notices are retained unchanged inside EACH distributed package
archive at package/LICENSE, and remain LICENSE in each installed package
directory.
