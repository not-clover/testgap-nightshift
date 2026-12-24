# 🌙 TestGap Night Shift

TestGap Night Shift is a team of AI agents that works overnight to write tests for untested code in Python projects. However, TestGap never trusts a test just because it passes. It plants bugs in the code on purpose, and only keeps tests that catch them.

**Built for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift) (December 2026), with Tirion, Omega and SonarQube Cloud.**

| 🌅 Morning Report (dashboard) | 📜 7-hour run log | 📄 Full report | 🔀 Pull request | 🔍 SonarQube Cloud |
| --- | --- | --- | --- | --- |
| [Open the dashboard](https://not-clover.github.io/testgap-nightshift/) | [`runs/run-2026-12-20T2256Z.log`](runs/run-2026-12-20T2256Z.log) | [`reports/morning-night-2026-12-20T2256.md`](reports/morning-night-2026-12-20T2256.md) | [TextBlob PR #3](https://github.com/not-clover/TextBlob/pull/3) | [TextBlob](https://sonarcloud.io/project/overview?id=not-clover_TextBlob), [testgap-nightshift](https://sonarcloud.io/project/overview?id=not-clover_testgap-nightshift) |

🎬 [Demo video](https://www.youtube.com/watch?v=LnLFZ81WMDw&feature=youtu.be) · 🔌 [Pull-the-plug log](runs/demo-restart.log)

## The chore

Almost every codebase has code that no test ever runs. Writing tests for it is slow and boring, so it keeps getting pushed to "later" and that code can break without anyone noticing.

AI can write tests now but there's a catch, AI-written tests often pass even when the code is broken. A test like that is worse than no test, because it makes you feel safe when you aren't.

So the real chore isn't "write tests". It's **write tests you can trust, while nobody is watching.**

## What happened in one night

The official run on [TextBlob](https://github.com/sloria/TextBlob) (a real Python NLP library, via my fork), 20–21 December 2026:

| | Before | After |
| --- | --- | --- |
| Test coverage (whole suite, pytest-cov) | 80.1% | **98.7%** |
| Passing tests | 224 | **1,261** |
| Whole test suite passes | yes | yes |
| Planted bugs caught on newly tested lines (coverage tasks) | 0 (no test ran them) | **193 / 196** |
| Bugs the old tests missed, now caught (mutant hunt) | 0 | **80 / 86** |

| The night in numbers | |
| --- | --- |
| Shift | 22:56 → 05:56 UTC (7 h), 6.2 h of work, **0 crashes**, 2 temporary errors retried automatically |
| Coverage tasks | 137 planned · 134 accepted first try · 2 accepted on retry · 1 rejected |
| Test files shipped | 164 (136 coverage + 28 from the mutant hunt) in **one** pull request |
| SonarQube quality gate on the PR | ✅ OK in round 1, 0 new issues |
| Weak spots found in TextBlob's own tests | existing tests caught only 130 / 224 planted bugs (58%) in already-tested code |
| Possible bugs handed to a human | 25 |
| Cost | ~$10.77 (Tirion $9.44 + 190 Omega agent calls $1.33), about $0.008 per newly covered line, paid from AWS free-plan credits |

#### 🐛 Bug of the night

TextBlob's pattern for web addresses (`RE_ENTITY2` in `_text.py`) is meant to recognise names like `www.example.com`. It ends with `[com|org|net|edu|de|uk]`, which is a character class: it matches **one** letter, not one of those endings. So `www.example.c` counts as a web address, and `www.example.com` doesn't.

The night shift found it because its tests record what the code does *today*, and the AI reviewer flagged the expected value as odd (tasks `t038` and `t039`). Reported upstream: [sloria/TextBlob#636](https://github.com/sloria/TextBlob/issues/636).

Runner-up: `Morphology.insert()` turns a `"-ly"` suffix rule into an empty one, because `affix[+1:-0]` is `affix[1:0]` (tasks `t029` and `t030`).

## How it works

The rule behind every design choice: **AI creates and judges, but code measures and verifies. When they disagree, the facts win.**

```
Scout ──► Planner ──► Fixer (Tirion) ──► Skeptic ──► Gate (PR + SonarQube) ──► Reporter
 Sonar       Omega          writes          ▲   │          │   ▲
 gaps        agent          tests           └───┘          └───┘
                                         retry with      Sonar issues
                                          reasons        back to Tirion
                     Hunter (Pass 3): plants bugs in tested code, Tirion closes the gaps
         ─────────── all steps run as Omega durable tasks, journaled to disk ───────────
```

| Agent | AI or code? | Job | Hands off to |
| --- | --- | --- | --- |
| Scout | code | Reads coverage and issues from SonarQube Cloud, ranks files by risk | Planner |
| Planner | AI (Omega agent) | Cuts the gaps into small tasks of at most 12 lines | Fixer |
| Reviewer eval | code + AI | Scores the AI reviewer on 8 hand-labelled test files before the night | Skeptic (trust or not) |
| Fixer | **Tirion** | Writes the tests for one task on its own git branch | Skeptic |
| Skeptic | code + AI review | Scope, 3/3 stable runs, whole suite, new coverage, ≥ 60% planted bugs caught, AI review | Gate, or back to Fixer |
| Hunter (Pass 3) | code + **Tirion** | Plants bugs in already-tested code; where tests miss them, Tirion adds a test | Skeptic |
| Gate | code + **Tirion** | One PR, waits for the Sonar quality gate, sends new issues back to Tirion | Reporter |
| Reporter | code | Morning Report, dashboard, one-line Discord message, from saved facts only | you ☕ |

**The Skeptic is the heart of it.** Coverage only proves a line *ran*. So for every new test, `scripts/mutate.py` breaks the code on purpose, one small change at a time (`<` becomes `>=`, `and` becomes `or`, `+` becomes `-`…), and runs the test against each broken version. A test is only accepted if it catches at least 60% of them. Where nothing can be broken (plain assignments, calls), the AI reviewer must score the test at least 4/5, and only on nights when it passed its own exam first.

A rejected test isn't thrown away, it goes back to Tirion in the same session, with the exact reasons. Rejections also become short **lessons** in Omega's memory, which later tasks get in their prompt.

### How Tirion, Omega and SonarQube work together

**Tirion** is the only thing that writes code in TextBlob. The agents run it headless (`tirion --prompt … --prompt-permission-mode fail-on-ask --format result-json`) so it never hangs waiting for a human. It wrote all 164 test files, is the one that fixes them when SonarQube finds an issue, and continues rejected work in the same session (`--resume`).

**Omega** runs the team. Every step of the night is an Omega durable task, recorded in a journal on disk, which is what makes the pull-the-plug test work. The AI agents (Planner, reviewer, lesson writer) run through Omega with schema-checked answers and a guardrail that blocks secrets from ever reaching the public PR. Omega's memory keeps the lessons, its EvalRunner tests the reviewer every night, and every call is traced and costed against the budget.

**SonarQube Cloud** sits at both ends. At the start, it tells the Scout where the untested and bug-prone code is. At the end, nothing reaches review until its quality gate passes on the pull request; new issues go back to Tirion to fix, without weakening any test. This repo's own code is also checked by SonarQube on every push.

### Pull the plug 🔌

Every finished step is written to Omega's journal (`.omega/journal.jsonl`). When the program is killed and started again, Omega reads the journal: finished steps are **replayed** from their saved results, and only the step that was cut off runs again. Nothing finished is repeated. A step that fails gets a fresh attempt (a new Omega epoch), up to 3 times, and `run-night.ps1` restarts the whole night by itself after a crash.

Try it: start a night, close the terminal while `[fixer] Calling Tirion` is showing, then start it again **without** deleting `.omega\current-night.json`. You should see `Resuming night …` and `replaying finished step(s)`.

## The Morning Report

Three layers, for three moments of your morning:

| Layer | Where | For |
| --- | --- | --- |
| Discord | one line with the dashboard link | the 10 seconds you look at your phone in bed |
| Dashboard | [not-clover.github.io/testgap-nightshift](https://not-clover.github.io/testgap-nightshift/) | Your morning coffee: the big numbers, the hour-by-hour chart, today's to-do list|
| Full report | [`reports/`](reports/) and the PR description | the audit trail: every task, every rejection and why |

The report is honest on purpose: possible bugs come first, rejected work is listed with its reasons, and planted bugs that still slip through are shown, not hidden. `npm run report` rebuilds it from saved data with no AI calls.

## Run it yourself

**You need:** Windows 10/11 with **Developer Mode on** (Omega's memory store uses symlinks) · Node.js 22.18+ · Python 3.12 · git and the GitHub CLI (`gh`) · [Tirion](https://github.com/tirioncode/tirion) · an AWS account with Bedrock access to `global.amazon.ergo-1.0` · a SonarQube Cloud project for the repo you want to test.

Any Python repo that uses pytest with a `src/` and `tests/` layout works. TextBlob is the example.

```powershell
# 1. The agent team
git clone https://github.com/not-clover/testgap-nightshift.git
cd testgap-nightshift
npm ci
Copy-Item .env.example .env      # then fill in .env (every setting is explained in the file)

# 2. AWS keys go in Windows environment variables, never in .env or the repo
[Environment]::SetEnvironmentVariable("AWS_ACCESS_KEY_ID", "<your key id>", "User")
[Environment]::SetEnvironmentVariable("AWS_SECRET_ACCESS_KEY", (Read-Host "Secret"), "User")
[Environment]::SetEnvironmentVariable("AWS_REGION", "eu-central-1", "User")
# open a new terminal afterwards

# 3. The target repo: your fork, with a virtual environment and its test tools
cd ..
git clone https://github.com/<you>/TextBlob.git
cd TextBlob
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e . pytest-cov --group tests
```

**4. Tirion, once:** add a provider profile `bedrock` that signs in with **AWS keys from the environment**, and set the Build model to `global.amazon.ergo-1.0` (`/config active-models` inside Tirion). Then put the full path to `tirion.exe` in `TIRION_PATH` in `.env`.

```powershell
cd ..\testgap-nightshift
npm run typecheck; npm test            # 71 tests
npm run sonar-check -- 1               # can it read SonarQube?
npm run eval-reviewer                  # is the AI reviewer good enough tonight?

# a short test night (set NIGHT_HOURS=0.5 and MAX_TASKS=2 in .env)
npm run night

# a real night, with the supervisor (restarts after crashes, keeps Windows awake)
powershell -ExecutionPolicy Bypass -File .\run-night.ps1

# stop cleanly at any time (finishes the current task, writes the report)
New-Item .omega\STOP

# rebuild the Morning Report, dashboard and Discord message from saved data (no AI calls)
npm run report
```

At the end of every night the report, the dashboard and the Discord message are made automatically. With `PUBLISH_DASHBOARD=on` in `.env`, the night also pushes `docs/` and `reports/` to GitHub and waits until the page is live before Discord posts, so the morning link always works.

| Useful settings in `.env` | Official night |
| --- | --- |
| `NIGHT_HOURS` | 7 |
| `BUDGET_USD` | 12 |
| `MAX_TASKS` | 999 |
| `WRAP_UP_MINUTES` | 50 |
| `SONAR_GATE_ROUNDS` / `SONAR_WAIT_MINUTES` | 2 / 20 |
| `MUTANT_HUNT` | on |
| `MIN_REVIEWER_ACCURACY` | 0.75 |
| `PUBLISH_DASHBOARD` | on |

## Would a real team leave it running?

- **It can't break the project.** It only ever changes files in `tests/`; anything else Tirion touches is thrown away. TextBlob's real code is never edited.
- **It never merges.** All the night's work arrives as one pull request for a human to review, already passed by SonarQube.
- **Every test earned its place.** 3/3 stable runs, the whole suite green, new coverage, and planted bugs caught.
- **It knows when to stop.** A time limit, a budget cap that counts every AI call, and a kill switch (`.omega/STOP`).
- **It survives the night.** Crashes cost one step, not the night. A supervisor restarts it and keeps the machine awake.
- **It checks its own judge.** The AI reviewer has to pass an exam on hand-labelled cases before it's trusted.
- **It tells you what went wrong.** Rejections, surviving bugs and possible bugs are at the top of the report, not buried.

## Honest limits

- **Tests pin today's behaviour, bugs included.** That's why 25 possible bugs go to a human instead of being "fixed" silently.
- **Some tests are judged by AI alone.** 58 of 164 test files covered lines where no bug could be planted, so the reviewer's score decided. It passed 8/8 on its exam, but it's still an AI opinion.
- **The mutation tester can still miss things.** It now plants eight kinds of bugs (swapped operators, `return None`, changed constants and strings, removed `not`, forced conditions, deleted statements), but not every possible mistake. The bar is 60%, and 9 planted bugs still slip through the new tests.
- **One night-1 test checks line numbers.** `test_nightshift_text_m_text_841.py` asserts exact line numbers in `_text.py`. Planting a bug reformats the file, so that test fails for every bug and hides weak tests from whole-suite checks. With it left out, 5 of 7 bugs planted on line 708 get through. It should check behaviour instead, and the reviewer should have rejected it.
- **The reporter mislabels one number.** The pull request's "273/282 on newly tested lines" adds two different checks together; the real split is in the table at the top (193/196 and 80/86). The PR description also says 33 possible bugs, while the report rebuilt later from the same saved data says 25. Both outputs are left exactly as the system generated them.
- **One big pull request.** 164 test files is a lot to review. The report lists what to review first; splitting it up is a next step.
- **The budget came close.** $10.77 of $12. Cheap per line, but a bigger codebase needs a bigger budget.

## AI tools used

- **Claude (Anthropic):** helped me plan the project, explained every part step by step, and wrote most of the agent orchestration code with me. It also reviewed Tirion's output and helped fix SonarQube issues.
- **Tirion (the main tool):** wrote every test in TextBlob (all 164 files), fixes Sonar issues in them when the gate finds any, built `npm run report`, and upgraded the bug planter `scripts/mutate.py` with five new kinds of bugs and their tests ([PR #2](https://github.com/not-clover/testgap-nightshift/pull/2), shown in the demo video).
- **What I did myself:** chose the chore and the target project, set up AWS, SonarQube and GitHub, ran and debugged the nights, designed the morning report. 

## Project layout

| Path | What's in it |
| --- | --- |
| `src/` | The agents (TypeScript): `scout`, `planner`, `fixer`, `skeptic`, `hunter`, `gate`, `reporter`, plus Omega, Tirion and Sonar helpers |
| `scripts/mutate.py` | The mutation tester that plants bugs |
| `evals/reviewer/` | 8 hand-labelled test files for the reviewer eval |
| `test/` | 71 unit tests for the agents |
| `runs/` | The official 7-hour run log |
| `reports/` | The official Morning Report |
| `docs/` | The dashboard (GitHub Pages) |
| `src/templates/` | The dashboard design and the Discord message |
| `run-night.ps1` | The supervisor |
