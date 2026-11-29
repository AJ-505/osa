# The design check (TLA+ models checked with tla-ts)

The design check is a plug-in. It is off by default (`formal.mode: "off"`). When it is off, none of its code is loaded.

## What it does, in plain words

Some bugs only happen when two things happen in a bad order. Two people check that a seat is free, then both book it.
Tests rarely find these bugs, because a test runs one order of events and the bug needs a different one.

A model checker finds them. You describe the design as a small state machine (a TLA+ model) and write the rules that must
always be true. The checker then tries every order of events inside small limits (for example 2 people and 2 seats) and
shows the first order that breaks a rule. OSA uses [tla-ts](https://www.npmjs.com/package/tla-ts), a TLA+ checker written
in TypeScript, so no Java is needed.

With `formal.mode` on, OSA does this after the spec and before you approve it:

1. One AI (the stronger of the two seats) reads the PRD and the spec. It either says that no model is needed, with a reason
   (a word counter has no events that can happen in a bad order), or it writes:
   - one to three TLA+ models,
   - the rules, each tied to an acceptance criterion,
   - the limits of the check and the things the model leaves out,
   - for each safety check in the design, a "broken copy": the same model with that safety check removed.
2. tla-ts checks the model. A model passes only when:
   - the search finished (it was not stopped by the time or memory limit),
   - every rule was checked and holds,
   - each broken copy breaks the rule it names. This shows that the rule is not always true by accident and that the
     safety check is really needed.
3. When an order of events breaks a rule, the AI gets that order as a design bug and changes the design. The order is added
   to the spec as a new acceptance criterion: a test must run that order against the real code.
4. A second AI reviews the model against the spec: does each rule say the same as its criterion, does the model split
   the steps where the real code can be interrupted, and are the limits and the list of omitted things honest.
5. Steps 1 to 4 repeat up to `formal.rounds` times. If the model still does not pass, the run stops with exit code 26.

The models are saved in `runs/<id>/spec/formal/` and locked with the spec. The spec gets a `## Design check` section, and
the approval TL;DR gets a "Design check" line.

During the build:

- The models are copied into `formal/` in your repository, and the build agents are told the rules and the safety checks.
- After each phase, if `formal/` changed, OSA checks it again. A phase that changed the text of a rule (or a definition the
  rule uses) stops the run with exit code 27. A model that no longer passes stops the run with exit code 26.
- If code under a path that a model `describes` changed but the model did not, OSA gives a warning.
- At the end, the models are checked one more time, and the result goes into the run summary.

**What this does not prove.** The check is about a model of the design, not about every line of the code. A model can be
wrong about the design, and the code can be wrong about the model. The review by the second AI, the broken copies and the
required tests for each failing order make this less likely. They do not make it impossible.

## Set it up

```
osa formal install        # downloads the pinned tla-ts from the npm registry, checks its SHA-512, unpacks it into ~/.osa/tla-ts, and runs a self-test
osa formal status         # runs the self-test again
osa formal check <dir>    # checks a folder with formal.json and its models (for example formal/ after a build)
```

Then switch it on for one run with `--formal` (or `--formal-required`), or for the project in `osa.config.json`:

```json
{ "formal": { "mode": "auto" } }
```

| Key | Default | Meaning |
|---|---|---|
| `mode` | `"off"` | `"auto"`: run the check when tla-ts is installed; skip it with a warning when it is not. `"required"`: stop the run when tla-ts is not installed. |
| `tlaTsDir` | `""` | Where tla-ts is installed. Empty means `~/.osa/tla-ts`. |
| `timeoutMs` | `120000` | The time limit for one checker run. A run that hits it does not pass. |
| `maxHeapMb` | `512` | The memory limit for one checker run. |
| `workers` | `1` | The number of checker workers. |
| `rounds` | `4` | How many times the AI may write or fix the model before the run stops. |

## How the checker runs

The checker runs in a separate Node process with Node's permission model on. It can read only the OSA package and the
tla-ts folder. It cannot write files, start processes or use the network. It gets a minimal environment (no API keys), a
time limit and a memory limit. The model text goes in through stdin and one JSON line comes back.

## `formal.json`

```json
{
  "status": "needed",
  "reason": "Two people can try to book the same seat at the same time.",
  "models": [
    {
      "module": "Booking",
      "bounds": "2 people and 2 seats",
      "omits": ["payment", "cancelling a booking"],
      "describes": ["src/booking"],
      "rules": [{ "name": "NoDoubleBooking", "text": "Two people never hold the same seat.", "criterion": "AC1" }],
      "mutants": [{ "guard": "check again that the seat is free just before booking", "find": "/\\ Free(target[p])\n", "replace": "", "breaks": "NoDoubleBooking" }]
    }
  ]
}
```

A full example is in [`formal-example/`](formal-example/). `osa formal check docs/osa/formal-example` passes it, and its
broken copy is caught.

## Exit codes

- `26`: the design models did not pass (before approval, after a build phase, or at the end of the build).
- `27`: a build phase changed an approved rule.
