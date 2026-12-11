# Memda

Memda is the local memory and coding-agent runtime used by CTM. Runtime architecture is documented
in the repository's [ARCHITECTURE.md](../../ARCHITECTURE.md).

## Shell permissions

Shell policy can be extended without editing source. Put OpenCode-compatible permission rules in
`~/.memda/permissions.json` or `<project>/.memda/permissions.json`:

```json
{
  "bash": {
    "gws *": "allow",
    "npm publish *": "ask"
  }
}
```

Project allow rules require a trusted project root; deny rules always apply. Interactive permission
cards can store an arity-normalized rule for the current project or for the user. The shell permission
files are listed in [ARCHITECTURE.md](../../ARCHITECTURE.md).
