// The 10 pipelines from "Running it in Agetor → Pipelines to build".
// Each step: an agent (by roster name) or a human gate (agent: null). Edges: [from, to, label?].
// Steps are laid out by the [col, row] grid position given for the canvas.

export interface StepDef {
  key: string;
  name: string;
  agent: string | null; // roster agent name; null = human step
  instructions: string;
  at: [number, number];
  transition?: "choose" | "all";
  join?: "any" | "all";
}
export interface PipelineDef {
  name: string;
  description: string;
  maxSteps: number;
  start: string;
  steps: StepDef[];
  edges: [string, string, string?][];
}

const REVIEW_LOOP = "If the review or test report sends work back, fix exactly what it lists.";

export const PIPELINES: PipelineDef[] = [
  {
    name: "shape",
    description: "Idea → spec → repo map → ordered plan, ending at a human plan approval. Run per card from the repo that holds the specs (or any affected repo).",
    maxSteps: 6,
    start: "po",
    steps: [
      { key: "po", name: "Product Owner", agent: "Product Owner", at: [0, 0], instructions: "Turn the card's idea into .agent-artifacts/spec.md: goal, numbered acceptance criteria, non-goals. Grill until there are no open branches; route decisions only someone else can make through to-questionnaire." },
      { key: "sa", name: "Solutions Architect", agent: "Solutions Architect", at: [1, 0], instructions: "From spec.md, write .agent-artifacts/repo-map.md with /repo-map and /blast-radius. Size the change S/M/L; size L must go to wayfinder first." },
      { key: "tl", name: "Tech Lead", agent: "Tech Lead", at: [2, 0], instructions: "Write .agent-artifacts/plan.md: tracer-bullet tickets per repo with to-tickets, ordered contracts/schemas first and consumers last. Add a checklist per repo on the card." },
      { key: "h", name: "Approve plan", agent: null, at: [3, 0], instructions: "Review spec.md, repo-map.md and plan.md. Accept to approve the plan (then start one feature run per affected repo with Start another pipeline on this run), or Return with what to change." },
    ],
    edges: [["po", "sa"], ["sa", "tl"], ["tl", "h"]],
  },
  {
    name: "feature",
    description: "Build, human code check, review and security, draft PR, non-prod deploy and QA for one affected repo, with Senior Engineer → Software Engineer and QA → Software Engineer loops (QA about 3 attempts) and human gates at the code check, PR review and test sign-off. Launch one run per affected repo after the shape plan is approved.",
    maxSteps: 20,
    start: "se",
    steps: [
      { key: "se", name: "Software Engineer", agent: "Software Engineer", at: [0, 1], instructions: `Implement this repo's tickets from spec.md and plan.md with tdd on the feature branch. ${REVIEW_LOOP} Human review feedback, when present, comes first.` },
      { key: "hcode", name: "Code check", agent: null, at: [1, 1], transition: "all", instructions: "Look at the engineer's diff and build.md before review. Accept to send it to the Senior Engineer and Security Engineer, or Return with what to change (Resume continues the engineer's own session; Fresh starts a new one)." },
      { key: "rev", name: "Senior Engineer", agent: "Senior Engineer", at: [2, 0], instructions: "Review the branch diff against spec.md and plan.md. Write .agent-artifacts/review.md. Pass → next: \"pass\". Changes needed → next: \"changes\", with the file:line findings in the handoff." },
      { key: "sec", name: "Security Engineer", agent: "Security Engineer", at: [2, 2], instructions: "Run /security-gate on the branch diff. Write .agent-artifacts/security.md; PASS or BLOCK." },
      { key: "rel", name: "Release Engineer", agent: "Release Engineer", at: [3, 1], join: "all", instructions: "Only if review.md passes and security.md is PASS: open a draft PR from the repo template, cross-link related PRs, link it on the card. Otherwise stop and say what blocks it." },
      { key: "hpr", name: "PR review", agent: null, at: [4, 1], instructions: "Review the draft PR. Accept to deploy it to non-prod, or Return with changes." },
      { key: "ops", name: "DevOps Engineer", agent: "DevOps Engineer", at: [5, 1], instructions: "Deploy the branch to the non-prod environment named on the card (rd1/rd2/rd3/rdstg/staging) with /deploy-nonprod. Never production." },
      { key: "qa", name: "QA Engineer", agent: "QA Engineer", at: [6, 1], instructions: "Run /smoke-test against the non-prod deploy and check every acceptance criterion. PASS → next: \"pass\". FAIL → next: \"fail\" with the report (attempt N of 3; after the 3rd failure set no next)." },
      { key: "hsign", name: "Test sign-off", agent: null, at: [7, 0], instructions: "Review test-report.md. Accept to prepare the release, or Return with what is missing." },
      { key: "rm", name: "Release Manager", agent: "Release Manager", at: [8, 0], instructions: "Write .agent-artifacts/release.md with /release-notes: changelog, production checklist, rollback plan. A human merges and releases." },
    ],
    edges: [["se", "hcode"], ["hcode", "rev"], ["hcode", "sec"], ["rev", "rel", "pass"], ["rev", "se", "changes"], ["sec", "rel"], ["rel", "hpr"], ["hpr", "ops"], ["ops", "qa"], ["qa", "hsign", "pass"], ["qa", "se", "fail"], ["hsign", "rm"]],
  },
  {
    name: "bugfix",
    description: "Reproduce and root-cause a bug (human confirms the cause), fix it, review, draft PR, non-prod deploy and QA with a QA → Software Engineer retry loop, ending at human sign-off. One run per affected repo.",
    maxSteps: 18,
    start: "sup",
    steps: [
      { key: "sup", name: "Support Engineer", agent: "Support Engineer", at: [0, 0], instructions: "Reproduce the bug from the card with diagnosing-bugs against non-prod logs. Write .agent-artifacts/root-cause.md and a failing test that shows the bug. No fix." },
      { key: "hcause", name: "Confirm cause", agent: null, at: [1, 0], instructions: "Check root-cause.md and the failing test. Accept if the cause is right, or Return with what is wrong." },
      { key: "se", name: "Software Engineer", agent: "Software Engineer", at: [2, 0], instructions: `Make the failing test pass without changing other tests. ${REVIEW_LOOP}` },
      { key: "rev", name: "Senior Engineer", agent: "Senior Engineer", at: [3, 0], instructions: "Review the fix against root-cause.md. Write .agent-artifacts/review.md. Pass → next: \"pass\". Changes needed → next: \"changes\", with the file:line findings in the handoff." },
      { key: "rel", name: "Release Engineer", agent: "Release Engineer", at: [4, 0], instructions: "Open a draft PR from the repo template with the root cause and test evidence; link it on the card." },
      { key: "ops", name: "DevOps Engineer", agent: "DevOps Engineer", at: [5, 0], instructions: "Deploy the branch to non-prod with /deploy-nonprod. Never production." },
      { key: "qa", name: "QA Engineer", agent: "QA Engineer", at: [6, 0], instructions: "Run /smoke-test and rerun the original reproduction steps. PASS → next: \"pass\". FAIL → next: \"fail\" (attempt N of 3; after the 3rd failure set no next)." },
      { key: "hsign", name: "Sign-off", agent: null, at: [7, 0], instructions: "Review test-report.md and the PR. Accept to finish (you merge and release), or Return." },
    ],
    edges: [["sup", "hcause"], ["hcause", "se"], ["se", "rev"], ["rev", "rel", "pass"], ["rev", "se", "changes"],["rel", "ops"], ["ops", "qa"], ["qa", "hsign", "pass"], ["qa", "se", "fail"]],
  },
  {
    name: "hotfix",
    description: "Production incident: the on-call engineer gates every stage. Smallest change that stops the impact, reviewed by Senior and Security in parallel, draft PR, human release. The real fix becomes a follow-up bug card.",
    maxSteps: 8,
    start: "sup",
    steps: [
      { key: "sup", name: "Support Engineer", agent: "Support Engineer", at: [0, 1], instructions: "Work only from logs and data the on-call engineer supplied, or non-prod copies. Write root-cause.md and a failing test; propose the smallest change that stops the impact." },
      { key: "h1", name: "On-call: confirm cause", agent: null, at: [1, 1], instructions: "On-call engineer: confirm the cause and the proposed minimal change, or Return." },
      { key: "se", name: "Software Engineer", agent: "Software Engineer", at: [2, 1], instructions: "Make the smallest change that stops the impact and passes the failing test. Nothing else; note the real fix as a follow-up. If the review sends work back, fix exactly what it lists." },
      { key: "h2", name: "On-call: approve change", agent: null, at: [3, 1], transition: "all", instructions: "On-call engineer: review the change before review. Accept sends it to Senior and Security review in parallel." },
      { key: "rev", name: "Senior Engineer", agent: "Senior Engineer", at: [4, 0], instructions: "Review the hotfix diff; it must be minimal and correct. Write review.md. Pass → next: \"pass\". Changes needed → next: \"changes\", with the file:line findings in the handoff." },
      { key: "sec", name: "Security Engineer", agent: "Security Engineer", at: [4, 2], instructions: "Run /security-gate on the hotfix diff. Write security.md." },
      { key: "rel", name: "Release Engineer", agent: "Release Engineer", at: [5, 1], join: "all", instructions: "If review and security pass, open a draft PR marked as a hotfix and link it on the card." },
      { key: "h3", name: "On-call: release", agent: null, at: [6, 1], instructions: "On-call engineer: merge and release to production yourself, then Accept. Create the follow-up bug card for the real fix." },
    ],
    edges: [["sup", "h1"], ["h1", "se"], ["se", "h2"], ["h2", "rev"], ["h2", "sec"], ["rev", "rel", "pass"], ["rev", "se", "changes"], ["sec", "rel"], ["rel", "h3"]],
  },
  {
    name: "scaffold",
    description: "New service or repo: template choice and ADR approved by a human, skeleton generated, hardened, draft PR, non-prod deploy and a health check.",
    maxSteps: 8,
    start: "tl",
    steps: [
      { key: "tl", name: "Tech Lead", agent: "Tech Lead", at: [0, 0], instructions: "From the spec (purpose, interfaces, data, owner, SLOs), pick the approved template (e.g. Lambda + SQS, container service, data pipeline) and record the decisions in an ADR." },
      { key: "h", name: "Approve template", agent: null, at: [1, 0], instructions: "Approve the template and ADR, or Return with changes." },
      { key: "se", name: "Software Engineer", agent: "Software Engineer", at: [2, 0], instructions: "Generate the skeleton: CI pipeline, IaC for non-prod, logging, health check, one passing test, README. Then run setup-matt-pocock-skills and write AGENTS.md with writing-for-agents." },
      { key: "sec", name: "Security Engineer", agent: "Security Engineer", at: [3, 0], instructions: "Run /security-gate: IAM least privilege, secret handling, dependency pins." },
      { key: "rel", name: "Release Engineer", agent: "Release Engineer", at: [4, 0], instructions: "Open the draft PR and link it on the card." },
      { key: "ops", name: "DevOps Engineer", agent: "DevOps Engineer", at: [5, 0], instructions: "Deploy to an rd- environment with /deploy-nonprod." },
      { key: "qa", name: "QA Engineer", agent: "QA Engineer", at: [6, 0], instructions: "Hit the health check and run the one test against non-prod. Then ask the Solutions Architect (via the card) to add the repo to the repo-map catalogue." },
    ],
    edges: [["tl", "h"], ["h", "se"], ["se", "sec"], ["sec", "rel"], ["rel", "ops"], ["ops", "qa"]],
  },
  {
    name: "refactor",
    description: "Tech debt: find a deepening opportunity, plan tracer-bullet tickets (human approves), characterisation tests then refactor with behaviour unchanged, review, PR, non-prod comparison.",
    maxSteps: 10,
    start: "sa",
    steps: [
      { key: "sa", name: "Solutions Architect", agent: "Solutions Architect", at: [0, 0], instructions: "Run improve-codebase-architecture and /blast-radius. List the deepening opportunities in repo-map.md." },
      { key: "tl", name: "Tech Lead", agent: "Tech Lead", at: [1, 0], instructions: "Pick one deepening opportunity and write tracer-bullet tickets with to-tickets in plan.md." },
      { key: "h", name: "Approve plan", agent: null, at: [2, 0], instructions: "Approve the chosen refactor and tickets, or Return." },
      { key: "se", name: "Software Engineer", agent: "Software Engineer", at: [3, 0], instructions: "Add characterisation tests first, then refactor with behaviour unchanged. If the review sends work back, fix exactly what it lists." },
      { key: "rev", name: "Senior Engineer", agent: "Senior Engineer", at: [4, 0], instructions: "Confirm there is no change in behaviour. Write review.md. Pass → next: \"pass\". Changes needed → next: \"changes\", with the file:line findings in the handoff." },
      { key: "rel", name: "Release Engineer", agent: "Release Engineer", at: [5, 0], instructions: "Open the draft PR and link it on the card." },
      { key: "ops", name: "DevOps Engineer", agent: "DevOps Engineer", at: [6, 0], instructions: "Deploy to non-prod with /deploy-nonprod." },
      { key: "qa", name: "QA Engineer", agent: "QA Engineer", at: [7, 0], instructions: "Compare non-prod results before and after the refactor; any behaviour change is a FAIL." },
    ],
    edges: [["sa", "tl"], ["tl", "h"], ["h", "se"], ["se", "rev"], ["rev", "rel", "pass"], ["rev", "se", "changes"], ["rel", "ops"], ["ops", "qa"]],
  },
  {
    name: "deps",
    description: "Dependency or security upgrade in one repo: upgrade with changelog review, security confirms the CVE is closed, draft PR, non-prod deploy and QA. One run per repo; release repo by repo.",
    maxSteps: 7,
    start: "se",
    steps: [
      { key: "se", name: "Software Engineer", agent: "Software Engineer", at: [0, 0], instructions: "Upgrade the dependency in this repo only. Read the changelogs for breaking changes and note them in build.md." },
      { key: "sec", name: "Security Engineer", agent: "Security Engineer", at: [1, 0], instructions: "Confirm with /security-gate that the CVE is closed and no new ones were added." },
      { key: "rel", name: "Release Engineer", agent: "Release Engineer", at: [2, 0], instructions: "Open the draft PR (one per repo) and link it on the card." },
      { key: "ops", name: "DevOps Engineer", agent: "DevOps Engineer", at: [3, 0], instructions: "Deploy to non-prod with /deploy-nonprod (batch with the other repos' runs if asked)." },
      { key: "qa", name: "QA Engineer", agent: "QA Engineer", at: [4, 0], instructions: "Run /smoke-test against non-prod." },
    ],
    edges: [["se", "sec"], ["sec", "rel"], ["rel", "ops"], ["ops", "qa"]],
  },
  {
    name: "spike",
    description: "Research a question inside a time box and build a throwaway prototype; a human decides from the findings note.",
    maxSteps: 4,
    start: "sa",
    steps: [
      { key: "sa", name: "Solutions Architect", agent: "Solutions Architect", at: [0, 0], instructions: "Answer the card's question from primary sources with research; write a cited findings note in .agent-artifacts/findings.md." },
      { key: "tl", name: "Tech Lead (prototype)", agent: "Tech Lead", at: [1, 0], instructions: "Build a throwaway prototype on a branch that is never merged. Add a recommendation to findings.md; if the answer is \"build it\", draft a spec with to-spec." },
      { key: "h", name: "Decide", agent: null, at: [2, 0], instructions: "Read findings.md and decide. Accept to close the spike, or Return with more questions." },
    ],
    edges: [["sa", "tl"], ["tl", "h"]],
  },
  {
    name: "infra",
    description: "IaC change: plan and rollback, IaC edit in a branch, security check of every IAM/network/encryption diff, human reviews the IaC diff, draft PR, non-prod plan/apply and QA. A human applies to production.",
    maxSteps: 8,
    start: "tl",
    steps: [
      { key: "tl", name: "Tech Lead", agent: "Tech Lead", at: [0, 0], instructions: "Write the infra change and its rollback in plan.md." },
      { key: "se", name: "Software Engineer", agent: "Software Engineer", at: [1, 0], instructions: "Edit the IaC in the feature branch only. No applies." },
      { key: "sec", name: "Security Engineer", agent: "Security Engineer", at: [2, 0], instructions: "Check every IAM, network and encryption diff with /security-gate; flag any permission increase for a human." },
      { key: "h", name: "IaC diff review", agent: null, at: [3, 0], instructions: "Review the IaC diff and security.md. Accept to continue, or Return." },
      { key: "rel", name: "Release Engineer", agent: "Release Engineer", at: [4, 0], instructions: "Open the draft PR and link it on the card." },
      { key: "ops", name: "DevOps Engineer (non-prod)", agent: "DevOps Engineer", at: [5, 0], instructions: "Run plan/apply in non-prod only. Never production; a human applies to production." },
      { key: "qa", name: "QA Engineer", agent: "QA Engineer", at: [6, 0], instructions: "Verify the non-prod infra change (resources exist, services healthy)." },
    ],
    edges: [["tl", "se"], ["se", "sec"], ["sec", "h"], ["h", "rel"], ["rel", "ops"], ["ops", "qa"]],
  },
  {
    name: "eval-change",
    description: "Data pipeline, ML model or prompt change: change, eval against the baseline in non-prod, human reviews the scorecard, review and draft PR.",
    maxSteps: 6,
    start: "se",
    steps: [
      { key: "se", name: "Software Engineer", agent: "Software Engineer", at: [0, 0], instructions: "Change the pipeline, model config or prompt version as the spec says. If the review sends work back, fix exactly what it lists." },
      { key: "qa", name: "QA Engineer (eval)", agent: "QA Engineer", at: [1, 0], instructions: "Run the eval in non-prod against the baseline (langfuse-scorecard for prompt/model comparisons; BigQuery checks for pipelines). Write the scorecard into test-report.md." },
      { key: "h", name: "Scorecard review", agent: null, at: [2, 0], instructions: "Review the scorecard against the success metric. Accept to continue to review, or Return." },
      { key: "rev", name: "Senior Engineer", agent: "Senior Engineer", at: [3, 0], instructions: "Review the change. Write review.md. Pass → next: \"pass\". Changes needed → next: \"changes\", with the file:line findings in the handoff." },
      { key: "rel", name: "Release Engineer", agent: "Release Engineer", at: [4, 0], instructions: "Open the draft PR with the scorecard and link it on the card." },
    ],
    edges: [["se", "qa"], ["qa", "h"], ["h", "rev"], ["rev", "rel", "pass"], ["rev", "se", "changes"]],
  },
  {
    name: "peer-review",
    description: "Peer-review someone else's PR: score it (CRAP metric per changed function; findings graded Must fix / Minor / Note), a human approves the scorecard, then one PR comment is posted. Never approves, requests changes or merges. Run from the PR's repo with the PR URL in the task prompt.",
    maxSteps: 3,
    start: "score",
    steps: [
      { key: "score", name: "Score PR", agent: "Peer Reviewer", at: [0, 0], instructions: "Review the PR named in the task with /pr-scorecard. Write .agent-artifacts/peer-review-<number>.md with the CRAP table and the Must fix / Minor / Note findings. Do not post anything." },
      { key: "h", name: "Approve review", agent: null, at: [1, 0], instructions: "Read the scorecard. Accept to post it as one PR comment, or Return with what to change (the reviewer rescores)." },
      { key: "post", name: "Post review", agent: "Peer Reviewer", at: [2, 0], instructions: "A human approved the scorecard. Post it once as a single PR comment with gh pr comment --body-file (never approve, request changes or merge) and report the comment URL." },
    ],
    edges: [["score", "h"], ["h", "post"]],
  },
];
