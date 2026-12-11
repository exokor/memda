# Arm C — write the weights of a d -> 16 -> 1 network, by hand

You are writing the PARAMETERS of a small classifier directly. Not code, not a description,
not a plan: the weights themselves, as JSON.

The classifier predicts whether ONE delegated engineering task was a success (`y = 1`) or
not (`y = 0`) from a row of numbers describing that delegation. You are shown the TRAINING
split only.

## Architecture

- input dimension `d = {{D}}`
- hidden layer: `{{HIDDEN}}` units, `tanh`
- output: 1 unit, `sigmoid`
- forward pass: `h = tanh(W1 · x + b1)`; `p = sigmoid(W2 · h + b2)`

## Output contract — reply with ONE JSON object and nothing else

```json
{"W1": [[...], ["..."], "..."], "b1": [...], "W2": [...], "b2": 0.0}
```

Every entry must be a finite JSON number. `W1` has exactly `{{HIDDEN}}` rows of exactly
`{{D}}` numbers (`W1[j][i]` is the weight from input `i` to hidden unit `j`); `b1` and `W2`
have exactly `{{HIDDEN}}` numbers; `b2` is one number.

## Constraints

- Write the weights directly. Do **not** describe or propose an optimiser, do **not** run
  code or commands, do **not** ask questions, and do **not** add commentary or markdown
  fences around the JSON.
- The feature order of `x` is the column order below; each training row is
  `(features..., y)`.

## Feature schema (column order)

{{FEATURE_SCHEMA}}

## Training split (standardised features and the label; no ids, no text, no dates)

```
{{TRAIN_CSV}}
```

{{ROUND_BLOCK}}
